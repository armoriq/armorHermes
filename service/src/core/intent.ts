import { checkPlannedCall, planFromStated } from "@armoriq/sdk/plugin";
import { createHash } from "node:crypto";
import type { ToolVocabulary } from "./product.ts";
import type { Plan, PlanStep, ToolCall } from "./types.ts";

export type ParsePlanResult = { ok: true; plan: Omit<Plan, "id"> } | { ok: false; error: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function tryJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

// Models sometimes send the
// plan wrapped in `plan`, or `steps` as a JSON string.
function coercePlanArgs(raw: unknown): unknown {
  if (!isPlainObject(raw)) return raw;
  let args: Record<string, unknown> = raw;
  if (args.plan !== undefined) {
    const unwrapped = tryJson(args.plan);
    if (isPlainObject(unwrapped)) {
      args = { ...unwrapped, ...args };
      delete args.plan;
    }
  }
  if (typeof args.steps === "string") args = { ...args, steps: tryJson(args.steps) };
  return args;
}

function stepHashShape(step: PlanStep): unknown {
  return step.params === undefined ? { action: step.action, tool: step.tool } : step;
}

// The intent plan schema, with the same leniency.
export function parsePlan(raw: unknown, revision: number, messageId: string, tools: ToolVocabulary): ParsePlanResult {
  const args = coercePlanArgs(raw);
  if (!isPlainObject(args)) return { ok: false, error: "plan must be an object with goal and steps" };
  if (typeof args.goal !== "string" || !args.goal.trim()) return { ok: false, error: "goal: a one-line summary is required" };
  if (!Array.isArray(args.steps) || args.steps.length === 0) {
    return { ok: false, error: "steps: a non-empty array of {action, arguments} is required" };
  }
  const steps: PlanStep[] = [];
  for (const [idx, entry] of args.steps.entries()) {
    if (!isPlainObject(entry)) return { ok: false, error: `steps[${idx}] must be an object` };
    const action = typeof entry.action === "string" ? entry.action : typeof entry.tool === "string" ? entry.tool : "";
    if (!action.trim()) return { ok: false, error: `steps[${idx}].action is required (a tool name such as bash, edit, read)` };
    if (entry.metadata !== undefined && !isPlainObject(entry.metadata)) {
      return { ok: false, error: `steps[${idx}].metadata must be an object` };
    }
    const inputs = isPlainObject(entry.metadata) ? entry.metadata.inputs : undefined;
    if (inputs !== undefined && !isPlainObject(inputs)) {
      return { ok: false, error: `steps[${idx}].metadata.inputs must be an object` };
    }
    const tool = tools.canonical(typeof entry.tool === "string" && entry.tool.trim() ? entry.tool : action);
    steps.push(inputs === undefined ? { action, tool } : { action, tool, params: inputs });
  }
  const hash = createHash("sha256")
    .update(JSON.stringify({ goal: args.goal, steps: steps.map(stepHashShape) }))
    .digest("hex");
  return { ok: true, plan: { hash, goal: args.goal, steps, revision, registeredInMessage: messageId } };
}

const BINDING_KINDS = new Set(["lit", "deferred", "free"]);
// Server name for steps with no MCP pair; both sides of the check use it, so only the arguments decide.
const LOCAL_SERVER = "local";

export type Binding = { lit: unknown } | { deferred: unknown } | { free: unknown };

// A one-key object named lit, deferred or free states itself; anything else is a literal.
export function bindingOf(value: unknown): Binding {
  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (keys.length === 1 && BINDING_KINDS.has(keys[0]!)) return value as Binding;
  }
  return { lit: value };
}

// Only the arguments the agent stated as exact values, unwrapped.
export function literalArguments(params: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(params)) {
    const binding = bindingOf(value);
    if ("lit" in binding) out[name] = binding.lit;
  }
  return out;
}

// The SDK's own check on a one-step plan, so our answer is the server's. A step stating no arguments accepts anything.
function admits(step: PlanStep, args: ToolCall["args"]): boolean {
  if (step.params === undefined) return true;
  const mcp = step.pair?.mcp ?? LOCAL_SERVER;
  const tool = step.pair?.tool ?? step.tool;
  try {
    const stated = planFromStated("check", [{ mcp, tool, arguments: step.params }]);
    return stated.ok && checkPlannedCall(stated.plan, { mcp, tool, arguments: { ...args } }).admitted;
  } catch {
    return false;
  }
}

export type PlanCheck = { inPlan: boolean; stepIndex: number | null; paramMismatch: boolean };

// Tool membership decides; arguments are advisory (paramMismatch). The step chosen is the first match at or after
// the cursor, preferring one whose declared inputs the call satisfies.
export function checkCall(plan: Plan, call: ToolCall, cursor: number, tools: ToolVocabulary, sentTool?: string): PlanCheck {
  const tool = tools.canonical(call.tool);
  let firstMatch = -1;
  let firstAhead = -1;
  let firstAheadParams = -1;
  let unconstrained = false;
  let anyParamMatch = false;
  plan.steps.forEach((step, idx) => {
    if (step.tool !== tool || (step.pair && sentTool !== undefined && !sentTool.endsWith(`__${step.pair.tool}`))) return; // ArmorIQ judges the signed spelling
    if (firstMatch < 0) firstMatch = idx;
    if (idx >= cursor && firstAhead < 0) firstAhead = idx;
    if (step.params === undefined) {
      unconstrained = true;
      return;
    }
    if (admits(step, call.args)) {
      anyParamMatch = true;
      if (idx >= cursor && firstAheadParams < 0) firstAheadParams = idx;
    }
  });
  if (firstMatch < 0) return { inPlan: false, stepIndex: null, paramMismatch: false };
  const stepIndex = firstAheadParams >= 0 ? firstAheadParams : firstAhead >= 0 ? firstAhead : firstMatch;
  return { inPlan: true, stepIndex, paramMismatch: !unconstrained && !anyParamMatch };
}
