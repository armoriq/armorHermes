import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Login, StepUsage } from "../../src/core/types.ts";
import { enqueueBatches, queuedBatches, scopeDir, type UsageBatch, type UsageClient, type UsageResult } from "../../src/evidence/backend-usage.ts";
import { createUsagePump } from "../../src/evidence/usage-pump.ts";
import { edgeFor } from "./support.ts";

const quiet = { info() {}, warn() {}, error() {} };

function login(over: Partial<Login> = {}): Login {
  return {
    backend: "https://api.test",
    apiKey: "ak_test",
    userId: "user-1",
    orgId: "org-1",
    email: "dev@example.com",
    deviceId: "dev_0123456789abcdef",
    deviceName: "test-host",
    ...over,
  };
}

function setup(options: { telemetry?: () => boolean; fail?: () => UsageResult<unknown> | null; fenceFirst?: boolean; afterSend?: () => void; afterLatency?: () => void } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ah-pump-"));
  let current: Login | null = login();
  const reports: number[] = [];
  const batches: UsageBatch[] = [];
  const latency: unknown[] = [];
  let fenced = false;
  let initializations = 0;
  let sends = 0;
  const uploads = {
    client: { product: "armorhermes", version: "0.1.0" },
    edge: edgeFor(),
    login: () => current,
    report: (status: number) => void reports.push(status),
  };
  const client: UsageClient = {
    initialize: async () => ({ ok: true, value: { generation: `g${++initializations}` } }),
    send: async (batch) => {
      if (options.fenceFirst && !fenced) {
        fenced = true;
        return { ok: false, status: 409, retryable: false, reason: "initialize the usage stream" };
      }
      const failure = options.fail?.();
      if (failure) return failure;
      sends += 1;
      batches.push(batch);
      options.afterSend?.();
      return { ok: true, value: null };
    },
    recordLatency: async (payload) => {
      latency.push(payload);
      options.afterLatency?.();
      return { ok: true, value: null };
    },
  };
  const pump = createUsagePump(
    { dataDir: dir, uploads, log: quiet },
    { intervalMs: 60_000, persistDelayMs: 1, telemetry: options.telemetry ?? (() => true), client: async () => client },
  );
  return {
    dir,
    pump,
    batches,
    latency,
    reports,
    sends: () => sends,
    client,
    setLogin: (next: Login | null) => (current = next),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

const step = (key: string, at: number, inputTokens = 100, sessionId = "ses_1"): StepUsage => ({
  sessionId: sessionId as StepUsage["sessionId"],
  messageId: key,
  partId: "",
  at,
  repo: "",
  entry: { model: "claude-sonnet-5", inputTokens, outputTokens: 20, cacheReadTokens: 5, cacheWriteTokens: 0 },
  reasoningTokens: 7,
  costUsd: 0.001,
});

async function until(check: () => boolean | Promise<boolean>, timeoutMs = 3_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await Bun.sleep(10);
  }
}

describe("usage pump", () => {
  test("a turn's calls go out as an hour snapshot plus one call record each", async () => {
    const s = setup();
    const t = Date.UTC(2026, 9, 11, 14, 5);
    s.pump.record(step("req-1", t));
    s.pump.record(step("req-2", t + 1_000, 300));
    s.pump.start();
    await until(() => s.batches.length > 0);
    await s.pump.stop();
    const [batch] = s.batches;
    expect(batch?.snapshots).toEqual([
      expect.objectContaining({ sessionId: "ses_1", usageDate: "2026-10-11", usageHour: 14, entries: [expect.objectContaining({ model: "claude-sonnet-5", inputTokens: 400 })] }),
    ]);
    expect(batch?.calls[0]?.records.map((r) => r.key)).toEqual(["req-1", "req-2"]);
    expect(batch).toMatchObject({ deviceName: "test-host", sessions: [] });
    expect(s.batches.flatMap((b) => b.sessions)).toEqual([]);
    s.cleanup();
  });

  test("telemetry off drops a step and writes nothing under usage/", async () => {
    const s = setup({ telemetry: () => false });
    s.pump.record(step("req-1", Date.now()));
    s.pump.start();
    await Bun.sleep(50);
    await s.pump.stop();
    expect(s.batches).toEqual([]);
    expect(existsSync(join(s.dir, "usage"))).toBe(false);
    s.cleanup();
  });

  test("telemetry turned off mid-run keeps the queued batches and sends nothing", async () => {
    let telemetry = true;
    const s = setup({ telemetry: () => telemetry, fail: () => ({ ok: false, status: 401, retryable: true, reason: "auth" }) });
    s.pump.record(step("req-1", Date.UTC(2026, 9, 11, 10)));
    s.pump.start();
    await until(async () => (await queuedBatches(scopeDir(s.dir, login()))).length > 0);
    const before = s.sends();

    telemetry = false;
    s.pump.kick();
    await s.pump.stop();
    expect(s.sends()).toBe(before);
    expect((await queuedBatches(scopeDir(s.dir, login()))).length).toBe(1);
    expect(existsSync(scopeDir(s.dir, login()))).toBe(true);
    s.cleanup();
  });

  test("a login switch never sends the old account's steps under the new login", async () => {
    const s = setup({ telemetry: () => true, fail: () => ({ ok: false, status: 401, retryable: true, reason: "auth" }) });
    s.pump.record(step("req-1", Date.UTC(2026, 9, 11, 10)));
    s.pump.start();
    await until(async () => (await queuedBatches(scopeDir(s.dir, login()))).length > 0);
    const before = s.sends();

    s.setLogin(login({ userId: "user-2", apiKey: "ak_other" }));
    s.pump.kick();
    await s.pump.stop();
    expect(s.sends()).toBe(before);
    expect((await queuedBatches(scopeDir(s.dir, login()))).length).toBe(1);
    expect(existsSync(scopeDir(s.dir, login({ userId: "user-2", apiKey: "ak_other" })))).toBe(false);
    await s.pump.stop();
    s.cleanup();
  });

  test("a restart resends the queued batch with the same batchId", async () => {
    const failing = setup({ fail: () => ({ ok: false, status: 401, retryable: true, reason: "auth" }) });
    failing.pump.record(step("req-1", Date.UTC(2026, 9, 11, 11)));
    failing.pump.start();
    await until(async () => (await queuedBatches(scopeDir(failing.dir, login()))).length > 0);
    await failing.pump.stop();
    const [queued] = await queuedBatches(scopeDir(failing.dir, login()));

    const reports: number[] = [];
    const batches: UsageBatch[] = [];
    const client: UsageClient = {
      initialize: async () => ({ ok: true, value: { generation: "g1" } }),
      send: async (batch) => (batches.push(batch), { ok: true, value: null }),
      recordLatency: async () => ({ ok: true, value: null }),
    };
    const second = createUsagePump(
      { dataDir: failing.dir, uploads: { client: { product: "armorhermes", version: "0.1.0" }, edge: edgeFor(), login: () => login(), report: (s: number) => void reports.push(s) }, log: quiet },
      { intervalMs: 60_000, persistDelayMs: 1, telemetry: () => true, client: async () => client },
    );
    second.start();
    await until(() => batches.length > 0);
    await second.stop();
    expect(batches[0]?.batchId).toBe(queued!.batch.batchId);
    failing.cleanup();
  });

  test("a 409 fence re-initialises and captures again", async () => {
    const s = setup({ fenceFirst: true });
    s.pump.record(step("req-1", Date.UTC(2026, 9, 11, 16)));
    s.pump.start();
    await until(() => s.batches.length > 0);
    await s.pump.stop();
    expect(s.batches[0]?.generation).toBe("g2");
    expect(s.batches[0]?.snapshots.map((x) => x.sessionId)).toEqual(["ses_1"]);
    s.cleanup();
  });

  test("turn latency is recorded from the pre and post LLM calls", async () => {
    const s = setup();
    s.pump.turnStarted("ses_1", "turn-1", 1_000);
    s.pump.turnEnded("ses_1", "turn-1", 1_120);
    s.pump.start();
    await until(() => s.latency.length > 0);
    await s.pump.stop();
    expect(s.latency[0]).toMatchObject({ product: "armorhermes", sessionId: "ses_1", sampleCount: 1, totalMs: 120, maxMs: 120 });
    s.cleanup();
  });

  test("a later turn re-sends the whole day, so the backend keeps both turns", async () => {
    const s = setup();
    s.pump.turnStarted("ses_1", "turn-1", 1_000);
    s.pump.turnEnded("ses_1", "turn-1", 1_100);
    s.pump.start();
    await until(() => s.latency.length > 0);
    s.pump.turnStarted("ses_1", "turn-2", 2_000);
    s.pump.turnEnded("ses_1", "turn-2", 2_300);
    s.pump.kick();
    await until(() => s.latency.length > 1);
    await s.pump.stop();
    expect(s.latency[1]).toMatchObject({ sessionId: "ses_1", sampleCount: 2, totalMs: 400 });
    s.cleanup();
  });

  test("telemetry off records no latency", async () => {
    const s = setup({ telemetry: () => false });
    s.pump.turnStarted("ses_1", "turn-1", 1_000);
    s.pump.turnEnded("ses_1", "turn-1", 1_120);
    s.pump.start();
    await Bun.sleep(50);
    await s.pump.stop();
    expect(s.latency).toEqual([]);
    s.cleanup();
  });

  test("backfill steps are persisted and sent like live steps", async () => {
    const s = setup();
    await s.pump.backfill([step("history:ses_1:claude-sonnet-5", Date.UTC(2026, 8, 1, 9), 5_000)]);
    s.pump.start();
    await until(() => s.batches.length > 0);
    await s.pump.stop();
    expect(s.batches[0]?.snapshots[0]?.entries[0]?.inputTokens).toBe(5_000);
    s.cleanup();
  });
});


describe("consent and bounds", () => {
  test("a step queued before consent was withdrawn is never written", async () => {
    let telemetry = true;
    const s = setup({ telemetry: () => telemetry });
    s.pump.record(step("req-1", Date.UTC(2026, 9, 11, 10)));
    telemetry = false;
    await Bun.sleep(20);
    await s.pump.stop();
    expect(existsSync(join(s.dir, "usage"))).toBe(false);
    s.cleanup();
  });

  test("a pass stops sending when consent is withdrawn between batches", async () => {
    let telemetry = true;
    const s = setup({
      telemetry: () => telemetry,
      afterSend: () => {
        telemetry = false;
      },
    });
    const dir = scopeDir(s.dir, login());
    await enqueueBatches(dir, [
      { generation: "g1", batchId: crypto.randomUUID(), snapshots: [{ sessionId: "s", usageDate: "2026-10-11", usageHour: 1, revision: 1, armored: true, entries: [] }], calls: [], sessions: [] },
      { generation: "g1", batchId: crypto.randomUUID(), snapshots: [{ sessionId: "s", usageDate: "2026-10-11", usageHour: 2, revision: 1, armored: true, entries: [] }], calls: [], sessions: [] },
    ] satisfies UsageBatch[]);
    s.pump.start();
    await until(() => s.sends() > 0);
    await s.pump.stop();
    expect(s.sends()).toBe(1);
    expect((await queuedBatches(dir)).length).toBe(1);
    s.cleanup();
  });

  test("a pass stops sending when the login changes between batches", async () => {
    const s = setup({ afterSend: () => s.setLogin(login({ userId: "user-2", apiKey: "ak_other" })) });
    const dir = scopeDir(s.dir, login());
    await enqueueBatches(dir, [
      { generation: "g1", batchId: crypto.randomUUID(), snapshots: [{ sessionId: "s", usageDate: "2026-10-11", usageHour: 1, revision: 1, armored: true, entries: [] }], calls: [], sessions: [] },
      { generation: "g1", batchId: crypto.randomUUID(), snapshots: [{ sessionId: "s", usageDate: "2026-10-11", usageHour: 2, revision: 1, armored: true, entries: [] }], calls: [], sessions: [] },
    ] satisfies UsageBatch[]);
    s.pump.start();
    await until(() => s.sends() > 0);
    await s.pump.stop();
    expect(s.sends()).toBe(1);
    expect((await queuedBatches(dir)).length).toBe(1);
    s.cleanup();
  });

  test("latency stops when consent is withdrawn between two sessions' uploads", async () => {
    let telemetry = true;
    const s = setup({ telemetry: () => telemetry, afterLatency: () => void (telemetry = false) });
    s.pump.turnStarted("ses_1", "t1", 1_000);
    s.pump.turnEnded("ses_1", "t1", 1_100);
    s.pump.turnStarted("ses_2", "t1", 1_000);
    s.pump.turnEnded("ses_2", "t1", 1_200);
    s.pump.start();
    await until(() => s.latency.length > 0);
    await s.pump.stop();
    expect(s.latency).toHaveLength(1);
    s.cleanup();
  });

  test("withdraw drops pending steps and waits for a save already running", async () => {
    let telemetry = true;
    const s = setup({ telemetry: () => telemetry });
    s.pump.record(step("req-1", Date.UTC(2026, 9, 11, 10)));
    s.pump.turnStarted("ses_1", "t1", 1_000);
    s.pump.turnEnded("ses_1", "t1", 1_100);
    telemetry = false;
    await s.pump.withdraw();
    rmSync(join(s.dir, "usage"), { recursive: true, force: true });
    telemetry = true;
    await Bun.sleep(30);
    await s.pump.stop();
    expect(existsSync(join(s.dir, "usage"))).toBe(false);
    expect(s.latency).toEqual([]);
    s.cleanup();
  });

  test("a send in flight when consent is withdrawn records nothing after it returns", async () => {
    let telemetry = true;
    const s = setup({
      telemetry: () => telemetry,
      afterSend: () => {
        telemetry = false;
        void s.pump.withdraw();
        telemetry = true;
      },
    });
    const dir = scopeDir(s.dir, login());
    await enqueueBatches(dir, [
      { generation: "g1", batchId: crypto.randomUUID(), snapshots: [{ sessionId: "s", usageDate: "2026-10-11", usageHour: 1, revision: 1, armored: true, entries: [] }], calls: [], sessions: [] },
    ] satisfies UsageBatch[]);
    s.pump.start();
    await until(() => s.sends() > 0);
    await s.pump.stop();
    expect((await queuedBatches(dir)).length).toBe(1);
    expect(existsSync(join(dir, "sessions"))).toBe(false);
    s.cleanup();
  });

  test("latency samples are bounded per session", async () => {
    const s = setup();
    for (let i = 0; i < 700; i++) {
      s.pump.turnStarted("ses_1", `turn-${i}`, 1_000);
      s.pump.turnEnded("ses_1", `turn-${i}`, 1_010);
    }
    s.pump.start();
    await until(() => s.latency.length > 0, 5_000);
    await s.pump.stop();
    expect((s.latency[0] as { sampleCount: number }).sampleCount).toBeLessThanOrEqual(500);
    s.cleanup();
  });
});
