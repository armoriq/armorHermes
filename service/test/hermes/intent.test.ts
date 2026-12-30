import { describe, expect, test } from "bun:test";
import { compilePolicy, DEFAULT_POLICY_SOURCE } from "../../src/core/policy.ts";
import type { AuditRow, CompiledPolicy, SessionID } from "../../src/core/types.ts";
import { createHermesDecider } from "../../src/hermes/decide.ts";
import { createHermesAudit } from "../../src/hermes/audit.ts";
import { toTraceEvents } from "../../src/hermes/trace-events.ts";
import { createIntentHandlers, type IntentDeps } from "../../src/hermes/intent.ts";
import { createSessionStore } from "../../src/hermes/sessions.ts";
import { HERMES_VOCABULARY } from "../../src/hermes/tools.ts";
import type { CallResult, Draft, IntentBackend, Login, Minted } from "../../src/intent/types.ts";
import { memoryLog } from "../adapter/support/log.ts";

const LOGIN: Login = { backend: "http://backend.test", apiKey: "ak_test_x", userId: "user-1" };
const NOW = 1_800_000_000_000;
const CHILD_TOKEN = "eyJhbGciOiJFZERTQSJ9.child-token-claims.child-token-signature";

function compiled(raw: unknown): CompiledPolicy {
  const c = compilePolicy(raw, HERMES_VOCABULARY);
  if (!c.ok) throw new Error(c.error);
  return c.policy;
}

function backend(mint?: (plan: Draft) => CallResult<Minted>) {
  const seen = { mints: [] as { contextId: string; tools: string[] }[], reanchors: [] as string[], revokes: [] as string[], delegates: [] as unknown[] };
  let n = 0;
  const b: IntentBackend = {
    async mint(_l, plan, contextId) {
      seen.mints.push({ contextId, tools: plan.steps.map((s) => s.tool) });
      if (mint) return mint(plan);
      n += 1;
      return { ok: true, value: { planId: `plan-${n}`, token: { status: "active", jwt: "jwt", expiresAt: NOW + 3_600_000, deniedTools: new Set(["web_extract"]), heldTools: new Set() } } };
    },
    async reanchor(_l, planId, _p, reason) {
      seen.reanchors.push(`${planId}:${reason}`);
      return { ok: true, value: { trustId: "trust-1" } };
    },
    async revoke(_l, planId) {
      seen.revokes.push(planId);
      return { ok: true, value: undefined };
    },
    async delegate(_l, planId, request) {
      seen.delegates.push({ planId, ...request });
      return { ok: true, value: { trustId: "t", delegatedToken: CHILD_TOKEN } };
    },
    async revokeOtherLogins() {},
  };
  return { b, seen };
}

function setup(over: Partial<IntentDeps> = {}) {
  const sessions = createSessionStore();
  const { b, seen } = backend();
  const audits: AuditRow[] = [];
  const handlers = createIntentHandlers({
    sessions,
    backend: b,
    login: () => LOGIN,
    policy: () => compiled(DEFAULT_POLICY_SOURCE),
    describePolicy: () => "Policy: default (allow all).",
    audit: (row) => audits.push(row),
    log: memoryLog(),
    now: () => NOW,
    ...over,
  });
  return { sessions, seen, audits, handlers };
}

const ids = (turn = "u1") => ({ session_id: "s1", conversation_id: "c1", task_id: "t1", turn_id: turn, tool_call_id: "call_1" });
const plan = (tools: string[], extra: Record<string, unknown> = {}) => ({ goal: "do work", steps: tools.map((t) => ({ action: t })), ...extra });

describe("register_plan", () => {
  test("mints a token before replying and keys the plan by conversation", async () => {
    const s = setup();
    const reply = await s.handlers.register_plan({ args: plan(["Bash", "Write"]), ids: ids() });
    expect(reply.ok).toBe(true);
    expect(reply.text).toContain("2 steps");
    expect(s.seen.mints).toEqual([{ contextId: "c1", tools: ["terminal", "write_file"] }]);
    const { root } = s.sessions.pair("c1" as SessionID);
    expect(root.plan?.id).toBe("plan-1");
    expect(root.token?.status).toBe("active");
  });

  test("reports what the backend denied for this plan", async () => {
    const reply = await setup().handlers.register_plan({ args: plan(["web_extract"]), ids: ids() });
    expect(reply.text).toContain("web_extract");
  });

  test("a malformed plan is rejected without a mint", async () => {
    const s = setup();
    const reply = await s.handlers.register_plan({ args: { goal: "x", steps: [] }, ids: ids() });
    expect(reply).toEqual({ ok: false, text: expect.stringContaining("Plan rejected") });
    expect(s.seen.mints).toHaveLength(0);
  });

  test("a step the policy forbids is rejected", async () => {
    const policy = compiled({ schemaVersion: "armor.policy.v1", defaults: { decision: "allow" }, statements: [{ id: "no-bash", effect: "forbid", action: { type: "tool", eq: "Bash" } }] });
    const reply = await setup({ policy: () => policy }).handlers.register_plan({ args: plan(["Bash"]), ids: ids() });
    expect(reply.text).toContain("no-bash");
  });

  test("signed out, the plan is recorded locally and nothing is minted", async () => {
    const s = setup({ login: () => null });
    const reply = await s.handlers.register_plan({ args: plan(["Bash"]), ids: ids() });
    expect(reply.text).toContain("recorded locally");
    expect(s.seen.mints).toHaveLength(0);
  });

  test("a failed mint keeps the previous plan and says so", async () => {
    const sessions = createSessionStore();
    const ok = setup({ sessions });
    await ok.handlers.register_plan({ args: plan(["Bash"]), ids: ids() });
    const { b } = backend(() => ({ ok: false, retryable: true, reason: "HTTP 503" }));
    const failing = setup({ sessions, backend: b });
    const reply = await failing.handlers.register_plan({ args: plan(["Write"], { reason: "need writes" }), ids: ids("u2") });
    expect(reply.text).toContain("HTTP 503");
    expect(sessions.pair("c1" as SessionID).root.plan?.id).toBe("plan-1");
  });

  test("a refused key or subscription is reported and stored", async () => {
    const { b } = backend(() => ({ ok: true, value: { planId: "", token: { status: "refused", code: "billing_blocked" } } }));
    const s = setup({ backend: b });
    expect((await s.handlers.register_plan({ args: plan(["Bash"]), ids: ids() })).text).toContain("billing_blocked");
    expect(s.sessions.pair("c1" as SessionID).root.token).toEqual({ status: "refused", code: "billing_blocked" });
  });
});

describe("revisions", () => {
  test("a second plan needs a reason, then reanchors and writes an audit row", async () => {
    const s = setup();
    await s.handlers.register_plan({ args: plan(["Bash"]), ids: ids() });
    expect((await s.handlers.register_plan({ args: plan(["Write"]), ids: ids() })).text).toContain('"reason"');
    const reply = await s.handlers.register_plan({ args: plan(["Write"], { reason: "need writes" }), ids: ids() });
    expect(reply.ok).toBe(true);
    await Bun.sleep(5);
    expect(s.seen.reanchors).toEqual(["plan-1:need writes"]);
    expect(s.audits[0]).toMatchObject({ action: "plan_revision", tool: "armoriq_register_intent_plan", status: "success", agent_id: "hermes", client_id: "armorhermes" });
    expect(s.audits[0]).not.toHaveProperty("error_message");
  });

  test("at most two revisions per user turn", async () => {
    const s = setup();
    await s.handlers.register_plan({ args: plan(["Bash"]), ids: ids() });
    await s.handlers.register_plan({ args: plan(["Write"], { reason: "a" }), ids: ids() });
    await s.handlers.register_plan({ args: plan(["patch"], { reason: "b" }), ids: ids() });
    expect((await s.handlers.register_plan({ args: plan(["read_file"], { reason: "c" }), ids: ids() })).text).toContain("at most 2");
    expect((await s.handlers.register_plan({ args: plan(["read_file"], { reason: "c" }), ids: ids("u2") })).ok).toBe(true);
  });

  test("trust_reanchor registers the updated plan with its reason", async () => {
    const s = setup();
    await s.handlers.register_plan({ args: plan(["Bash"]), ids: ids() });
    const reply = await s.handlers.trust_reanchor({ args: { updatedPlan: plan(["Bash", "Write"]), reason: "scope grew" }, ids: ids() });
    expect(reply.ok).toBe(true);
    expect(s.sessions.pair("c1" as SessionID).root.plan?.steps).toHaveLength(2);
  });
});

describe("revoke and delegate", () => {
  test("revoke clears the plan and revokes it at the backend", async () => {
    const s = setup();
    await s.handlers.register_plan({ args: plan(["Bash"]), ids: ids() });
    expect((await s.handlers.trust_revoke({ args: { reason: "done", cascade: true }, ids: ids() })).ok).toBe(true);
    expect(s.seen.revokes).toEqual(["plan-1"]);
    expect(s.sessions.pair("c1" as SessionID).root.plan).toBeNull();
  });

  test("revoke with nothing registered says so", async () => {
    expect((await setup().handlers.trust_revoke({ args: { reason: "x" }, ids: ids() })).ok).toBe(false);
  });

  test("delegate needs a minted plan and a subtree path", async () => {
    const s = setup();
    expect((await s.handlers.trust_delegate({ args: { subtreePath: "/0" }, ids: ids() })).ok).toBe(false);
    await s.handlers.register_plan({ args: plan(["Bash"]), ids: ids() });
    expect((await s.handlers.trust_delegate({ args: {}, ids: ids() })).ok).toBe(false);
    const reply = await s.handlers.trust_delegate({ args: { subtreePath: "/0", validitySeconds: 300, delegateAgentId: "child", delegateApiKeyId: "key-2" }, ids: ids() });
    expect(reply).toEqual({ ok: true, text: expect.stringContaining(`Child token: ${CHILD_TOKEN}`) });
    expect(reply.text).toContain("trust id t");
    expect(s.seen.delegates).toEqual([{ planId: "plan-1", subtreePath: "/0", validitySeconds: 300, delegateAgentId: "child", delegateApiKeyId: "key-2" }]);
  });

  test("delegate sends only the fields that were passed", async () => {
    const s = setup();
    await s.handlers.register_plan({ args: plan(["Bash"]), ids: ids() });
    await s.handlers.trust_delegate({ args: { subtreePath: " /steps/[0] " }, ids: ids() });
    expect(s.seen.delegates).toEqual([{ planId: "plan-1", subtreePath: "/steps/[0]" }]);
  });

  test("the old delegatePublicKey is refused with the names that replace it", async () => {
    const s = setup();
    await s.handlers.register_plan({ args: plan(["Bash"]), ids: ids() });
    const reply = await s.handlers.trust_delegate({ args: { delegatePublicKey: "pk", subtreePath: "/0" }, ids: ids() });
    expect(reply.ok).toBe(false);
    expect(reply.text).toContain("delegateAgentId");
    expect(reply.text).toContain("delegateApiKeyId");
    expect(s.seen.delegates).toEqual([]);
  });

  test("a delegation that fails says why and returns no token", async () => {
    const s = setup({ backend: { ...backend().b, delegate: async () => ({ ok: false, retryable: false, reason: "Delegation failed: subtree_not_found" }) } });
    await s.handlers.register_plan({ args: plan(["Bash"]), ids: ids() });
    const reply = await s.handlers.trust_delegate({ args: { subtreePath: "/9" }, ids: ids() });
    expect(reply).toEqual({ ok: false, text: "Delegate failed: Delegation failed: subtree_not_found" });
  });

  // The reply holds a child token, and Hermes reports a tool's reply in post_tool_call. Neither the audit
  // row nor the trace event may carry it.
  test("the child token reaches neither the audit row nor the trace event", async () => {
    const s = setup();
    await s.handlers.register_plan({ args: plan(["Bash"]), ids: ids() });
    const reply = await s.handlers.trust_delegate({ args: { subtreePath: "/0" }, ids: ids() });
    expect(reply.text).toContain(CHILD_TOKEN);
    const rows: AuditRow[] = [];
    const audit = createHermesAudit({ enqueue: (row) => rows.push(row), sessions: s.sessions, identity: () => ({ userId: "user-1", email: "a@b.test" }), log: memoryLog(), now: () => NOW });
    const event = { event: "post_tool_call", data: { tool_name: "armoriq_trust_delegate", tool_call_id: "call_9", session_id: "s1", conversation_id: "c1", args: { subtreePath: "/0" }, status: "ok", result: reply.text, duration_ms: 5 } };
    audit.onEvent(event);
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain("child-token-claims");
    // The whole reply stays out, so this does not depend on redaction knowing the token's shape.
    audit.onEvent({ ...event, data: { ...event.data, tool_call_id: "call_10", result: "Delegated /0 to opaque-child-secret" } });
    expect(rows).toHaveLength(2);
    expect(JSON.stringify(rows)).not.toContain("opaque-child-secret");
    expect(JSON.stringify(toTraceEvents(event, (id) => id))).not.toContain("child-token-claims");
  });
});

describe("policy_read", () => {
  test("describes the policy in force", async () => {
    expect(await setup().handlers.policy_read({ args: {}, ids: ids() })).toEqual({ ok: true, text: "Policy: default (allow all)." });
  });
});

describe("a registered plan reaches the decider", () => {
  test("in Enforce, planned calls run and unplanned ones drift", async () => {
    const s = setup();
    const active = { policy: compiled(DEFAULT_POLICY_SOURCE), origin: "default" as const, backendVersion: null };
    const decide = createHermesDecider({
      policy: { current: () => active, refresh: async () => ({ kind: "skipped", reason: "" }), remoteSource: () => null, stop() {} },
      bundle: null,
      mcpGate: { check: () => ({ kind: "approved" }), approve: () => true, deny() {}, sync: async () => ({ kind: "skipped", reason: "" }), statuses: () => new Map() },
      sessions: (id) => s.sessions.pair(id),
      home: "/ahtest/dev",
      mode: () => "enforce",
      orgMonitor: () => null,
      failClosed: () => null,
      userEmail: () => undefined,
      log: memoryLog(),
      now: () => NOW,
    });
    const call = (tool: string, args: Record<string, unknown>) => decide({ tool, toolset: "", args, ids: ids(), cwd: "/ahtest/dev/ws", workspace: "/ahtest/dev/ws" });
    expect((await call("terminal", { command: "ls" })).verdict).toBe("deny");
    await s.handlers.register_plan({ args: plan(["Bash"]), ids: ids() });
    expect(await call("terminal", { command: "ls" })).toEqual({ verdict: "allow" });
    const drift = await call("write_file", { path: "a.ts", content: "x" });
    expect(drift.verdict === "deny" && drift.message).toContain("[intent_drift]");
  });
});

describe("revoke", () => {
  test("a minted plan cannot be revoked while signed out, and stays in effect", async () => {
    const sessions = createSessionStore();
    await setup({ sessions }).handlers.register_plan({ args: plan(["Bash"]), ids: ids() });
    const out = await setup({ sessions, login: () => null }).handlers.trust_revoke({ args: { reason: "x" }, ids: ids() });
    expect(out.ok).toBe(false);
    expect(sessions.pair("c1" as SessionID).root.plan?.id).toBe("plan-1");
  });

  test("revoke waits for a registration in progress instead of being undone by it", async () => {
    let release: () => void = () => {};
    const { b } = backend(() => ({ ok: true, value: { planId: "plan-x", token: { status: "active", jwt: "j", expiresAt: NOW + 1000, deniedTools: new Set(), heldTools: new Set() } } }));
    const gated: IntentBackend = { ...b, mint: async (...a) => (await new Promise<void>((r) => (release = r)), b.mint(...a)) };
    const s = setup({ backend: gated });
    const registering = s.handlers.register_plan({ args: plan(["Bash"]), ids: ids() });
    expect((await s.handlers.trust_revoke({ args: { reason: "x" }, ids: ids() })).ok).toBe(false);
    release();
    await registering;
  });
});

describe("plan step arguments", () => {
  test("steps[].arguments from the Hermes tool schema become the step's inputs", async () => {
    const s = setup();
    await s.handlers.register_plan({ args: { goal: "g", steps: [{ action: "terminal", arguments: { command: "ls" } }] }, ids: ids() });
    expect(s.sessions.pair("c1" as SessionID).root.plan?.steps[0]?.params).toEqual({ command: "ls" });
  });
});

describe("policy_read and revoke wording", () => {
  test("reading one rule by id says it is not available yet and still gives the summary", async () => {
    const out = await setup().handlers.policy_read({ args: { id: "no-rm" }, ids: ids() });
    expect(out.ok).toBe(true);
    expect(out.text).toContain("Policy: default (allow all).");
    expect(out.text).toContain("no-rm");
  });

  test("revoke says delegated tokens go with it", async () => {
    const s = setup();
    await s.handlers.register_plan({ args: plan(["Bash"]), ids: ids() });
    expect((await s.handlers.trust_revoke({ args: { reason: "done" }, ids: ids() })).text).toContain("delegated");
  });
});

describe("session to conversation", () => {
  test("a session id seen with a conversation id finds that conversation's plan", async () => {
    const s = setup();
    await s.handlers.register_plan({ args: plan(["Bash"]), ids: ids() });
    s.sessions.link("s-rotated", "c1" as SessionID);
    expect(s.sessions.conversationOf("s-rotated")).toBe("c1");
    expect(s.sessions.conversationOf("unknown")).toBe("unknown");
  });
});

describe("ids fall back to task_id", () => {
  test("a plan registered with only a task id is kept under it", async () => {
    const s = setup();
    const out = await s.handlers.register_plan({ args: plan(["Bash"]), ids: { session_id: "", conversation_id: "", task_id: "t-9" } });
    expect(out.ok).toBe(true);
    expect(s.sessions.pair("t-9" as SessionID).root.plan).not.toBeNull();
  });
});
