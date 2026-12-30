import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parsePolicyLease, type SpooledSpan, type SpooledSpanBatch } from "@armoriq/sdk";
import { createTraceSpool, SPOOL_MAX_BYTES, SPOOL_MAX_AGE_MS } from "../../src/evidence/trace-spool.ts";
import { createTracePump, spanArgs } from "../../src/evidence/trace-pump.ts";
import { toTraceEvents } from "../../src/hermes/trace-events.ts";
import { HERMES_VOCABULARY } from "../../src/hermes/tools.ts";
import { createHash } from "node:crypto";
import { edgeFor, login, quietLog, stubBackend, tempDir, until, uploads } from "./support.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

const conversationOf = (session: string) => `c:${session}`;
const event = (name: string, data: Record<string, unknown> = {}) => ({ event: name, data: { session_id: "s1", turn_id: "t1", ...data } });

describe("toTraceEvents", () => {
  test("a turn opens and closes on the LLM hooks", () => {
    expect(toTraceEvents(event("pre_llm_call"), conversationOf, () => 10)).toEqual([{ kind: "turn_start", sessionId: "c:s1", at: 10 }]);
    expect(toTraceEvents(event("post_llm_call"), conversationOf, () => 20)).toEqual([{ kind: "turn_end", sessionId: "c:s1", at: 20 }]);
  });

  test("a tool call becomes one tool span with its duration", () => {
    const [trace] = toTraceEvents(
      event("post_tool_call", { tool_call_id: "call-1", tool_name: "terminal", args: { command: "ls" }, status: "ok", result: "files", duration_ms: 30 }),
      conversationOf,
      () => 100,
    );
    expect(trace).toEqual({
      kind: "tool",
      call: { sessionId: "c:s1", callId: "call-1", tool: "terminal", args: { command: "ls" }, mcpServer: null },
      ok: true,
      outputBytes: 5,
      durationMs: 30,
      at: 100,
    });
  });

  test("tool output text never reaches a trace event, only its size", () => {
    const traces = toTraceEvents(event("post_tool_call", { tool_name: "read_file", status: "ok", result: "SECRET-OUTPUT" }), conversationOf);
    expect(JSON.stringify(traces)).not.toContain("SECRET");
    expect(traces[0]).toMatchObject({ outputBytes: 13 });
  });

  test("a replayed event keeps the time it happened, not the time it arrived", () => {
    const happened = { ...event("pre_llm_call"), at: 1_790_000_000.25 };
    expect(toTraceEvents(happened, conversationOf, () => 99)).toEqual([{ kind: "turn_start", sessionId: "c:s1", at: 1_790_000_000_250 }]);
    const tool = { ...event("post_tool_call", { tool_name: "terminal", status: "ok" }), at: 1_790_000_001 };
    expect(toTraceEvents(tool, conversationOf, () => 99)[0]).toMatchObject({ at: 1_790_000_001_000 });
    expect(toTraceEvents({ ...event("pre_llm_call"), at: 1e300 }, conversationOf, () => 99)[0]).toMatchObject({ at: 99 });
  });

  test("a blocked call has no tool span; the decide handler owns its policy span", () => {
    expect(toTraceEvents(event("post_tool_call", { tool_name: "terminal", status: "blocked" }), conversationOf)).toEqual([]);
  });

  test("a generation carries tokens and the Hermes request key", () => {
    const [trace] = toTraceEvents(
      event("post_api_request", {
        api_request_id: "req-1",
        model: "claude-sonnet-5",
        ended_at: 1700000000,
        usage: { input_tokens: 10, output_tokens: 2, cache_read_tokens: 1, cache_write_tokens: 0, reasoning_tokens: 0 },
      }),
      conversationOf,
    );
    expect(trace).toMatchObject({
      kind: "model",
      sessionId: "c:s1",
      calls: [{ key: "req-1", model: "claude-sonnet-5", inputTokens: 10, outputTokens: 2, cacheReadTokens: 1, at: 1700000000000, costUsd: expect.any(Number) }],
    });
  });

  test("api_request_error becomes an error generation", () => {
    const [trace] = toTraceEvents(
      event("api_request_error", { api_request_id: "req-1", model: "claude-sonnet-5", reason: "rate_limit", status_code: 429, ended_at: 1700000000 }),
      conversationOf,
    );
    expect(trace).toEqual({ kind: "model_error", sessionId: "c:s1", model: "claude-sonnet-5", reason: "rate_limit", at: 1700000000000 });
  });

  test("an api_request_error time outside 2000 to 2100 falls back to now", () => {
    for (const ended_at of [0, 1_790_000_000_000]) {
      const [trace] = toTraceEvents(event("api_request_error", { model: "m", ended_at }), conversationOf, () => 42);
      expect(trace).toMatchObject({ kind: "model_error", at: 42 });
    }
  });

  test("subagent start and stop link the child to the parent", () => {
    const [start] = toTraceEvents(
      event("subagent_start", { parent_session_id: "parent", child_session_id: "child", child_subagent_id: "sa-1" }),
      conversationOf,
      () => 1,
    );
    expect(start).toEqual({ kind: "subagent", parentSessionId: "c:parent", childSessionId: "c:child", status: "started", durationMs: null, at: 1 });
    const [stop] = toTraceEvents(
      event("subagent_stop", { parent_session_id: "parent", child_session_id: "child", child_status: "completed", duration_ms: 130 }),
      conversationOf,
      () => 2,
    );
    expect(stop).toEqual({ kind: "subagent", parentSessionId: "c:parent", childSessionId: "c:child", status: "completed", durationMs: 130, at: 2 });
  });

  test("message text is never carried in a trace event", () => {
    const traces = [
      ...toTraceEvents(event("pre_llm_call", { user_message: "SECRET", conversation_history: ["SECRET"] }), conversationOf),
      ...toTraceEvents(event("post_llm_call", { assistant_response: "SECRET" }), conversationOf),
      ...toTraceEvents(event("post_tool_call", { tool_name: "terminal", status: "ok", user_message: "SECRET" }), conversationOf),
    ];
    expect(JSON.stringify(traces)).not.toContain("SECRET");
  });
});

function spooled(dataDir: string): SpooledSpan[] {
  const dir = path.join(dataDir, "traces", "spool");
  let names: string[] = [];
  try {
    names = readdirSync(dir).filter((n) => n.endsWith(".json") && !n.startsWith("."));
  } catch {}
  return names.flatMap((n) => (JSON.parse(readFileSync(path.join(dir, n), "utf8")) as SpooledSpanBatch).spans);
}

const lease = () => parsePolicyLease({ captureMode: "metadata", revision: 1, expiresAt: new Date(Date.now() + 3_600_000).toISOString() });

describe("span arguments", () => {
  test("text-heavy arguments leave only their size; short metadata stays", () => {
    const out = spanArgs({
      path: "/tmp/a.txt",
      content: "the whole file body",
      tasks: [{ goal: "write the report for the customer" }],
      command: "x".repeat(300),
      nested: { message: "hello there", limit: 5 },
      instructions: "do it",
      newString: "x",
      file_text: "body",
      choices: ["yes", "no"],
    });
    expect(out).toEqual({
      path: "/tmp/a.txt",
      content: "[19 chars]",
      tasks: [{ goal: "[33 chars]" }],
      command: "[300 chars]",
      nested: { message: "[11 chars]", limit: 5 },
      instructions: "[5 chars]",
      newString: "[1 chars]",
      file_text: "[4 chars]",
      choices: ["[3 chars]", "[2 chars]"],
    });
  });
});

describe("trace spool holds", () => {
  test("nothing is exported when consent is withdrawn after the batches are read", async () => {
    const tmp = tempDir();
    cleanups.push(tmp.cleanup);
    const spool = createTraceSpool(tmp.dir, quietLog);
    const binding = "f".repeat(64);
    await spool.sink.write({ version: 1, binding, spans: [], seal: "" });
    let exports = 0;
    const exporter = { spoolBinding: binding, exportSpooled: async () => (exports++, [{ status: "acknowledged" as const }]) };
    await spool.ship(exporter as never, { allowed: () => false });
    expect(exports).toBe(0);
    expect(await spool.pending(binding)).toBe(1);
  });

  test.each([401, 402, 403, 409])("a backend %i keeps the batch for a later try", async (httpStatus) => {
    const tmp = tempDir();
    cleanups.push(tmp.cleanup);
    const spool = createTraceSpool(tmp.dir, quietLog);
    const binding = "c".repeat(64);
    await spool.sink.write({ version: 1, binding, spans: [], seal: "" });
    const exporter = { spoolBinding: binding, exportSpooled: async () => [{ status: "rejected" as const, reason: "backend_rejected" as const, httpStatus }] };
    const round = await spool.ship(exporter as never);
    expect(round.failed).toBe(1);
    expect(await spool.pending(binding)).toBe(1);
  });

  test("a backend 400 still drops the batch", async () => {
    const tmp = tempDir();
    cleanups.push(tmp.cleanup);
    const spool = createTraceSpool(tmp.dir, quietLog);
    const binding = "d".repeat(64);
    await spool.sink.write({ version: 1, binding, spans: [], seal: "" });
    const exporter = { spoolBinding: binding, exportSpooled: async () => [{ status: "rejected" as const, reason: "backend_rejected" as const, httpStatus: 400 }] };
    await spool.ship(exporter as never);
    expect(await spool.pending(binding)).toBe(0);
  });

  test("a temp file left by a crash is removed once it is an hour old", async () => {
    const tmp = tempDir();
    cleanups.push(tmp.cleanup);
    const spool = createTraceSpool(tmp.dir, quietLog);
    const dir = path.join(tmp.dir, "traces", "spool");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const leftover = path.join(dir, `.${"e".repeat(64)}-1-x.json.tmp`);
    writeFileSync(leftover, "{}");
    const stamp = new Date(Date.now() - 2 * 3600_000);
    utimesSync(leftover, stamp, stamp);
    await spool.sink.write({ version: 1, binding: "e".repeat(64), spans: [], seal: "" });
    expect(existsSync(leftover)).toBe(false);
  });
});

describe("trace spool caps", () => {
  test("the size cap drops the oldest batches", async () => {
    const tmp = tempDir();
    cleanups.push(tmp.cleanup);
    const spool = createTraceSpool(tmp.dir, quietLog);
    const binding = "a".repeat(64);
    const chunk = "x".repeat(3 * 1024 * 1024);
    for (let i = 0; i < 3; i++) await spool.sink.write({ version: 1, binding, spans: [{ chunk } as unknown as SpooledSpan], seal: "" });
    const dir = path.join(tmp.dir, "traces", "spool");
    const total = readdirSync(dir).reduce((n, name) => n + readFileSync(path.join(dir, name)).length, 0);
    expect(total).toBeLessThanOrEqual(SPOOL_MAX_BYTES);
    expect(await spool.pending(binding)).toBeLessThan(3);
  });

  test("a batch older than seven days is dropped", async () => {
    const tmp = tempDir();
    cleanups.push(tmp.cleanup);
    const spool = createTraceSpool(tmp.dir, quietLog);
    const binding = "b".repeat(64);
    const dir = path.join(tmp.dir, "traces", "spool");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const old = path.join(dir, `${binding}-${Date.now() - SPOOL_MAX_AGE_MS - 60_000}-${randomUUID()}.json`);
    const text = JSON.stringify({ version: 1, binding, spans: [], seal: "" });
    writeFileSync(old, text);
    const stamp = new Date(Date.now() - SPOOL_MAX_AGE_MS - 60_000);
    utimesSync(old, stamp, stamp);
    await spool.sink.write({ version: 1, binding, spans: [], seal: "" });
    expect(existsSync(old)).toBe(false);
  });
});

describe("trace pump", () => {
  test("one turn spools one root with policy, tool and model spans", async () => {
    const tmp = tempDir();
    // Refuses every export, so spans stay in the spool where the test reads them.
    const backend = stubBackend({ "POST /v1/traces": () => ({ status: 503, body: {} }) });
    cleanups.push(tmp.cleanup, backend.stop);
    const pump = createTracePump(
      { dataDir: tmp.dir, uploads: uploads(() => login(backend.url)), log: quietLog },
      { intervalMs: 60_000, telemetry: () => true, runtimeOptions: { leaseFetcher: async () => lease() } },
    );
    pump.start();
    const t0 = Date.now();
    pump.record({ kind: "turn_start", sessionId: "conv-1", at: t0 });
    pump.record({
      kind: "decision",
      call: { sessionId: "conv-1", callId: "call-1", tool: "terminal", args: { command: "curl x" }, mcpServer: null },
      decision: { kind: "deny", code: "intent_drift", reason: "not in plan", ruleId: null },
      at: t0 + 5,
    });
    pump.record({
      kind: "tool",
      call: { sessionId: "conv-1", callId: "call-2", tool: "read_file", args: { path: "/tmp/a" }, mcpServer: null },
      ok: true,
      outputBytes: 2,
      durationMs: 420,
      at: t0 + 430,
    });
    pump.record({
      kind: "model",
      sessionId: "conv-1",
      calls: [{ key: "req-1", model: "claude-sonnet-5", inputTokens: 1200, outputTokens: 80, cacheReadTokens: 400, cacheWriteTokens: 0, at: t0 + 600, costUsd: 0.0123 }],
    });
    pump.record({ kind: "turn_end", sessionId: "conv-1", at: t0 + 700 });
    pump.kick();
    await until(() => spooled(tmp.dir).some((s) => s.name === "armoriq.agent.run"), 8_000);
    await pump.stop();

    const spans = spooled(tmp.dir);
    const root = spans.find((s) => s.name === "armoriq.agent.run");
    expect(root?.attributes["armoriq.agent_id"]).toBe("hermes");
    expect(new Set(spans.map((s) => s.traceId)).size).toBe(1);
    const policy = spans.filter((s) => s.attributes["armoriq.policy.decision"] !== undefined);
    expect(policy.map((s) => s.attributes["armoriq.policy.decision"])).toEqual(["deny"]);
    const tool = spans.find((s) => s.name === "armoriq.tool");
    expect(tool?.attributes["armoriq.duration_ms"]).toBe(420);
    const chat = spans.find((s) => s.name === "gen_ai.chat");
    expect(chat?.attributes["gen_ai.usage.input_tokens"]).toBe(1200);
    expect(chat?.attributes["gen_ai.usage.cost_usd"]).toBe(0.0123);
    expect(chat?.attributes["armoriq.cost.provenance"]).toBe("estimated");
    expect(JSON.stringify(spans)).not.toContain("curl x");
  });

  test("a subagent gets a delegation link on the parent turn", async () => {
    const tmp = tempDir();
    const backend = stubBackend({ "POST /v1/traces": () => ({ status: 503, body: {} }) });
    cleanups.push(tmp.cleanup, backend.stop);
    const pump = createTracePump(
      { dataDir: tmp.dir, uploads: uploads(() => login(backend.url)), log: quietLog },
      { intervalMs: 60_000, telemetry: () => true, runtimeOptions: { leaseFetcher: async () => lease() } },
    );
    pump.start();
    const t0 = Date.now();
    pump.record({ kind: "turn_start", sessionId: "parent", at: t0 });
    pump.record({ kind: "subagent", parentSessionId: "parent", childSessionId: "child-1", status: "started", durationMs: null, at: t0 + 1 });
    pump.record({ kind: "subagent", parentSessionId: "parent", childSessionId: "child-1", status: "completed", durationMs: 130, at: t0 + 131 });
    pump.record({ kind: "turn_end", sessionId: "parent", at: t0 + 140 });
    pump.kick();
    await until(() => spooled(tmp.dir).some((s) => s.attributes["armoriq.delegation.id"] === "child-1"), 8_000);
    await pump.stop();
    const spans = spooled(tmp.dir);
    const delegation = spans.filter((s) => s.attributes["armoriq.delegation.id"] === "child-1");
    expect(delegation.length).toBeGreaterThan(0);
    const root = spans.find((s) => s.name === "armoriq.agent.run");
    for (const s of delegation) expect(s.traceId).toBe(root?.traceId ?? "");
  });

  test("telemetry off writes no file under traces/", async () => {
    const tmp = tempDir();
    cleanups.push(tmp.cleanup);
    const pump = createTracePump(
      { dataDir: tmp.dir, uploads: uploads(() => login("http://127.0.0.1:9")), log: quietLog },
      { intervalMs: 60_000, telemetry: () => false },
    );
    pump.start();
    pump.record({ kind: "turn_start", sessionId: "conv-1", at: Date.now() });
    pump.record({ kind: "turn_end", sessionId: "conv-1", at: Date.now() });
    pump.kick();
    await Bun.sleep(100);
    await pump.stop();
    expect(existsSync(path.join(tmp.dir, "traces"))).toBe(false);
  });

  test("a sanitizer that throws leaves empty arguments", async () => {
    const tmp = tempDir();
    const backend = stubBackend({ "POST /v1/traces": () => ({ status: 503, body: {} }) });
    cleanups.push(tmp.cleanup, backend.stop);
    const pump = createTracePump(
      { dataDir: tmp.dir, uploads: uploads(() => login(backend.url)), log: quietLog },
      {
        intervalMs: 60_000,
        telemetry: () => true,
        runtimeOptions: { leaseFetcher: async () => lease() },
        sanitize: () => {
          throw new Error("boom");
        },
      },
    );
    pump.start();
    const t0 = Date.now();
    pump.record({ kind: "turn_start", sessionId: "conv-1", at: t0 });
    pump.record({
      kind: "decision",
      call: { sessionId: "conv-1", callId: "c1", tool: "terminal", args: { command: "SECRET-ARG" }, mcpServer: null },
      decision: { kind: "allow", stepIndex: 0, paramMismatch: false },
      at: t0 + 1,
    });
    pump.record({ kind: "turn_end", sessionId: "conv-1", at: t0 + 2 });
    pump.kick();
    await until(() => spooled(tmp.dir).some((s) => s.name === "armoriq.agent.run"), 8_000);
    await pump.stop();
    expect(JSON.stringify(spooled(tmp.dir))).not.toContain("SECRET-ARG");
  }, 20_000);
});

describe("mcp server names", () => {
  test("a Hermes MCP tool maps to its server", () => {
    expect(HERMES_VOCABULARY.mcpServerCandidates("mcp__github__list_issues")).toContain("github");
  });
});

describe("consent and runtime hygiene", () => {
  test("a turn closing after consent is withdrawn writes nothing", async () => {
    const tmp = tempDir();
    cleanups.push(tmp.cleanup);
    let telemetry = true;
    let writes = 0;
    let opens = 0;
    let closes = 0;
    let ships = 0;
    const spool = {
      sink: { write: async () => void writes++ },
      ship: async () => (ships++, { shipped: 0, settled: 0, failed: 0, more: false, reasons: [] }),
      pending: async () => 0,
    };
    let sink: { write(batch: unknown): Promise<void> } | null = null;
    const sdk = {
      VERSION: "0.8.24",
      ArmorIQTelemetryRuntime: class {
        constructor(options: { spanSink: { write(batch: unknown): Promise<void> } }) {
          sink = options.spanSink;
        }
        close() {
          return Promise.resolve();
        }
      },
      OtelSession: class {
        constructor() {
          opens += 1;
        }
        refreshPolicy() {
          return Promise.resolve();
        }
        beginRoot() {
          return Promise.resolve({});
        }
        close() {
          closes += 1;
          return sink ? sink.write({ version: 1, binding: "b".repeat(64), spans: [], seal: "" }) : Promise.resolve();
        }
      },
    };
    const pump = createTracePump(
      { dataDir: tmp.dir, uploads: uploads(() => login("http://127.0.0.1:9")), log: quietLog },
      { intervalMs: 60_000, telemetry: () => telemetry, spool: spool as never, loadSdk: async () => sdk as never },
    );
    pump.start();
    pump.record({ kind: "turn_start", sessionId: "conv-1", at: Date.now() });
    pump.kick();
    await until(() => opens > 0, 3_000);
    await Bun.sleep(50);
    const shipsBefore = ships;
    telemetry = false;
    await pump.stop();
    expect(closes).toBe(opens);
    expect(writes).toBe(0);
    expect(ships).toBe(shipsBefore);
  });

  test("withdraw closes open turns without writing them, so a later re-consent exports nothing old", async () => {
    const tmp = tempDir();
    cleanups.push(tmp.cleanup);
    let telemetry = true;
    let writes = 0;
    let opens = 0;
    let sink: { write(batch: unknown): Promise<void> } | null = null;
    const spool = { sink: { write: async () => void writes++ }, ship: async () => ({ shipped: 0, settled: 0, failed: 0, more: false, reasons: [] }), pending: async () => 0 };
    const sdk = {
      VERSION: "0.8.24",
      ArmorIQTelemetryRuntime: class {
        constructor(options: { spanSink: { write(batch: unknown): Promise<void> } }) {
          sink = options.spanSink;
        }
        close() {
          return Promise.resolve();
        }
      },
      OtelSession: class {
        constructor() {
          opens += 1;
        }
        refreshPolicy() {
          return Promise.resolve();
        }
        beginRoot() {
          return Promise.resolve({});
        }
        close() {
          return sink ? sink.write({ version: 1, binding: "b".repeat(64), spans: [], seal: "" }) : Promise.resolve();
        }
      },
    };
    const pump = createTracePump(
      { dataDir: tmp.dir, uploads: uploads(() => login("http://127.0.0.1:9")), log: quietLog },
      { intervalMs: 60_000, telemetry: () => telemetry, spool: spool as never, loadSdk: async () => sdk as never },
    );
    pump.start();
    pump.record({ kind: "turn_start", sessionId: "conv-1", at: Date.now() });
    pump.kick();
    await until(() => opens > 0, 3_000);
    telemetry = false;
    await pump.withdraw();
    telemetry = true;
    pump.record({ kind: "turn_end", sessionId: "conv-1", at: Date.now() });
    pump.kick();
    await pump.stop();
    expect(writes).toBe(0);
  });

  test("a withdrawal that finishes after a quick re-consent still writes nothing from before", async () => {
    const tmp = tempDir();
    cleanups.push(tmp.cleanup);
    let telemetry = true;
    let writes = 0;
    let opens = 0;
    const sinks: Array<{ write(batch: unknown): Promise<void> }> = [];
    const spool = { sink: { write: async () => void writes++ }, ship: async () => ({ shipped: 0, settled: 0, failed: 0, more: false, reasons: [] }), pending: async () => 0 };
    const sdk = {
      VERSION: "0.8.24",
      ArmorIQTelemetryRuntime: class {
        private readonly sink: { write(batch: unknown): Promise<void> };
        constructor(options: { spanSink: { write(batch: unknown): Promise<void> } }) {
          this.sink = options.spanSink;
          sinks.push(options.spanSink);
        }
        close() {
          return this.sink.write({ version: 1, binding: "b".repeat(64), spans: [], seal: "" });
        }
      },
      OtelSession: class {
        constructor() {
          opens += 1;
        }
        refreshPolicy() {
          return Promise.resolve();
        }
        beginRoot() {
          return Promise.resolve({});
        }
        close() {
          return Promise.resolve();
        }
      },
    };
    const pump = createTracePump(
      { dataDir: tmp.dir, uploads: uploads(() => login("http://127.0.0.1:9")), log: quietLog },
      { intervalMs: 60_000, telemetry: () => telemetry, spool: spool as never, loadSdk: async () => sdk as never },
    );
    pump.start();
    pump.record({ kind: "turn_start", sessionId: "conv-1", at: Date.now() });
    pump.kick();
    await until(() => opens > 0, 3_000);
    telemetry = false;
    const late = pump.withdraw();
    telemetry = true;
    await late;
    for (const sink of sinks) await sink.write({ version: 1, binding: "b".repeat(64), spans: [], seal: "" });
    expect(writes).toBe(0);
    await pump.stop();
  });

  test.each(["consent", "login"] as const)("the upload is refused when the %s changes after the pass started", async (change) => {
    const tmp = tempDir();
    cleanups.push(tmp.cleanup);
    let telemetry = true;
    let current = login("http://127.0.0.1:9");
    const seen: boolean[] = [];
    const spool = {
      sink: { write: async () => undefined },
      ship: async (_rt: unknown, opts: { allowed?: () => boolean }) => {
        if (change === "consent") telemetry = false;
        else current = { ...current, apiKey: "ak_other_key" };
        seen.push(opts.allowed?.() ?? true);
        return { shipped: 0, settled: 0, failed: 0, more: false, reasons: [] };
      },
      pending: async () => 0,
    };
    const sdk = { VERSION: "0.8.24", ArmorIQTelemetryRuntime: class { close() { return Promise.resolve(); } }, OtelSession: class {} };
    const pump = createTracePump(
      { dataDir: tmp.dir, uploads: uploads(() => current), log: quietLog },
      { intervalMs: 60_000, telemetry: () => telemetry, spool: spool as never, loadSdk: async () => sdk as never },
    );
    pump.start();
    await until(() => seen.length > 0, 3_000);
    await pump.stop();
    expect(seen[0]).toBe(false);
  });

  test("a turn idle past the limit is closed instead of held until stop", async () => {
    const tmp = tempDir();
    cleanups.push(tmp.cleanup);
    let opens = 0;
    let closes = 0;
    const spool = { sink: { write: async () => undefined }, ship: async () => ({ shipped: 0, settled: 0, failed: 0, more: false, reasons: [] }), pending: async () => 0 };
    const sdk = {
      VERSION: "0.8.24",
      ArmorIQTelemetryRuntime: class {
        close() {
          return Promise.resolve();
        }
      },
      OtelSession: class {
        constructor() {
          opens += 1;
        }
        refreshPolicy() {
          return Promise.resolve();
        }
        beginRoot() {
          return Promise.resolve({});
        }
        close() {
          closes += 1;
          return Promise.resolve();
        }
      },
    };
    const pump = createTracePump(
      { dataDir: tmp.dir, uploads: uploads(() => login("http://127.0.0.1:9")), log: quietLog },
      { intervalMs: 60_000, idleMs: 1, telemetry: () => true, spool: spool as never, loadSdk: async () => sdk as never },
    );
    pump.start();
    pump.record({ kind: "turn_start", sessionId: "conv-1", at: Date.now() });
    pump.kick();
    await until(() => opens > 0, 3_000);
    await Bun.sleep(10);
    pump.kick();
    await until(() => closes > 0, 3_000);
    await pump.stop();
    expect(closes).toBe(1);
  });

  test("a turn that cannot start closes its session instead of leaking a runtime", async () => {
    const tmp = tempDir();
    cleanups.push(tmp.cleanup);
    let opens = 0;
    let closes = 0;
    const spool = {
      sink: { write: async () => undefined },
      ship: async () => ({ shipped: 0, settled: 0, failed: 0, more: false, reasons: [] }),
      pending: async () => 0,
    };
    const sdk = {
      VERSION: "0.8.24",
      ArmorIQTelemetryRuntime: class {
        close() {
          return Promise.resolve();
        }
      },
      OtelSession: class {
        constructor() {
          opens += 1;
        }
        refreshPolicy() {
          return Promise.reject(new Error("lease unavailable"));
        }
        beginRoot() {
          return Promise.resolve({});
        }
        close() {
          closes += 1;
          return Promise.resolve();
        }
      },
    };
    const pump = createTracePump(
      { dataDir: tmp.dir, uploads: uploads(() => login("http://127.0.0.1:9")), log: quietLog },
      { intervalMs: 60_000, telemetry: () => true, spool: spool as never, loadSdk: async () => sdk as never },
    );
    pump.start();
    pump.record({ kind: "turn_start", sessionId: "conv-1", at: Date.now() });
    pump.record({ kind: "tool", call: { sessionId: "conv-1", callId: "c1", tool: "terminal", args: {}, mcpServer: null }, ok: true, outputBytes: 0, durationMs: 1, at: Date.now() });
    pump.kick();
    await until(() => opens >= 2, 3_000);
    await pump.stop();
    expect(opens).toBe(closes);
  });
});

describe("trace pump endpoints", () => {
  const turn = (pump: ReturnType<typeof createTracePump>) => {
    const t0 = Date.now();
    pump.record({ kind: "turn_start", sessionId: "conv-1", at: t0 });
    pump.record({ kind: "tool", call: { sessionId: "conv-1", callId: "c1", tool: "read_file", args: { path: "/tmp/a" }, mcpServer: null }, ok: true, outputBytes: 2, durationMs: 5, at: t0 + 5 });
    pump.record({ kind: "turn_end", sessionId: "conv-1", at: t0 + 10 });
    pump.kick();
  };

  test("the lease and the spans go to the proxy, and nothing goes to the login origin", async () => {
    const tmp = tempDir();
    const origin = stubBackend({});
    const proxy = stubBackend({
      "GET /v1/telemetry/lease": () => ({ body: { captureMode: "metadata", revision: 1, expiresAt: new Date(Date.now() + 3_600_000).toISOString() } }),
      "POST /v1/traces": () => ({ body: {} }),
    });
    cleanups.push(tmp.cleanup, origin.stop, proxy.stop);
    const pump = createTracePump(
      { dataDir: tmp.dir, uploads: uploads(() => login(origin.url), edgeFor(() => proxy.url)), log: quietLog },
      { intervalMs: 60_000, telemetry: () => true },
    );
    pump.start();
    turn(pump);
    await until(() => proxy.hits("POST", "/v1/traces").length > 0, 8_000);
    await pump.stop();
    expect(proxy.hits("GET", "/v1/telemetry/lease").length).toBeGreaterThan(0);
    expect(proxy.hits("POST", "/v1/traces")[0]?.headers.get("x-api-key")).toBe("ak_test_key_for_stub_backend");
    expect(origin.requests).toHaveLength(0);
  });

  test("a login with no proxy ships nothing, sends nothing to the login origin and says so once", async () => {
    const tmp = tempDir();
    const origin = stubBackend({});
    cleanups.push(tmp.cleanup, origin.stop);
    quietLog.lines.length = 0;
    const pump = createTracePump(
      { dataDir: tmp.dir, uploads: uploads(() => login(origin.url), edgeFor(() => null)), log: quietLog },
      { intervalMs: 60_000, telemetry: () => true },
    );
    pump.start();
    for (let i = 0; i < 3; i++) {
      turn(pump);
      await Bun.sleep(50);
    }
    await pump.stop();
    expect(origin.requests).toHaveLength(0);
    expect(spooled(tmp.dir)).toHaveLength(0);
    expect(quietLog.lines.filter((l) => l.message.includes("no ArmorIQ proxy"))).toHaveLength(1);
  });

  test("the spool binding stays the hash of the login origin and key, as in SDK 0.8", async () => {
    const { ArmorIQTelemetryRuntime } = await import("@armoriq/sdk");
    const make = (proxyEndpoint?: string) =>
      new ArmorIQTelemetryRuntime({ backendEndpoint: "https://login.example/", apiKey: "ak_binding", sdkVersion: "test", ...(proxyEndpoint ? { proxyEndpoint } : {}) });
    const withProxy = make("https://proxy.example");
    const without = make();
    const expected = createHash("sha256").update("https://login.example\nak_binding").digest("hex");
    expect(withProxy.spoolBinding).toBe(expected);
    expect(without.spoolBinding).toBe(expected);
    await Promise.all([withProxy.close(), without.close()]);
  });
});

describe("trace spool safety", () => {
  test("a symlinked spool file is never read or shipped", async () => {
    const tmp = tempDir();
    cleanups.push(tmp.cleanup);
    const spool = createTraceSpool(tmp.dir, quietLog);
    const binding = "c".repeat(64);
    await spool.sink.write({ version: 1, binding, spans: [], seal: "real" });
    const dir = path.join(tmp.dir, "traces", "spool");
    const outside = path.join(tmp.dir, "outside.json");
    writeFileSync(outside, JSON.stringify({ version: 1, binding, spans: [], seal: "evil" }));
    const link = path.join(dir, `${binding}-${Date.now() + 1}-${randomUUID()}.json`);
    symlinkSync(outside, link);
    const shipped: unknown[] = [];
    const exporter = { spoolBinding: binding, exportSpooled: async (batches: readonly unknown[]) => (shipped.push(...batches), batches.map(() => ({ status: "acknowledged" as const }))) };
    await spool.ship(exporter);
    expect(shipped).toHaveLength(1);
    expect(JSON.stringify(shipped)).not.toContain("evil");
    expect(existsSync(link)).toBe(true);
    expect(existsSync(outside)).toBe(true);
  });
});
