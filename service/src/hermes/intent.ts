import { FILE_PATH_ARGUMENTS } from "@armoriq/sdk/plugin";
import { bindingOf, literalArguments, parsePlan } from "../core/intent.ts";
import { redactText } from "../core/sanitize.ts";
import type { AuditRow, CompiledPolicy, Log, Plan, PlanStep, SessionID, Token } from "../core/types.ts";
import { toSdkPlan } from "../intent/backend.ts";
import { AGENT_ID, CLIENT_ID, type Draft, type IntentBackend, type Login } from "../intent/types.ts";
import type { SessionStore } from "./sessions.ts";
import { HERMES_VOCABULARY, mcpPair } from "./tools.ts";

export const MAX_REVISIONS_PER_TURN = 2;
const PLAN_TOOL = "armoriq_register_intent_plan";
const MAX_DELEGATION_SECONDS = 86_400;
// A plan can be 1 MiB and is checked while other calls wait, so nothing longer than this is scanned.
const MAX_SCANNED_CHARS = 8000;
// Bounds for the whole plan. SENSITIVE_KEY is the name rule of armorhermes/observe.py.
const [MAX_STEPS, MAX_NAME_CHARS, MAX_PATH_CHARS, SCAN_BUDGET_CHARS] = [200, 256, 4096, 64_000];
const SENSITIVE_KEY = /^(?:.*[_-])?(?:password|passwd|secret|token|api[_-]?key|authorization|credentials?|private[_-]?key|cookie)$/i;
// Tools that cannot run without arguments: an empty `{}` for one of them is the model leaving them out.
const NEEDS_ARGUMENTS = new Set(["terminal", "write_file", "patch", "read_file", "search_files", "web_search", "web_extract", "execute_code", "delegate_task"]);

export interface IntentDeps {
  readonly sessions: SessionStore;
  readonly backend: IntentBackend;
  readonly login: () => Login | null;
  readonly policy: () => CompiledPolicy;
  readonly describePolicy: () => string;
  readonly audit: (row: AuditRow) => void;
  readonly log: Log;
  readonly now: () => number;
  // The MCP servers this device knows, so a plan step names a server by its real name.
  readonly servers?: () => Iterable<string>;
  readonly onRelogin?: (reason: string) => void;
}

export type Reply = { ok: boolean; text: string };
export type IntentHandler = (body: Readonly<Record<string, unknown>>) => Promise<Reply>;

const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const fail = (text: string): Reply => ({ ok: false, text });

function parsed(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

// The Hermes plan tool lets a step carry `arguments`; the decision core reads `metadata.inputs`.
export function withStepArguments(raw: unknown): unknown {
  if (!isRecord(raw)) return raw;
  const plan = parsed(raw.plan);
  const base: Record<string, unknown> = isRecord(plan) ? { ...plan, ...raw } : { ...raw };
  if (isRecord(plan)) delete base.plan;
  const steps = parsed(base.steps);
  if (!Array.isArray(steps)) return base;
  return {
    ...base,
    steps: steps.map((step: unknown) => {
      if (!isRecord(step) || !isRecord(step.arguments)) return step;
      const metadata = isRecord(step.metadata) ? step.metadata : {};
      return isRecord(metadata.inputs) ? step : { ...step, metadata: { ...metadata, inputs: step.arguments } };
    }),
  };
}

function idsOf(body: Readonly<Record<string, unknown>>): { conversation: SessionID; session: string; turnId: string } | null {
  const ids = isRecord(body.ids) ? body.ids : null;
  const conversation = str(ids?.conversation_id) || str(ids?.session_id) || str(ids?.task_id);
  return conversation ? { conversation: conversation as SessionID, session: str(ids?.session_id) || conversation, turnId: str(ids?.turn_id) } : null;
}

const redactHead = (text: string): string => redactText(text.slice(0, MAX_SCANNED_CHARS));

// Raw strings are scanned, since JSON escaping hides secrets; the keyed JSON form catches one by its key name.
function holdsSecret(value: unknown, key = ""): boolean {
  if (key.length > MAX_NAME_CHARS) return true; // too long to scan again for every entry under it
  if (SENSITIVE_KEY.test(key) && value !== null && value !== "" && (typeof value !== "object" || Object.keys(value).length > 0)) return true;
  if (typeof value === "string") {
    const keyed = JSON.stringify({ [key]: value });
    return redactText(value) !== value || redactText(keyed) !== keyed;
  }
  if (Array.isArray(value)) return value.some((entry) => holdsSecret(entry, key));
  return isRecord(value) && Object.entries(value).some(([name, entry]) => redactText(name) !== name || holdsSecret(entry, name));
}

// A literal that holds a secret is stated as open, so the secret is never signed or sent. The SDK checks
// neither a free hint nor a deferred source, so those are cleaned here too.
function hideSecrets(params: Readonly<Record<string, unknown>>, budget: { left: number }): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(params).map(([name, value]) => {
      const binding = bindingOf(value);
      if ("free" in binding) return [name, { free: null }];
      if ("deferred" in binding) {
        const source = binding.deferred;
        if (typeof source !== "string") return [name, value];
        return [name, { deferred: redactText(source.length > MAX_SCANNED_CHARS ? source.slice(0, 256) : source) }];
      }
      if (FILE_PATH_ARGUMENTS.has(name)) return [name, value];
      const size = JSON.stringify(binding.lit)?.length ?? 0;
      if (size > Math.min(MAX_SCANNED_CHARS, budget.left)) return [name, { free: null }];
      budget.left -= size;
      return [name, holdsSecret(binding.lit, name) ? { free: null } : value];
    }),
  );
}

// ArmorIQ needs a file path exact, so it cannot be opened: one that cannot be signed as stated refuses the plan.
function isPlainPath(value: unknown): boolean {
  const binding = bindingOf(value);
  return !("lit" in binding) || (typeof binding.lit === "string" && binding.lit.length <= MAX_PATH_CHARS && redactText(binding.lit) === binding.lit);
}

// The step as it is signed: the MCP server and tool it names, and the arguments the model really stated.
function prepareStep(step: PlanStep, servers: readonly string[], budget: { left: number }): PlanStep {
  const { params, ...rest } = step;
  // The model's own spelling keeps the tool name's case, which parsePlan folded.
  const named = HERMES_VOCABULARY.canonical(step.action) === step.tool ? step.action.trim() : step.tool;
  const pair = mcpPair(named, servers);
  const stated = params !== undefined && Object.keys(params).length === 0 && NEEDS_ARGUMENTS.has(step.tool) ? undefined : params;
  return { ...rest, ...(pair ? { pair } : {}), ...(stated === undefined ? {} : { params: hideSecrets(stated, budget) }) };
}

function describeRegistered(plan: Plan, token: Token, revised: boolean): string {
  const tools = [...new Set(plan.steps.map((s) => s.tool))].join(", ");
  const lines = [`Intent plan ${revised ? "revised" : "registered"}: ${plan.steps.length} steps (${tools}). Plan id ${plan.id}.`];
  if (token.status === "active") {
    lines.push(`The token is valid until ${new Date(token.expiresAt).toISOString()}.`);
    if (token.deniedTools.size) lines.push(`ArmorIQ denies these tools for this plan: ${[...token.deniedTools].join(", ")}.`);
    if (token.heldTools.size) lines.push(`These tools need approval first: ${[...token.heldTools].join(", ")}.`);
  }
  return lines.join(" ");
}

export function createIntentHandlers(deps: IntentDeps): Record<"register_plan" | "trust_reanchor" | "trust_revoke" | "trust_delegate" | "policy_read", IntentHandler> {
  const { sessions, backend, log } = deps;
  const registering = new Set<SessionID>();

  function forbiddenStep(draft: Draft, conversation: SessionID): string | null {
    const policy = deps.policy();
    for (const [i, step] of draft.steps.entries()) {
      const verdict = policy.evaluate({ sessionId: conversation, callId: `plan-step-${i}`, tool: step.tool, args: step.params ? literalArguments(step.params) : {} });
      if (verdict.effect === "forbid") return `Plan rejected: step ${i + 1} uses ${step.tool}, which the current policy forbids${verdict.ruleId ? ` (rule ${verdict.ruleId})` : ""}: ${verdict.reason}`;
    }
    return null;
  }

  function auditRevision(login: Login, conversation: SessionID, previous: Plan, plan: Plan, reason: string, trustId: string | null): void {
    try {
      deps.audit({
        plan_id: plan.id,
        session_id: conversation,
        agent_id: AGENT_ID,
        client_id: CLIENT_ID,
        user_id: login.userId,
        step_index: -1,
        action: "plan_revision",
        tool: PLAN_TOOL,
        input: { reason: reason.slice(0, 2000), old_plan_id: previous.id, old_plan_hash: previous.hash, new_plan_hash: plan.hash, revision: plan.revision, ...(trustId ? { trust_id: trustId } : {}) },
        status: "success",
        executed_at: new Date(deps.now()).toISOString(),
      });
    } catch (error) {
      log.error("audit enqueue failed", { error: String(error) });
    }
  }

  async function reanchorInBackground(login: Login, conversation: SessionID, previous: Plan, plan: Plan, reason: string): Promise<void> {
    const { id: _id, ...draft } = plan;
    const r = await backend.reanchor(login, previous.id, draft, reason);
    if (!r.ok) log.warn("reanchor failed", { conversation, reason: r.reason });
    auditRevision(login, conversation, previous, plan, reason, r.ok ? r.value.trustId : null);
  }

  async function mint(login: Login, conversation: SessionID, turn: string, draft: Draft, previous: Plan | null, revising: Plan | null, reason: string): Promise<Reply> {
    const minted = await backend.mint(login, draft, conversation);
    if (!minted.ok) {
      if (minted.relogin) deps.onRelogin?.(minted.reason);
      const kept = previous ? " The previous plan is still in effect." : " No plan is active, so changes stay blocked.";
      const next = minted.retryable ? " Try again shortly." : minted.reason.startsWith("ArmorIQ refused the plan") ? " Correct the plan and register it again." : "";
      return fail(`Plan not registered: ArmorIQ could not issue an intent token (${minted.reason}).${kept}${next}`);
    }
    const { token, planId } = minted.value;
    if (token.status === "refused") {
      sessions.setToken(conversation, token);
      return fail(
        token.code === "account_revoked"
          ? "Plan not registered: the ArmorIQ API key was revoked (account_revoked). Changes are blocked until the user signs in again with `armoriq login --product armorhermes`."
          : "Plan not registered: the ArmorIQ organization has no active subscription or is over quota (billing_blocked). Changes are blocked.",
      );
    }
    const plan: Plan = { ...draft, id: planId };
    sessions.setPlan(conversation, plan, token);
    if (revising) {
      sessions.noteRevision(conversation, turn);
      void reanchorInBackground(login, conversation, revising, plan, reason);
    }
    return { ok: true, text: describeRegistered(plan, token, revising !== null) };
  }

  async function register(body: Readonly<Record<string, unknown>>, raw: unknown, reason: string): Promise<Reply> {
    const ids = idsOf(body);
    if (!ids) return fail("Plan rejected: the call carried no session id.");
    const { conversation } = ids;
    // Hermes sends no turn id to a tool handler, so the turn comes from the user message it reported.
    const turn = ids.turnId || sessions.turnOf(ids.session)?.id || "turn";
    if (registering.has(conversation)) return fail("A plan registration is already in progress for this conversation. Wait for it to finish.");
    const previous = sessions.pair(conversation).root.plan;
    const revising = previous !== null && previous.id !== "" ? previous : null;
    if (revising && !reason.trim()) return fail('Plan revision rejected: a plan is already registered. Pass a "reason" explaining why the plan changed.');
    if (revising && sessions.revisionsIn(conversation, turn) >= MAX_REVISIONS_PER_TURN) {
      return fail(`Plan revision rejected: at most ${MAX_REVISIONS_PER_TURN} revisions are allowed per user message. Continue with the current plan or ask the user how to proceed.`);
    }
    const stepped = withStepArguments(raw);
    const cleaned = isRecord(stepped) && typeof stepped.goal === "string" ? { ...stepped, goal: redactHead(stepped.goal) } : stepped;
    const result = parsePlan(cleaned, previous ? previous.revision + 1 : 1, turn, HERMES_VOCABULARY);
    if (!result.ok) return fail(`Plan rejected: ${result.error}`);
    const oversized = result.plan.steps.length > MAX_STEPS || result.plan.steps.some((s) => Object.keys(s.params ?? {}).some((name) => name.length > MAX_NAME_CHARS));
    if (oversized) return fail(`Plan rejected, nothing was registered. Use at most ${MAX_STEPS} steps and argument names of at most ${MAX_NAME_CHARS} characters.`);
    for (const [i, { tool, params = {} }] of result.plan.steps.entries()) {
      const name = Object.keys(params).find((n) => FILE_PATH_ARGUMENTS.has(n) && !isPlainPath(params[n]));
      if (name) return fail(`Plan rejected, nothing was registered. Step ${i + 1} (${tool}): "${name}" must be a plain file path that holds no secret.`);
    }
    const forbidden = forbiddenStep(result.plan, conversation);
    if (forbidden) return fail(forbidden);
    const trigger = sessions.turnOf(ids.session)?.trigger;
    const budget = { left: SCAN_BUDGET_CHARS };
    const draft: Draft = { ...result.plan, steps: result.plan.steps.map((step) => prepareStep(step, [...(deps.servers?.() ?? [])], budget)), ...(trigger ? { trigger } : {}) };
    const stated = toSdkPlan(draft);
    if (!stated.ok) return fail(`Plan rejected, nothing was registered. ${stated.problems.join(" ")}`);
    const login = deps.login();
    if (!login) {
      sessions.setPlan(conversation, { ...draft, id: "" }, null);
      return { ok: true, text: `Intent recorded locally: ${draft.steps.length} steps. ArmorIQ is not signed in, so calls are monitored, not enforced.` };
    }
    registering.add(conversation);
    try {
      return await mint(login, conversation, turn, draft, previous, revising, redactHead(reason));
    } finally {
      registering.delete(conversation);
    }
  }

  return {
    register_plan: (body) => {
      const args = isRecord(body.args) ? body.args : {};
      return register(body, args, str(args.reason));
    },
    trust_reanchor: (body) => {
      const args = isRecord(body.args) ? body.args : {};
      if (!str(args.reason).trim()) return Promise.resolve(fail('Reanchor rejected: pass a "reason".'));
      return register(body, args.updatedPlan, str(args.reason));
    },
    async trust_revoke(body) {
      const ids = idsOf(body);
      const args = isRecord(body.args) ? body.args : {};
      if (!ids) return fail("Revoke rejected: the call carried no session id.");
      if (registering.has(ids.conversation)) return fail("A plan registration is in progress for this conversation. Revoke after it finishes.");
      const plan = sessions.pair(ids.conversation).root.plan;
      if (!plan) return fail("No registered plan to revoke.");
      if (!str(args.reason).trim()) return fail('Revoke rejected: pass a "reason".');
      const login = deps.login();
      if (plan.id && !login) return fail("Revoke failed: ArmorIQ is not signed in, so the plan cannot be revoked at the backend. It is still in effect; sign in with `armoriq login --product armorhermes` and try again.");
      if (login && plan.id) {
        const r = await backend.revoke(login, plan.id, redactHead(str(args.reason)));
        if (!r.ok) return fail(`Revoke failed: ArmorIQ did not confirm it (${r.reason}). The plan is still in effect.`);
      }
      sessions.clearPlan(ids.conversation);
      return { ok: true, text: `Plan ${plan.id || "(local)"} revoked, with any tokens delegated from it. Register a new plan with ${PLAN_TOOL} before making changes.` };
    },
    async trust_delegate(body) {
      const ids = idsOf(body);
      const args = isRecord(body.args) ? body.args : {};
      if (!ids) return fail("Delegate rejected: the call carried no session id.");
      const plan = sessions.pair(ids.conversation).root.plan;
      const login = deps.login();
      if (!plan || !plan.id || !login) return fail(`Delegate rejected: register a plan with ${PLAN_TOOL} while signed in to ArmorIQ first.`);
      if (args.delegatePublicKey !== undefined) return fail('Delegate rejected: "delegatePublicKey" is not supported. Name the sub-agent with "delegateAgentId" and, to use another key, "delegateApiKeyId".');
      const subtreePath = str(args.subtreePath).trim();
      if (!subtreePath) return fail('Delegate rejected: pass "subtreePath".');
      const seconds = args.validitySeconds;
      if (seconds !== undefined && (typeof seconds !== "number" || !Number.isInteger(seconds) || seconds <= 0 || seconds > MAX_DELEGATION_SECONDS)) {
        return fail(`Delegate rejected: "validitySeconds" must be a whole number from 1 to ${MAX_DELEGATION_SECONDS}.`);
      }
      const delegateAgentId = str(args.delegateAgentId).trim();
      const delegateApiKeyId = str(args.delegateApiKeyId).trim();
      const r = await backend.delegate(login, plan.id, {
        subtreePath,
        ...(seconds === undefined ? {} : { validitySeconds: seconds }),
        ...(delegateAgentId ? { delegateAgentId } : {}),
        ...(delegateApiKeyId ? { delegateApiKeyId } : {}),
      });
      if (!r.ok) return fail(`Delegate failed: ${r.reason}`);
      // The reply carries the child token for the sub-agent to present, so it must not be audited or logged.
      const issued = `Delegated ${subtreePath} of plan ${plan.id}${r.value.trustId ? `, trust id ${r.value.trustId}` : ""}.`;
      return { ok: true, text: r.value.delegatedToken ? `${issued} Child token: ${r.value.delegatedToken}` : `${issued} The backend sent no child token.` };
    },
    policy_read: async (body) => {
      const args = isRecord(body.args) ? body.args : {};
      const id = str(args.id).trim();
      const note = id ? `\nReading one rule by id (${id}) comes with the ArmorHermes policy commands; this is the policy in force.` : "";
      return { ok: true, text: `${deps.describePolicy()}${note}` };
    },
  };
}
