import { randomUUID } from "node:crypto";
import path from "node:path";
import type { McpGate } from "../adapter/mcp-gate.ts";
import type { PolicyOrigin, PolicySource } from "../adapter/policy-source.ts";
import { decideV2, type PolicyBundle, type V2Outcome, type V2Verdict } from "../adapter/policy-v2.ts";
import { segmentedPolicy } from "../adapter/shell-policy.ts";
import type { BuiltinContext } from "../core/builtin-rules.ts";
import { decide } from "../core/decide.ts";
import type { Capability, Decision, Log, Mode, Session, SessionID, ToolCall } from "../core/types.ts";
import { shellNamesDir } from "./shell-guard.ts";
import { capabilityOf, HERMES_VOCABULARY, mcpPair, realResolve, toCoreCalls } from "./tools.ts";
import { v2CallOf } from "./v2-call.ts";

export type HermesDecision =
  | Decision
  | { kind: "deny"; code: "mcp_server_denied" | "uncheckable" | "fail_closed" | "malformed_request"; reason: string; ruleId: string | null }
  | { kind: "ask"; code: "mcp_server_unapproved"; reason: string; server: string };

export type Verdict = { verdict: "allow"; notice?: string } | { verdict: "deny"; message: string };

export type AuditStatus = "blocked" | "held" | "allowed";
export type PolicySourceKind = "v2" | "v1_org" | "local" | "default" | "builtin";

export interface V2Ref {
  readonly policyId: string;
  readonly policyName: string;
  readonly policyHash: string | null;
  readonly rule: string;
}

export interface PolicyAttribution {
  readonly source: PolicySourceKind;
  readonly v2: V2Ref | null;
  readonly ruleId: string | null;
  readonly shadow: readonly (V2Ref & { readonly verdict: V2Verdict["verdict"] })[];
}

export interface Ids {
  readonly session_id: string;
  readonly conversation_id: string;
  readonly task_id: string;
  readonly turn_id: string;
  readonly tool_call_id: string;
}

export interface DecideRequest {
  readonly tool: string;
  readonly toolset: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly ids: Ids;
  readonly cwd: string;
  readonly workspace: string;
  readonly hermesHome: string | null;
  readonly processCwd: string | null;
  readonly combinedInput: string | null;
}

export interface DecisionRecord {
  readonly at: number;
  readonly ids: Ids;
  readonly tool: string;
  readonly capability: Capability;
  readonly args: Readonly<Record<string, unknown>>;
  readonly decision: HermesDecision;
  readonly status: AuditStatus;
  readonly attribution: PolicyAttribution;
  readonly orgMonitor: boolean;
}

export interface HeldCall {
  readonly conversationId: string;
  readonly tool: string;
  readonly mcp: { readonly server: string; readonly tool: string } | null;
  readonly args: Readonly<Record<string, unknown>>;
  readonly policyName: string;
  readonly ruleId: string | null;
  readonly reason: string;
}

export type HoldResolver = (held: HeldCall) => Promise<HermesDecision>;

export type OrgMonitor = { readonly monitor: boolean; readonly notices: boolean } | null;
export type SessionPair = { readonly session: Session; readonly root: Session };

export interface HermesDeciderOptions {
  readonly policy: PolicySource;
  readonly bundle: PolicyBundle | null;
  readonly mcpGate: McpGate;
  readonly sessions: (conversationId: SessionID) => SessionPair;
  readonly home: string;
  readonly mode: () => Mode;
  readonly orgMonitor: () => OrgMonitor;
  readonly failClosed: () => string | null | Promise<string | null>;
  readonly userEmail: () => string | undefined;
  readonly log: Log;
  readonly now: () => number;
  readonly onDecision?: (record: DecisionRecord) => void;
  readonly resolveHold?: HoldResolver;
  readonly onStep?: (conversationId: SessionID, stepIndex: number) => void;
  readonly budgetMs?: number;
}

type Judged = { readonly decision: HermesDecision; readonly attribution: PolicyAttribution };

const OWN_TOOLS = new Set(["armoriq_register_intent_plan", "armoriq_policy_read", "armoriq_trust_reanchor", "armoriq_trust_revoke", "armoriq_trust_delegate"]);
const ALLOW: HermesDecision = { kind: "allow", stepIndex: null, paramMismatch: false };
const RANK: Record<HermesDecision["kind"], number> = { allow: 0, ask: 1, hold: 2, deny: 3 };
const ALWAYS_ENFORCED = new Set(["builtin_protected", "own_tool_shadowed", "uncheckable", "malformed_request"]);
const OWN_TOOLSET = "armoriq";
export const DECIDE_BUDGET_MS = 8_000;
// /iap/sdk/enforce, /delegation/my-role and /delegation/request at 2.5 s each.
const HOLD_BUDGET_MS = 7_600;
const OUT_OF_TIME = "the ArmorIQ check did not finish in time; only read calls run until it does";

async function within<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<T>((resolve) => (timer = setTimeout(() => resolve(fallback), Math.max(0, ms))));
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}
const NONE: ReadonlySet<string> = new Set();
const PROBE_TOOL = "mcp__armoriq_unnamed_probe_server__armoriq_unnamed_probe_tool";
const ORIGIN_SOURCE: Record<PolicyOrigin, PolicySourceKind> = { backend: "v1_org", file: "local", default: "default", fail_closed: "local" };
const BUILTIN = (ruleId: string | null): PolicyAttribution => ({ source: "builtin", v2: null, ruleId, shadow: [] });

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");

export function parseDecideRequest(raw: unknown): DecideRequest | string {
  if (!isRecord(raw)) return "the request is not an object";
  const { tool, toolset, args, ids, cwd } = raw;
  if (typeof tool !== "string" || !tool) return "the request names no tool";
  if (!isRecord(args)) return "the tool arguments are not an object";
  if (typeof cwd !== "string" || !path.isAbsolute(cwd)) return "the request has no absolute working directory";
  if (!isRecord(ids)) return "the request has no ids";
  const workspace = raw.workspace;
  if (typeof workspace !== "string" || !path.isAbsolute(workspace)) return "the request has no absolute workspace";
  const fallback = str(ids.session_id) || str(ids.conversation_id) || str(ids.task_id) || `unknown-${randomUUID()}`;
  const parsedIds: Ids = {
    session_id: str(ids.session_id) || fallback,
    conversation_id: str(ids.conversation_id) || fallback,
    task_id: str(ids.task_id),
    turn_id: str(ids.turn_id),
    tool_call_id: str(ids.tool_call_id),
  };
  const combinedInput = typeof raw.combined_input === "string" ? raw.combined_input : null;
  const hermesHome = typeof raw.hermes_home === "string" && path.isAbsolute(raw.hermes_home) ? raw.hermes_home : null;
  const processCwd = typeof raw.process_cwd === "string" && path.isAbsolute(raw.process_cwd) ? raw.process_cwd : null;
  return { tool, toolset: str(toolset), args, ids: parsedIds, cwd, workspace, hermesHome, processCwd, combinedInput };
}

export function denyMessage(decision: HermesDecision): string | null {
  switch (decision.kind) {
    case "allow":
      return null;
    case "deny":
      return `ArmorIQ blocked this call [${decision.code}]: ${decision.reason.replaceAll("Call register_intent_plan", "Call armoriq_register_intent_plan")}`;
    case "hold":
    case "ask":
      return `ArmorIQ blocked this call until it is approved [approval_required]: ${decision.reason}`;
  }
}

function statusOf(decision: HermesDecision): AuditStatus {
  return decision.kind === "allow" ? "allowed" : decision.kind === "deny" ? "blocked" : "held";
}

function v2Ref(v: V2Verdict): V2Ref | null {
  return v.policy ? { policyId: v.policy.policyId, policyName: v.policy.name, policyHash: v.policy.policyHash, rule: v.rule } : null;
}

function v2Decision(v: V2Verdict): HermesDecision {
  const named = v.policy ? `ArmorIQ policy "${v.policy.name}"` : "ArmorIQ";
  const ruleId = v.policy ? `v2:${v.policy.policyId}:${v.rule}` : `v2:${v.rule}`;
  if (v.verdict === "block") {
    const reason = v.policy ? `${named} blocks this call (rule ${v.rule})` : "this agent is deactivated in the ArmorIQ console";
    return { kind: "deny", code: "policy_forbid", reason, ruleId };
  }
  if (v.verdict === "hold") return { kind: "hold", ruleId, reason: `${named} requires approval for this call (rule ${v.rule})` };
  return ALLOW;
}

function combine(local: Judged, v2: V2Outcome, log: Log): Judged {
  const shadow = v2.shadow.flatMap((s) => {
    const ref = v2Ref(s);
    return ref ? [{ ...ref, verdict: s.verdict }] : [];
  });
  for (const s of shadow) if (s.verdict !== "allow") log.info("shadow v2 policy would not allow this call", { policy: s.policyName, verdict: s.verdict, rule: s.rule });
  const enforced = v2.enforced;
  if (!enforced) return { decision: local.decision, attribution: { ...local.attribution, shadow } };
  const attribution: PolicyAttribution =
    enforced.verdict === "allow" && enforced.rule === "tools.default"
      ? { source: "default", v2: null, ruleId: enforced.rule, shadow }
      : { source: "v2", v2: v2Ref(enforced), ruleId: null, shadow };
  const decision = v2Decision(enforced);
  if (RANK[decision.kind] < RANK[local.decision.kind]) return { decision: local.decision, attribution: { ...local.attribution, shadow } };
  return { decision: decision.kind === "allow" ? local.decision : decision, attribution };
}

export function createHermesDecider(options: HermesDeciderOptions): (raw: unknown) => Promise<Verdict> {
  const { log, home } = options;
  const armoriqDir = realResolve(path.join(home, ".armoriq")) ?? path.join(home, ".armoriq");
  const builtinFor = (toolset: string): BuiltinContext =>
    toolset === OWN_TOOLSET ? { armoriqDir, ownTools: OWN_TOOLS, shadowedTools: NONE } : { armoriqDir, ownTools: NONE, shadowedTools: OWN_TOOLS };

  const judgeLocal = (call: ToolCall, toolset: string, capability: Capability, mode: Mode, now: number, server: string | null, sent?: DecideRequest): Judged => {
    const active = options.policy.current();
    const policy = segmentedPolicy(active.policy, { isShell: (c) => capabilityOf(c.tool, "") === "shell" && c.tool !== "execute_code", home });
    const { session, root } = options.sessions(call.sessionId);
    const decision = decide({ policy, session: { ...session, mode }, root: { ...root, mode }, call, now, builtin: builtinFor(toolset), tools: HERMES_VOCABULARY, ...(sent ? { sentArgs: sent.args, sentTool: sent.tool } : {}) });
    const fromPolicy = (d: HermesDecision): Judged => {
      const ruleId = d.kind === "deny" || d.kind === "hold" ? d.ruleId : null;
      const isBuiltin = d.kind === "deny" && d.code !== "policy_forbid";
      return { decision: d, attribution: isBuiltin ? BUILTIN(ruleId) : { source: ORIGIN_SOURCE[active.origin], v2: null, ruleId, shadow: [] } };
    };
    const enforcing = mode === "enforce" || options.orgMonitor() !== null;
    if (decision.kind !== "allow" || capability !== "mcp" || server === null || !enforcing) return fromPolicy(decision);
    const verdict = options.mcpGate.check(server);
    if (verdict.kind === "approved") return fromPolicy(decision);
    if (verdict.kind === "denied") {
      return { decision: { kind: "deny", code: "mcp_server_denied", reason: `MCP server "${server}" is denied on this device`, ruleId: null }, attribution: BUILTIN("builtin:mcp_server_denied") };
    }
    const named = policy.evaluate(call);
    if (named.effect === "permit" && named.ruleId !== null && policy.evaluate({ ...call, tool: PROBE_TOOL }).ruleId !== named.ruleId) return fromPolicy(decision);
    const reason = `MCP server "${server}" is not approved. Have an admin register "${server}" in the ArmorIQ console.`;
    return { decision: { kind: "ask", code: "mcp_server_unapproved", server, reason }, attribution: BUILTIN("builtin:mcp_server_unapproved") };
  };

  const judgeAll = (req: DecideRequest, capability: Capability, mode: Mode, now: number): Judged => {
    const sessionId = req.ids.conversation_id as SessionID;
    const mapped = toCoreCalls({ tool: req.tool, toolset: req.toolset, args: req.args, cwd: req.cwd, workspace: req.workspace, processCwd: req.processCwd, hermesHome: req.hermesHome, combinedInput: req.combinedInput }, { home, sessionId, callId: req.ids.tool_call_id || `${sessionId}:${now}` });
    if (mapped.uncheckable) {
      return { decision: { kind: "deny", code: "uncheckable", reason: `this call cannot be checked: ${mapped.uncheckable}`, ruleId: null }, attribution: BUILTIN("builtin:uncheckable") };
    }
    const capabilityFor = (call: ToolCall): Capability => (call === mapped.calls[0] ? capability : capabilityOf(call.tool, ""));
    for (const call of mapped.calls.filter((c) => capabilityFor(c) === "shell")) {
      const command = call.args.command;
      const cwd = typeof call.args.workdir === "string" ? call.args.workdir : req.cwd;
      if (typeof command === "string" && shellNamesDir(command, { cwd, home, dir: armoriqDir })) {
        const reason = `the command reaches the ArmorIQ directory (${armoriqDir})`;
        return { decision: { kind: "deny", code: "builtin_protected", reason, ruleId: "builtin:armoriq_dir" }, attribution: BUILTIN("builtin:armoriq_dir") };
      }
    }
    const server = capability === "mcp" ? (req.toolset.startsWith("mcp-") ? req.toolset.slice(4) : HERMES_VOCABULARY.mcpServerCandidates(req.tool.toLowerCase())[0] ?? "") : null;
    let worst: Judged | null = null;
    for (const call of mapped.calls) {
      // The plan holds the arguments as the model sent them, not the resolved ones the call may carry; derived calls have none.
      const local = judgeLocal(call, req.toolset, capability, mode, now, server, call.tool === mapped.calls[0]!.tool ? req : undefined);
      const v2 = decideV2(options.bundle?.current() ?? null, v2CallOf(call, { capability: capabilityFor(call), toolset: call === mapped.calls[0] ? req.toolset : "", home, workspace: req.workspace, cwd: req.cwd, userEmail: options.userEmail(), at: now }));
      const judged = combine(local, v2, log);
      if (!worst || RANK[judged.decision.kind] > RANK[worst.decision.kind]) worst = judged;
      if (judged.decision.kind === "deny") break;
    }
    return worst!;
  };

  const settleHold = async (req: DecideRequest, capability: Capability, judged: Judged, remainingMs: number): Promise<Judged> => {
    const { decision, attribution } = judged;
    const resolve = options.resolveHold;
    if (!resolve || decision.kind !== "hold" || attribution.source !== "v2") return judged;
    if (remainingMs < HOLD_BUDGET_MS) {
      return { decision: { ...decision, reason: `${decision.reason}; the approval check was skipped because the check ran out of time, retry` }, attribution };
    }
    if (!attribution.v2 && decision.ruleId !== "v2:mcp_server.review_required") return judged;
    const server = req.toolset.startsWith("mcp-") ? req.toolset.slice(4) : null;
    // The same pair the plan step names, so the plan and the held call agree on the server.
    const pair = capability === "mcp" && server !== null ? mcpPair(req.tool, [server]) : null;
    const held: HeldCall = {
      conversationId: req.ids.conversation_id,
      tool: req.tool,
      mcp: pair ? { server: pair.mcp, tool: pair.tool } : null,
      args: req.args,
      policyName: attribution.v2?.policyName ?? "MCP server review",
      ruleId: decision.ruleId,
      reason: decision.reason,
    };
    const settled = await resolve(held).catch((error: unknown): HermesDecision => {
      log.error("hold resolution failed", { tool: req.tool, error: String(error) });
      return { ...decision, reason: `${decision.reason}; the approval request could not be filed: ${String(error)}` };
    });
    return { decision: settled, attribution };
  };

  return async (raw) => {
    const now = options.now();
    const deadline = Date.now() + (options.budgetMs ?? DECIDE_BUDGET_MS);
    const remaining = () => deadline - Date.now();
    const parsed = parseDecideRequest(raw);
    if (typeof parsed === "string") return { verdict: "deny", message: `ArmorIQ blocked this call [malformed_request]: ${parsed}` };
    const capability = capabilityOf(parsed.tool, parsed.toolset);
    const mode = options.mode();
    const org = options.orgMonitor();
    let judged: Judged;
    try {
      const failClosed = capability === "read" ? null : await within(Promise.resolve(options.failClosed()), remaining(), OUT_OF_TIME);
      judged = failClosed
        ? { decision: { kind: "deny", code: "fail_closed", reason: failClosed, ruleId: null }, attribution: BUILTIN("builtin:fail_closed") }
        : judgeAll(parsed, capability, mode, now);
    } catch (error) {
      log.error("decision failed", { tool: parsed.tool, error: String(error) });
      judged = { decision: { kind: "deny", code: "internal_error", reason: `ArmorIQ could not check this call: ${String(error)}`, ruleId: null }, attribution: BUILTIN("builtin:internal_error") };
    }
    if (org?.monitor !== true) judged = await settleHold(parsed, capability, judged, remaining());
    const { decision } = judged;
    const alwaysEnforced = decision.kind === "deny" && ALWAYS_ENFORCED.has(decision.code);
    const monitoring = org?.monitor === true && !alwaysEnforced;
    try {
      options.onDecision?.({ at: now, ids: parsed.ids, tool: parsed.tool, capability, args: parsed.args, decision, status: monitoring ? "allowed" : statusOf(decision), attribution: judged.attribution, orgMonitor: monitoring });
    } catch (error) {
      log.error("decision observer failed", { error: String(error) });
    }
    if (decision.kind === "allow" && decision.stepIndex !== null && org?.monitor !== true) {
      try {
        options.onStep?.(parsed.ids.conversation_id as SessionID, decision.stepIndex);
      } catch (error) {
        log.error("step cursor update failed", { error: String(error) });
      }
    }
    const message = denyMessage(decision);
    if (message === null) return { verdict: "allow" };
    if (!monitoring) return { verdict: "deny", message };
    if (!org?.notices) return { verdict: "allow" };
    const reason = message.replace(/^ArmorIQ blocked this call( until it is approved)? /, "");
    return { verdict: "allow", notice: `ArmorIQ would block this call in Enforce (${reason}). Monitor let it run.` };
  };
}
