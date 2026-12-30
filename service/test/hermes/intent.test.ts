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
  const seen = { mints: [] as { contextId: string; tools: string[] }[], drafts: [] as Draft[], reanchors: [] as string[], revokes: [] as string[], revokeReasons: [] as string[], delegates: [] as unknown[] };
  let n = 0;
  const b: IntentBackend = {
    async mint(_l, plan, contextId) {
      seen.mints.push({ contextId, tools: plan.steps.map((s) => s.tool) });
      seen.drafts.push(plan);
      if (mint) return mint(plan);
      n += 1;
      return { ok: true, value: { planId: `plan-${n}`, token: { status: "active", jwt: "jwt", expiresAt: NOW + 3_600_000, deniedTools: new Set(["web_extract"]), heldTools: new Set() } } };
    },
    async reanchor(_l, planId, _p, reason) {
      seen.reanchors.push(`${planId}:${reason}`);
      return { ok: true, value: { trustId: "trust-1" } };
    },
    async revoke(_l, planId, reason) {
      seen.revokes.push(planId);
      seen.revokeReasons.push(reason);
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
// Every step states its arguments, as the SDK requires.
const STATED: Record<string, Record<string, unknown>> = { Bash: { command: "ls" }, Write: { path: "a.ts", content: "x" }, patch: { path: "a.ts" }, read_file: { path: "a.ts" }, web_extract: { urls: ["https://a.test"] } };
const plan = (tools: string[], extra: Record<string, unknown> = {}) => ({ goal: "do work", steps: tools.map((t) => ({ action: t, arguments: STATED[t] ?? {} })), ...extra });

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
    await s.handlers.register_plan({ args: { goal: "g", steps: [...plan(["Bash"]).steps, { action: "mcp__srv__Create_Issue", arguments: {} }] }, ids: ids() });
    expect(await call("terminal", { command: "ls" })).toEqual({ verdict: "allow" });
    expect(await call("mcp__srv__Create_Issue", {})).toEqual({ verdict: "allow" });
    expect(await call("mcp__srv__create_issue", {})).toMatchObject({ message: expect.stringContaining("[intent_drift]") });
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

describe("version 2 plans", () => {
  const step = (action: string, extra: Record<string, unknown>) => ({ goal: "g", steps: [{ action, ...extra }] });
  const NO_RM = compiled({ schemaVersion: "armor.policy.v1", defaults: { decision: "allow" }, statements: [{ id: "no-rm", effect: "forbid", action: { type: "tool", eq: "Bash" }, conditions: [{ field: "bash.program", op: "eq", value: "rm" }] }] });

  test.each<[string, string[], string, string]>([
    ["a server with a dot, known by its folded name", ["my.svc"], "mcp__my_svc__Do_It", "my.svc/Do_It"],
    ["a server whose name holds __, the longest known one wins", ["a__b", "a"], "mcp__a__b__tool", "a__b/tool"],
    ["an unknown server is the first candidate, case kept", [], "mcp__GitHub__create_issue", "GitHub/create_issue"],
  ])("MCP pair: %s", async (_label, servers, tool, pair) => {
    const s = setup({ servers: () => servers });
    const reply = await s.handlers.register_plan({ args: step(tool, { arguments: { title: "t" } }), ids: ids() });
    expect(reply.ok).toBe(true);
    const planned = s.seen.drafts[0]?.steps[0];
    expect(`${planned?.pair?.mcp}/${planned?.pair?.tool}`).toBe(pair);
  });

  test("a built-in tool has no pair, and the SDK plan names it under hermes", async () => {
    const s = setup();
    await s.handlers.register_plan({ args: plan(["Bash"]), ids: ids() });
    expect(s.seen.drafts[0]?.steps[0]?.pair).toBeUndefined();
  });

  test("a literal that holds a secret is stated as open, a file path and a plain literal are kept", async () => {
    const s = setup();
    const secret = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
    await s.handlers.register_plan({ args: step("Write", { arguments: { path: "a.ts", content: `token=${secret}`, mode: { lit: "w" } } }), ids: ids() });
    const params = s.seen.drafts[0]?.steps[0]?.params;
    expect(params).toEqual({ path: "a.ts", content: { free: null }, mode: { lit: "w" } });
    expect(JSON.stringify(s.seen.drafts)).not.toContain(secret);
  });

  test.each<[string, boolean]>([["signed in", true], ["signed out", false]])("a step with no arguments is rejected with nothing registered (%s)", async (_label, signedIn) => {
    const s = setup({ login: () => (signedIn ? LOGIN : null) });
    for (const args of [step("Bash", {}), step("Bash", { arguments: {} })]) {
      const reply = await s.handlers.register_plan({ args, ids: ids() });
      expect(reply).toEqual({ ok: false, text: expect.stringContaining("Plan rejected, nothing was registered. Step 1 (terminal) states no arguments.") });
    }
    expect(s.seen.mints).toHaveLength(0);
    expect(s.sessions.pair("c1" as SessionID).root.plan).toBeNull();
  });

  test("{} is kept for a tool that takes no arguments", async () => {
    const s = setup();
    expect((await s.handlers.register_plan({ args: step("mcp__srv__ping", { arguments: {} }), ids: ids() })).ok).toBe(true);
    expect(s.seen.drafts[0]?.steps[0]?.params).toEqual({});
  });

  test("the SDK's own advice reaches the model when a file path is open", async () => {
    const reply = await setup().handlers.register_plan({ args: step("Write", { arguments: { path: { free: null }, content: "x" } }), ids: ids() });
    expect(reply.text).toContain('"path" is a file path and must be its exact value');
  });

  test("the policy judges the literal inside {lit}, as it does a raw value", async () => {
    for (const command of ["rm x", { lit: "rm x" }]) {
      const reply = await setup({ policy: () => NO_RM }).handlers.register_plan({ args: step("Bash", { arguments: { command } }), ids: ids() });
      expect(reply.text).toContain("no-rm");
    }
    expect((await setup({ policy: () => NO_RM }).handlers.register_plan({ args: step("Bash", { arguments: { command: { free: null } } }), ids: ids() })).ok).toBe(true);
  });

  test("the trigger is the noted user turn; with none noted the plan carries no trigger", async () => {
    const s = setup();
    const hash = "ab".repeat(32);
    await s.handlers.register_plan({ args: plan(["Bash"]), ids: { ...ids(""), conversation_id: "c0", session_id: "s0" } });
    s.sessions.noteTurn("s1", "u1", hash);
    await s.handlers.register_plan({ args: plan(["Bash"]), ids: ids("") });
    expect(s.seen.drafts.map((d) => d.trigger)).toEqual([undefined, { turn: 1, request_sha256: hash }]);
    expect(s.sessions.pair("c1" as SessionID).root.plan?.trigger).toEqual({ turn: 1, request_sha256: hash });
  });

  test("a new noted turn resets the revision count, though Hermes sends no turn id to the tool", async () => {
    const s = setup();
    const call = (reason: string) => s.handlers.register_plan({ args: plan(["Bash"], { reason }), ids: ids("") });
    s.sessions.noteTurn("s1", "t1", null);
    await call("");
    await call("a");
    await call("b");
    expect((await call("c")).text).toContain("at most 2");
    s.sessions.noteTurn("s1", "t2", null);
    expect((await call("c")).ok).toBe(true);
  });

  test.each<[string, CallResult<Minted>, string, string[]]>([
    ["retryable", { ok: false, retryable: true, reason: "HTTP 503" }, "Try again shortly.", ["Correct the plan"]],
    ["a refused plan", { ok: false, retryable: false, reason: "ArmorIQ refused the plan at /steps/0: bad" }, "Correct the plan and register it again.", ["Try again"]],
    ["another cause", { ok: false, retryable: false, reason: "HTTP 413: too large" }, "HTTP 413: too large", ["Try again", "Correct the plan"]],
  ])("a failed mint, %s", async (_label, failure, has, hasNot) => {
    const reply = await setup({ backend: backend(() => failure).b }).handlers.register_plan({ args: plan(["Bash"]), ids: ids() });
    expect(reply.text).toContain(has);
    for (const text of hasNot) expect(reply.text).not.toContain(text);
  });
});

describe("nothing secret is signed", () => {
  const ghp = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
  const open = { free: null };

  test.each<[string, unknown, unknown]>([
    ["a quoted assignment", 'export API_KEY="s3cretvalue123"', open],
    ["a key after a newline", `x\n${ghp}`, open],
    ["a nested string", { a: [1, { b: `x\n${ghp}` }] }, open],
    ["a secret key name", { password: "hunter2hunter2" }, open],
    ["a nested secret key name", [{ db: { password: "hunter2hunter2" } }], open],
    ["a list under a secret key name", { password: ["hunter2hunter2"] }, open],
    ["a literal too long to scan", "-eyJ".repeat(2001), open],
    ...[{ password: "abc" }, { api_key: 12345678 }, { credentials: { user: "x" } }].map((v): [string, unknown, unknown] => ["a value under a sensitive name", v, open]),
    ["a free hint", { free: `x ${ghp}` }, open],
    ["a deferred source", { deferred: `step 1 ${ghp}` }, { deferred: "step 1 <redacted>" }],
    ["a huge deferred source", { deferred: "s".repeat(9000) }, { deferred: "s".repeat(256) }],
  ])("%s", async (_label, content, expected) => {
    const s = setup();
    await s.handlers.register_plan({ args: { goal: "g", steps: [{ action: "Write", arguments: { path: "a.ts", content } }] }, ids: ids() });
    expect(s.seen.drafts[0]?.steps[0]?.params?.content).toEqual(expected);
  });

  const write = (args: Record<string, unknown>) => ({ action: "Write", arguments: args });
  test.each<[string, unknown[]]>([
    ['nothing was registered. Step 1 (write_file): "path" must be a plain file path that holds no secret.', [write({ path: `/tmp/${ghp}` })]],
    ['"path" must be a plain', [write({ path: "a".repeat(4097) })]],
    ['"path" must be a plain', [write({ path: ["a.ts"] })]],
    ["at most 200 steps", Array(201).fill(write({ path: "a.ts" }))],
    ["at most 256 characters", [write({ ["n".repeat(257)]: 1 })]],
  ])("refused before the mint (%#): %s", async (why, steps) => {
    const s = setup();
    expect(await s.handlers.register_plan({ args: { goal: "g", steps }, ids: ids() })).toEqual({ ok: false, text: expect.stringContaining(why) });
    expect(s.seen.mints).toHaveLength(0);
  });
  test("the plan has one scan budget of 64,000 characters", async () => {
    const s = setup();
    await s.handlers.register_plan({ args: { goal: "g", steps: Array(9).fill(write({ path: "a.ts", content: "g".repeat(7998) })) }, ids: ids() });
    expect(JSON.stringify(s.seen.drafts[0]?.steps.map((st) => st.params?.content)).split('{"free":null}')).toHaveLength(2);
  });

  test.each([[`use ${ghp}`, "use <redacted>"], ["g".repeat(9000), "g".repeat(8000)]])("the goal and the revision reason are redacted (%#)", async (text, clean) => {
    const s = setup();
    await s.handlers.register_plan({ args: plan(["Bash"]), ids: ids() });
    await s.handlers.register_plan({ args: plan(["Bash"], { goal: text, reason: text }), ids: ids() });
    await Bun.sleep(5);
    expect(s.seen.drafts[1]?.goal).toBe(clean);
    expect(s.seen.reanchors).toEqual([`plan-1:${clean}`]);
    expect(s.audits[0]?.input).toMatchObject({ reason: clean.slice(0, 2000) });
    await s.handlers.trust_revoke({ args: { reason: text }, ids: ids() });
    expect(s.seen.revokeReasons).toEqual([clean]);
  });
});
