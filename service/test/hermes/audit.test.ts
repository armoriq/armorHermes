import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { AuditRow, SessionID } from "../../src/core/types.ts";
import { createHermesAudit } from "../../src/hermes/audit.ts";
import type { DecisionRecord, HermesDecision } from "../../src/hermes/decide.ts";
import { createSessionStore } from "../../src/hermes/sessions.ts";
import { drainSpool } from "../../src/hermes/spool.ts";
import { memoryLog } from "../adapter/support/log.ts";

const NOW = 1_800_000_000_000;
const ids = (call = "call_1") => ({ session_id: "s1", conversation_id: "c1", task_id: "t1", turn_id: "u1", tool_call_id: call });

function setup(signedIn = true) {
  const rows: AuditRow[] = [];
  const sessions = createSessionStore();
  const audit = createHermesAudit({ enqueue: (r) => rows.push(r), sessions, identity: () => (signedIn ? { userId: "user-1", email: "dev@example.com" } : null), log: memoryLog(), now: () => NOW });
  return { rows, sessions, audit };
}

const record = (decision: HermesDecision, extra: Partial<DecisionRecord> = {}): DecisionRecord => ({
  at: NOW,
  ids: ids(),
  tool: "terminal",
  capability: "shell",
  args: { command: "rm -rf build" },
  decision,
  status: decision.kind === "allow" ? "allowed" : decision.kind === "deny" ? "blocked" : "held",
  attribution: { source: "local", v2: null, ruleId: null, shadow: [] },
  orgMonitor: false,
  ...extra,
});

const toolEvent = (status: string, extra: Record<string, unknown> = {}) => ({
  event: "post_tool_call",
  data: { ...ids(), tool_name: "terminal", args: { command: "ls" }, result: '{"output": "a"}', status, duration_ms: 12, ...extra },
});

describe("decision rows", () => {
  test("every block is written at once, with the Hermes ids", () => {
    const { rows, audit } = setup();
    audit.onDecision(record({ kind: "deny", code: "policy_forbid", reason: "no rm", ruleId: "r1" }));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ session_id: "c1", agent_id: "hermes", client_id: "armorhermes", tool: "terminal", status: "blocked", user_id: "user-1", capability: "shell", error_message: "policy_forbid: no rm" });
  });

  test("holds and unapproved MCP servers are held rows", () => {
    const { rows, audit } = setup();
    audit.onDecision(record({ kind: "hold", ruleId: "v2:p:r", reason: "needs approval" }));
    audit.onDecision(record({ kind: "ask", code: "mcp_server_unapproved", server: "echo", reason: "not approved" }, { ids: ids("call_2") }));
    expect(rows.map((r) => r.status)).toEqual(["held", "held"]);
  });

  test("an allowed call waits for its result", () => {
    const { rows, audit } = setup();
    audit.onDecision(record({ kind: "allow", stepIndex: null, paramMismatch: false }));
    expect(rows).toHaveLength(0);
  });
});

describe("signed out", () => {
  test("nothing is recorded, so no row can upload later under no user", () => {
    const { rows, audit } = setup(false);
    audit.onDecision(record({ kind: "deny", code: "policy_forbid", reason: "no", ruleId: null }));
    audit.onEvent(toolEvent("ok", { tool_call_id: "call_5" }));
    expect(rows).toHaveLength(0);
  });
});

describe("tool result rows", () => {
  test("a call that ran is a success row with its output and duration", () => {
    const { rows, audit } = setup();
    audit.onEvent(toolEvent("ok"));
    expect(rows[0]).toMatchObject({ status: "success", tool: "terminal", duration_ms: 12, output: { title: "terminal", output: '{"output": "a"}' } });
  });

  test("a call that failed is a failed row", () => {
    const { rows, audit } = setup();
    audit.onEvent(toolEvent("error", { error_message: "exit 1" }));
    expect(rows[0]).toMatchObject({ status: "failed", error_message: "exit 1" });
  });

  test("a call ArmorIQ blocked gets no second row", () => {
    const { rows, audit } = setup();
    audit.onDecision(record({ kind: "deny", code: "policy_forbid", reason: "no", ruleId: null }));
    audit.onEvent(toolEvent("error"));
    audit.onEvent(toolEvent("blocked"));
    expect(rows).toHaveLength(1);
  });

  test("a call Monitor let run carries what Block would have done", () => {
    const { rows, audit } = setup();
    audit.onDecision(record({ kind: "deny", code: "policy_forbid", reason: "no rm", ruleId: "r1" }, { status: "allowed", orgMonitor: true }));
    expect(rows).toHaveLength(0);
    audit.onEvent(toolEvent("ok"));
    expect(rows[0]).toMatchObject({ status: "success", would_be: "block", would_be_code: "policy_forbid", would_be_reason: "no rm" });
  });

  test("the plan step is named when the call matched one", () => {
    const { rows, sessions, audit } = setup();
    sessions.setPlan("c1" as SessionID, { id: "plan-1", hash: "h", goal: "g", steps: [{ action: "Bash", tool: "terminal" }], revision: 1, registeredInMessage: "u1" }, null);
    audit.onDecision(record({ kind: "allow", stepIndex: 0, paramMismatch: false }));
    audit.onEvent(toolEvent("ok"));
    expect(rows[0]).toMatchObject({ plan_id: "plan-1", step_index: 0, action: "Bash" });
  });

  test("events the service does not write rows for are ignored", () => {
    const { rows, audit } = setup();
    audit.onEvent({ event: "post_api_request", data: { model: "m" } });
    audit.onEvent({ event: "post_tool_call", data: "junk" });
    audit.onEvent("junk");
    expect(rows).toHaveLength(0);
  });
});

describe("spool drain", () => {
  function spoolDir() {
    const dir = mkdtempSync("/tmp/ah-spool-");
    const spool = path.join(dir, "spool", "events.jsonl");
    mkdirSync(path.dirname(spool), { mode: 0o700 });
    return spool;
  }

  test("each spooled event is handled once and the spool is removed", async () => {
    const spool = spoolDir();
    writeFileSync(spool, `${JSON.stringify(toolEvent("ok"))}\nnot json\n${JSON.stringify({ event: "post_tool_call", data: { ...ids("call_9"), tool_name: "read_file", status: "ok" } })}\n`, { mode: 0o600 });
    const seen: unknown[] = [];
    expect(await drainSpool(spool, (e) => seen.push(e), memoryLog(), 0)).toBe(2);
    expect(seen).toHaveLength(2);
    expect(readdirSync(path.dirname(spool))).toEqual([]);
    expect(await drainSpool(spool, (e) => seen.push(e), memoryLog(), 0)).toBe(0);
  });

  test("a spool that is a symlink or readable by others is not read", async () => {
    const spool = spoolDir();
    const other = `${spool}.real`;
    writeFileSync(other, `${JSON.stringify(toolEvent("ok"))}\n`, { mode: 0o600 });
    symlinkSync(other, spool);
    expect(await drainSpool(spool, () => {}, memoryLog(), 0)).toBe(0);
    const shared = spoolDir();
    writeFileSync(shared, `${JSON.stringify(toolEvent("ok"))}\n`);
    chmodSync(shared, 0o644);
    expect(await drainSpool(shared, () => {}, memoryLog(), 0)).toBe(0);
    expect(existsSync(shared)).toBe(true);
  });
});
