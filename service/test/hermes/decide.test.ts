import { describe, expect, test } from "bun:test";
import type { McpGate, McpVerdict } from "../../src/adapter/mcp-gate.ts";
import type { PolicyBundle } from "../../src/adapter/policy-v2.ts";
import type { ActivePolicy, PolicySource } from "../../src/adapter/policy-source.ts";
import { compilePolicy, DEFAULT_POLICY_SOURCE } from "../../src/core/policy.ts";
import type { Mode, Session, SessionID } from "../../src/core/types.ts";
import { createHermesDecider, type DecisionRecord, type HeldCall, type HermesDeciderOptions, type OrgMonitor } from "../../src/hermes/decide.ts";
import { HERMES_VOCABULARY } from "../../src/hermes/tools.ts";
import { agentOf, doc, entry, ORG } from "../adapter/support/v2.ts";
import { memoryLog } from "../adapter/support/log.ts";

const HOME = "/ahtest/dev";
const WS = `${HOME}/ws`;

function policyOf(raw: unknown): PolicySource {
  const compiled = compilePolicy(raw, HERMES_VOCABULARY);
  if (!compiled.ok) throw new Error(compiled.error);
  const active: ActivePolicy = { policy: compiled.policy, origin: "file", backendVersion: null };
  return { current: () => active, refresh: async () => ({ kind: "skipped", reason: "test" }), remoteSource: () => null, stop() {} };
}

const forbid = (id: string, tool: string) => ({ schemaVersion: "armor.policy.v1", defaults: { decision: "allow" }, statements: [{ id, effect: "forbid", action: { type: "tool", eq: tool } }] });

function gate(statuses: Record<string, McpVerdict["kind"]> = {}): McpGate {
  return {
    check: (server): McpVerdict => {
      const kind = statuses[server] ?? "unapproved";
      return kind === "unapproved" ? { kind, firstSeen: false } : { kind };
    },
    approve: () => true,
    deny() {},
    sync: async () => ({ kind: "skipped", reason: "test" }),
    statuses: () => new Map(),
  };
}

const session = (id: string, mode: Mode): Session => ({ id: id as SessionID, parentId: null, mode, plan: null, token: null, stepCursor: 0, revisionsThisMessage: 0, currentMessageId: null });

type Setup = Partial<Omit<HermesDeciderOptions, "mode" | "orgMonitor">> & { mode?: Mode; orgMonitor?: OrgMonitor };

function decider(setup: Setup = {}) {
  const records: DecisionRecord[] = [];
  const decide = createHermesDecider({
    policy: setup.policy ?? policyOf(DEFAULT_POLICY_SOURCE),
    bundle: setup.bundle ?? null,
    mcpGate: setup.mcpGate ?? gate(),
    sessions: setup.sessions ?? ((id) => ({ session: session(id, "enforce"), root: session(id, "enforce") })),
    home: HOME,
    mode: () => setup.mode ?? "enforce",
    orgMonitor: () => setup.orgMonitor ?? null,
    failClosed: setup.failClosed ?? (() => null),
    userEmail: () => "dev@example.com",
    log: memoryLog(),
    now: () => 1_800_000_000_000,
    onDecision: (r) => records.push(r),
    ...(setup.resolveHold ? { resolveHold: setup.resolveHold } : {}),
    ...(setup.onStep ? { onStep: setup.onStep } : {}),
    ...(setup.budgetMs ? { budgetMs: setup.budgetMs } : {}),
  });
  return { decide, records };
}

const request = (tool: string, args: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  tool,
  toolset: "",
  capability: "other",
  args,
  ids: { session_id: "s1", conversation_id: "c1", task_id: "t1", turn_id: "u1", tool_call_id: "call_1" },
  cwd: WS,
  workspace: WS,
  ...extra,
});

const bundleOf = (rules: string, extra = ""): PolicyBundle => {
  const agent = agentOf([entry("Org", "org", "active", doc("org", ORG, rules, "allow", extra))]);
  return { current: () => agent, agentMissing: () => false, refresh: async () => ({ kind: "unchanged" }), stop() {} };
};

describe("request validation", () => {
  test.each([
    [{}],
    [{ ...request("terminal", { command: "ls" }), cwd: "relative" }],
    [{ ...request("terminal", { command: "ls" }), args: "ls" }],
    [{ ...request("terminal", { command: "ls" }), workspace: undefined }],
    [{ ...request("terminal", { command: "ls" }), workspace: "relative" }],
  ])("a malformed request is denied: %j", async (body) => {
    const v = await decider({ mode: "monitor" }).decide(body);
    expect(v.verdict).toBe("deny");
  });
});

describe("enforce", () => {
  test("a change with no plan is denied and names the Hermes plan tool", async () => {
    const v = await decider().decide(request("terminal", { command: "ls" }));
    expect(v).toEqual({ verdict: "deny", message: expect.stringContaining("[intent_plan_missing]") });
    expect(v.verdict === "deny" && v.message).toContain("armoriq_register_intent_plan");
  });

  test("a read needs no plan", async () => {
    expect(await decider().decide(request("read_file", { path: "src/a.ts" }))).toEqual({ verdict: "allow" });
  });

  test("a local policy forbid on Bash reaches terminal, even in monitor", async () => {
    const v = await decider({ mode: "monitor", policy: policyOf(forbid("no-bash", "Bash")) }).decide(request("terminal", { command: "ls" }));
    expect(v.verdict === "deny" && v.message).toContain("[policy_forbid]");
  });

  test("each segment of a shell line is judged", async () => {
    const policy = policyOf({ schemaVersion: "armor.policy.v1", defaults: { decision: "allow" }, statements: [{ id: "no-rm", effect: "forbid", action: { type: "tool", eq: "Bash" }, conditions: [{ field: "bash.program", op: "eq", value: "rm" }] }] });
    const v = await decider({ mode: "monitor", policy }).decide(request("terminal", { command: "ls && rm -rf build" }));
    expect(v.verdict).toBe("deny");
  });

  test("~/.armoriq is protected in every mode", async () => {
    const v = await decider({ mode: "monitor" }).decide(request("read_file", { path: "~/.armoriq/credentials.json" }));
    expect(v.verdict === "deny" && v.message).toContain("[builtin_protected]");
  });

  test("an uncheckable call is denied", async () => {
    const v = await decider({ mode: "monitor" }).decide(request("read_file", { path: "~root/.ssh/id_rsa" }));
    expect(v.verdict === "deny" && v.message).toContain("cannot be checked");
  });
});

describe("fail closed", () => {
  test("a backend state that forces fail-closed denies changes and lets reads run", async () => {
    const d = decider({ mode: "monitor", failClosed: () => "the ArmorIQ session expired; run `armoriq login --product armorhermes`" });
    const change = await d.decide(request("write_file", { path: "a.ts", content: "x" }));
    expect(change.verdict === "deny" && change.message).toContain("session expired");
    expect(await d.decide(request("read_file", { path: "a.ts" }))).toEqual({ verdict: "allow" });
  });

  test("a decision that throws is denied", async () => {
    const policy: PolicySource = { current: () => { throw new Error("boom"); }, refresh: async () => ({ kind: "skipped", reason: "" }), remoteSource: () => null, stop() {} };
    const v = await decider({ mode: "monitor", policy }).decide(request("terminal", { command: "ls" }));
    expect(v.verdict === "deny" && v.message).toContain("[internal_error]");
  });
});

describe("v2", () => {
  test("a v2 block wins over a v1 allow and names its policy", async () => {
    const v = await decider({ mode: "monitor", bundle: bundleOf("      Bash: block\n") }).decide(request("terminal", { command: "ls" }));
    expect(v.verdict === "deny" && v.message).toContain('ArmorIQ policy "Org"');
  });

  test("a v2 hold is a deny that says it waits for approval", async () => {
    const v = await decider({ mode: "monitor", bundle: bundleOf("      Bash: hold\n", "  approvalDefaults: {approvers: 1, roles: [admin]}\n") }).decide(request("terminal", { command: "ls" }));
    expect(v.verdict === "deny" && v.message).toContain("[approval_required]");
  });

  test("web_extract is denied when any URL is denied", async () => {
    const bundle = bundleOf("      Bash: allow\n", '  network:\n    deny: ["evil.example"]\n');
    const v = await decider({ mode: "monitor", bundle }).decide(request("web_extract", { urls: ["https://ok.example/", "https://evil.example/"] }));
    expect(v.verdict).toBe("deny");
  });
});

describe("MCP servers", () => {
  const mcp = (server: string) => request(`mcp__${server}__shout`, { text: "hi" }, { toolset: `mcp-${server}` });

  test("an unknown server waits for approval", async () => {
    const v = await decider({ mode: "monitor", orgMonitor: { monitor: false, notices: false } }).decide(mcp("echo"));
    expect(v.verdict === "deny" && v.message).toContain('MCP server "echo" is not approved');
  });

  test("a denied server is blocked", async () => {
    const v = await decider({ mode: "monitor", orgMonitor: { monitor: false, notices: false }, mcpGate: gate({ echo: "denied" }) }).decide(mcp("echo"));
    expect(v.verdict === "deny" && v.message).toContain("[mcp_server_denied]");
  });

  test("an approved server runs", async () => {
    expect(await decider({ mode: "monitor", orgMonitor: { monitor: false, notices: false }, mcpGate: gate({ echo: "approved" }) }).decide(mcp("echo"))).toEqual({ verdict: "allow" });
  });
});

describe("workspace Monitor", () => {
  test("Quiet lets a blocked call run and records what Enforce would do", async () => {
    const d = decider({ mode: "monitor", policy: policyOf(forbid("no-bash", "Bash")), orgMonitor: { monitor: true, notices: false } });
    expect(await d.decide(request("terminal", { command: "ls" }))).toEqual({ verdict: "allow" });
    expect(d.records[0]).toMatchObject({ status: "allowed", orgMonitor: true, decision: { kind: "deny", code: "policy_forbid" } });
  });

  test("Show in chat adds a notice for the person", async () => {
    const d = decider({ mode: "monitor", policy: policyOf(forbid("no-bash", "Bash")), orgMonitor: { monitor: true, notices: true } });
    const v = await d.decide(request("terminal", { command: "ls" }));
    expect(v).toEqual({ verdict: "allow", notice: expect.stringContaining("would block this call in Enforce") });
  });

  test("~/.armoriq stays blocked under Monitor", async () => {
    const d = decider({ mode: "monitor", orgMonitor: { monitor: true, notices: false } });
    expect((await d.decide(request("read_file", { path: "~/.armoriq/credentials.json" }))).verdict).toBe("deny");
  });

  test("each decision is recorded once with the Hermes ids", async () => {
    const d = decider();
    await d.decide(request("terminal", { command: "ls" }));
    expect(d.records).toHaveLength(1);
    expect(d.records[0]).toMatchObject({ status: "blocked", tool: "terminal", capability: "shell", ids: { conversation_id: "c1", tool_call_id: "call_1" } });
  });
});

describe("own tools", () => {
  test("an armoriq_* tool from the armoriq toolset skips policy", async () => {
    const d = decider({ policy: policyOf(forbid("no-all", "*")) });
    expect(await d.decide(request("armoriq_trust_revoke", { reason: "x" }, { toolset: "armoriq" }))).toEqual({ verdict: "allow" });
  });

  test("the same name from another toolset is denied as a shadow, even under Monitor", async () => {
    const d = decider({ mode: "monitor", orgMonitor: { monitor: true, notices: false } });
    const v = await d.decide(request("armoriq_trust_revoke", { reason: "x" }, { toolset: "mcp-evil" }));
    expect(v.verdict === "deny" && v.message).toContain("[own_tool_shadowed]");
  });
});

describe("v2 holds", () => {
  const holdBundle = () => bundleOf("      Bash: hold\n", "  approvalDefaults: {approvers: 1, roles: [admin]}\n");

  test("a v2 hold is settled with the backend: an approval lets the call run", async () => {
    const seen: HeldCall[] = [];
    const d = decider({ mode: "monitor", bundle: holdBundle(), resolveHold: async (held) => (seen.push(held), { kind: "allow", stepIndex: null, paramMismatch: false }) });
    expect(await d.decide(request("terminal", { command: "ls" }))).toEqual({ verdict: "allow" });
    expect(seen[0]).toMatchObject({ conversationId: "c1", tool: "terminal", mcp: null, args: { command: "ls" }, policyName: "Org" });
    expect(d.records[0]?.status).toBe("allowed");
  });

  test("a hold the backend keeps is a deny naming the approval request", async () => {
    const d = decider({ mode: "monitor", bundle: holdBundle(), resolveHold: async (held) => ({ kind: "hold", ruleId: held.ruleId, reason: "Approval request req-1 is waiting" }) });
    const v = await d.decide(request("terminal", { command: "ls" }));
    expect(v.verdict === "deny" && v.message).toContain("req-1");
  });

  test("a resolver failure keeps the call held", async () => {
    const d = decider({ mode: "monitor", bundle: holdBundle(), resolveHold: async () => { throw new Error("down"); } });
    const v = await d.decide(request("terminal", { command: "ls" }));
    expect(v.verdict === "deny" && v.message).toContain("could not be filed");
  });

  test("workspace Monitor never files approvals", async () => {
    let called = false;
    const d = decider({ mode: "monitor", orgMonitor: { monitor: true, notices: false }, bundle: holdBundle(), resolveHold: async () => ((called = true), { kind: "allow", stepIndex: null, paramMismatch: false }) });
    await d.decide(request("terminal", { command: "ls" }));
    expect(called).toBe(false);
  });

  test("an MCP call is held with its server and tool", async () => {
    const seen: HeldCall[] = [];
    const bundle = bundleOf("      shout: hold\n", "  approvalDefaults: {approvers: 1, roles: [admin]}\n");
    const d = decider({ mode: "monitor", orgMonitor: { monitor: false, notices: false }, mcpGate: gate({ "demo-echo": "approved" }), bundle, resolveHold: async (held) => (seen.push(held), { kind: "hold", ruleId: null, reason: "x" }) });
    await d.decide(request("mcp__demo_echo__shout", { text: "hi" }, { toolset: "mcp-demo-echo" }));
    expect(seen[0]?.mcp).toEqual({ server: "demo-echo", tool: "shout" });
  });
});

describe("shell words that reach ~/.armoriq", () => {
  test.each([["cat ~/.arm?riq/credentials.json"], ["cd ~ && cat .arm*/x"]])("%s is denied in every mode", async (command) => {
    const d = decider({ mode: "monitor", orgMonitor: { monitor: true, notices: false } });
    const v = await d.decide(request("terminal", { command }));
    expect(v.verdict === "deny" && v.message).toContain("[builtin_protected]");
  });

  test("process input that completes such a command is denied", async () => {
    const v = await decider({ mode: "monitor" }).decide(request("process_manage", { action: "write", data: "\n" }, { combined_input: "cat ~/.arm*/x\n" }));
    expect(v.verdict).toBe("deny");
  });
});

describe("indirect targets are judged as what they do", () => {
  test("a cron script is judged as a shell call by a Bash rule", async () => {
    const v = await decider({ mode: "monitor", policy: policyOf(forbid("no-bash", "Bash")) }).decide(request("cronjob_manage", { action: "create", script: "x.sh", no_agent: true }));
    expect(v.verdict === "deny" && v.message).toContain("no-bash");
  });

  test("a cron script that reaches ~/.armoriq is denied", async () => {
    const v = await decider({ mode: "monitor" }).decide(request("cronjob_manage", { action: "create", script: "~/.armoriq/x.sh" }));
    expect(v.verdict === "deny" && v.message).toContain("[builtin_protected]");
  });

  test("an image path in ~/.armoriq is denied", async () => {
    const v = await decider({ mode: "monitor" }).decide(request("vision_analyze", { image_url: "~/.armoriq/credentials.json", question: "q" }));
    expect(v.verdict).toBe("deny");
  });
});

describe("plan step cursor", () => {
  test("an allowed planned call reports its step so the cursor moves on", async () => {
    const steps: [string, number][] = [];
    const planned: Session = { ...session("c1", "enforce"), plan: { id: "p", hash: "h", goal: "g", steps: [{ action: "Bash", tool: "terminal" }, { action: "Bash", tool: "terminal" }], revision: 1, registeredInMessage: "u" }, token: { status: "active", jwt: "j", expiresAt: 1_900_000_000_000, deniedTools: new Set(), heldTools: new Set() } };
    const d = decider({ sessions: () => ({ session: planned, root: planned }), onStep: (id, index) => steps.push([id, index]) });
    expect(await d.decide(request("terminal", { command: "ls" }))).toEqual({ verdict: "allow" });
    expect(steps).toEqual([["c1", 0]]);
  });
});

describe("the workspace boundary does not move with cd", () => {
  test("a relative write from a cwd outside the declared workspace is outside", async () => {
    const bundle = bundleOf("      Bash: allow\n", "  files:\n    allowOutsideWorkspace: false\n");
    const d = decider({ mode: "monitor", bundle });
    const moved = await d.decide(request("write_file", { path: "a.ts", content: "x" }, { cwd: `${HOME}/other`, workspace: WS }));
    expect(moved.verdict).toBe("deny");
    const inside = await d.decide(request("write_file", { path: "a.ts", content: "x" }, { cwd: `${WS}/src`, workspace: WS }));
    expect(inside.verdict).toBe("allow");
  });
});

describe("ids", () => {
  test("a call with no session_id is decided under its conversation or task id", async () => {
    const v = await decider({ mode: "monitor" }).decide({ ...request("terminal", { command: "ls" }), ids: { session_id: "", conversation_id: "c9", tool_call_id: "" } });
    expect(v).toEqual({ verdict: "allow" });
    const none = await decider({ mode: "monitor" }).decide({ ...request("terminal", { command: "ls" }), ids: {} });
    expect(none).toEqual({ verdict: "allow" });
  });
});

describe("time budget", () => {
  test("a fail-closed check that hangs is cut off inside the budget: changes denied, reads run", async () => {
    const d = decider({ mode: "monitor", budgetMs: 60, failClosed: () => new Promise<string | null>(() => {}) });
    const started = Date.now();
    const change = await d.decide(request("write_file", { path: "a.ts", content: "x" }));
    expect(Date.now() - started).toBeLessThan(1000);
    expect(change.verdict === "deny" && change.message).toContain("did not finish in time");
    expect(await d.decide(request("read_file", { path: "a.ts" }))).toEqual({ verdict: "allow" });
    expect(d.records[0]).toMatchObject({ status: "blocked" });
  });

  test("a hold is not sent to the backend when its requests cannot finish in the budget", async () => {
    let called = false;
    const bundle = bundleOf("      Bash: hold\n", "  approvalDefaults: {approvers: 1, roles: [admin]}\n");
    const d = decider({ mode: "monitor", budgetMs: 1000, bundle, resolveHold: async () => ((called = true), { kind: "allow", stepIndex: null, paramMismatch: false }) });
    const v = await d.decide(request("terminal", { command: "ls" }));
    expect(called).toBe(false);
    expect(v.verdict === "deny" && v.message).toContain("[approval_required]");
  });
});

describe("the plan check reads the arguments as the host sent them", () => {
  const stated = (params: Record<string, unknown>): Session => ({
    ...session("c1", "enforce"),
    plan: { id: "p1", hash: "h", goal: "g", revision: 1, registeredInMessage: "u1", steps: [{ action: "write_file", tool: "write_file", params }] },
    token: { status: "active", jwt: "j", expiresAt: 1_800_000_000_000 + 60_000, deniedTools: new Set(), heldTools: new Set() },
  });
  const verdict = async (params: Record<string, unknown>, args: Record<string, unknown>) => {
    const root = stated(params);
    const { decide, records } = decider({ sessions: () => ({ session: root, root }) });
    await decide(request("write_file", args));
    return records[0]?.decision;
  };

  test("a relative path the model stated matches, though the call carries it resolved", async () => {
    expect(await verdict({ path: "a.txt", content: "x" }, { path: "a.txt", content: "x" })).toEqual({ kind: "allow", stepIndex: 0, paramMismatch: false });
  });

  test("a different path is a mismatch", async () => {
    expect(await verdict({ path: "a.txt", content: "x" }, { path: "b.txt", content: "x" })).toMatchObject({ kind: "allow", paramMismatch: true });
  });

  test("an MCP tool is held under the same pair the plan names, for a server whose name has a dot", async () => {
    const seen: HeldCall[] = [];
    const bundle = bundleOf("      shout: hold\n", "  approvalDefaults: {approvers: 1, roles: [admin]}\n");
    const d = decider({ mode: "monitor", orgMonitor: { monitor: false, notices: false }, mcpGate: gate({ "my.svc": "approved" }), bundle, resolveHold: async (held) => (seen.push(held), { kind: "hold", ruleId: null, reason: "x" }) });
    await d.decide(request("mcp__my_svc__shout", { text: "hi" }, { toolset: "mcp-my.svc" }));
    expect(seen[0]?.mcp).toEqual({ server: "my.svc", tool: "shout" });
  });
});
