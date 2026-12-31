import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acknowledge,
  acknowledgedIn,
  allocateRevision,
  createUsageClient,
  enqueueBatches,
  isFenced,
  mergeSteps,
  parseSessionState,
  queuedBatches,
  readSession,
  refuse,
  scopeDir,
  sentCallsIn,
  setAside,
  setGeneration,
  storedGeneration,
  storedSessionIds,
  updateSession,
  type UsageBatch,
  type UsageResult,
} from "../../src/evidence/backend-usage.ts";
import type { UsageSnapshot } from "../../src/core/usage.ts";
import type { SessionID, StepUsage } from "../../src/core/types.ts";
import { edgeFor, stubBackend, uploads } from "./support.ts";

const scratch = () => mkdtempSync(join(tmpdir(), "ah-usage-"));

const step = (key: string, sessionId = "ses_1"): StepUsage => ({
  sessionId: sessionId as SessionID,
  messageId: key,
  partId: "",
  at: Date.parse("2026-12-01T00:00:00Z"),
  repo: "/repo",
  entry: { model: "m", inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 },
  reasoningTokens: 0,
  costUsd: null,
});

const snapshot = (hour: number, inputTokens = 1): UsageSnapshot => ({
  sessionId: "ses_1",
  usageDate: "2026-10-12",
  usageHour: hour,
  revision: 1,
  armored: true,
  entries: [{ model: "m", inputTokens, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }],
});

// Queue file names embed the batch id, which is a UUID; the label rides in the generation field.
const batch = (label: string): UsageBatch => ({ generation: label, batchId: randomUUID(), snapshots: [snapshot(1)], calls: [], sessions: [] });
const batchIds = async (dir: string) => (await queuedBatches(dir)).map((q) => q.batch.generation);

describe("usage store", () => {
  test("revisions increase across calls and the generation is kept beside them", async () => {
    const dir = scratch();
    expect(await storedGeneration(dir)).toBeNull();
    expect([await allocateRevision(dir), await allocateRevision(dir)]).toEqual([1, 2]);
    await setGeneration(dir, "g1");
    expect(await allocateRevision(dir)).toBe(3);
    expect(await storedGeneration(dir)).toBe("g1");
  });

  test("concurrent revision allocations never hand out the same number", async () => {
    const dir = scratch();
    const revisions = await Promise.all(Array.from({ length: 10 }, () => allocateRevision(dir)));
    expect(revisions.sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  test("a garbled stream.lock left long ago is reclaimed", async () => {
    const dir = scratch();
    const lock = join(dir, "stream.lock");
    writeFileSync(lock, "garbage");
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    const started = Date.now();
    expect(await allocateRevision(dir)).toBe(1);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  test("session steps merge by api request key and acknowledgements are kept per generation", async () => {
    const dir = scratch();
    await updateSession(dir, "ses_1", async (s) => [mergeSteps(s, [step("a"), step("b")]), null]);
    await updateSession(dir, "ses_1", async (s) => [mergeSteps(s, [step("b"), step("c")]), null]);
    const state = await readSession(dir, "ses_1");
    expect(state.steps.map((s) => s.messageId)).toEqual(["a", "b", "c"]);

    const acked = acknowledge(state, "g1", { snapshots: [snapshot(1)], callKeys: ["a"] });
    expect(Object.keys(acknowledgedIn(acked, "g1"))).toEqual(["2026-10-12T01"]);
    expect(acknowledgedIn(acked, "g2")).toEqual({});
    expect(Object.keys(refuse(state, { snapshots: [snapshot(2)], callKeys: [] }).refused ?? {})).toEqual(["2026-10-12T02"]);
    expect(await storedSessionIds(dir, 60_000)).toEqual(["ses_1"]);
  });

  test("sent call keys are kept per generation and refused keys are kept across them", () => {
    const state = { steps: [step("a")] };
    const acked = acknowledge(acknowledge(state, "g1", { snapshots: [], callKeys: ["a"] }), "g1", { snapshots: [], callKeys: ["b", "a"] });
    expect(sentCallsIn(acked, "g1")).toEqual(["a", "b"]);
    expect(sentCallsIn(acknowledge(acked, "g2", { snapshots: [], callKeys: ["c"] }), "g2")).toEqual(["c"]);
    expect(refuse(refuse(state, { snapshots: [], callKeys: ["a"] }), { snapshots: [], callKeys: ["a", "b"] }).refusedCalls).toEqual(["a", "b"]);
  });

  test("queued batches come back in enqueue order, and a set-aside batch leaves the queue", async () => {
    const dir = scratch();
    await enqueueBatches(dir, [batch("b1"), batch("b2"), batch("b3")]);
    expect(await batchIds(dir)).toEqual(["b1", "b2", "b3"]);
    const [first] = await queuedBatches(dir);
    await setAside(dir, first!, "refused");
    expect(await batchIds(dir)).toEqual(["b2", "b3"]);
    expect(readdirSync(join(dir, "queue", "refused"))).toHaveLength(1);
  });

  test("queued files are 0600 and their directories 0700", async () => {
    const dir = scratch();
    await enqueueBatches(dir, [batch("b1")]);
    const [queued] = await queuedBatches(dir);
    expect(statSync(queued!.file).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "queue")).mode & 0o777).toBe(0o700);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });

  test("a symlinked queue file is refused, never read", async () => {
    const dir = scratch();
    await enqueueBatches(dir, [batch("b1")]);
    const [queued] = await queuedBatches(dir);
    const victim = join(dir, "victim.json");
    writeFileSync(victim, JSON.stringify({ batch: { generation: "evil", batchId: randomUUID(), snapshots: [], calls: [], sessions: [] } }));
    const link = join(dir, "queue", "0000000000000001-" + randomUUID() + ".json");
    symlinkSync(victim, link);
    expect((await queuedBatches(dir)).map((q) => q.batch.generation)).toEqual(["b1"]);
    expect(existsSync(link)).toBe(true);
    expect(existsSync(queued!.file)).toBe(true);
  });

  test("a queued batch that cannot be read right now is kept; one that does not parse is dropped", async () => {
    const dir = scratch();
    await enqueueBatches(dir, [batch("b1"), batch("b2")]);
    const [unreadable, corrupt] = (await queuedBatches(dir)).map((q) => q.file);
    chmodSync(unreadable!, 0o000);
    writeFileSync(corrupt!, "{not json");
    expect(await batchIds(dir)).toEqual([]);
    expect([existsSync(unreadable!), existsSync(corrupt!)]).toEqual([true, false]);
    chmodSync(unreadable!, 0o600);
    expect(await batchIds(dir)).toEqual(["b1"]);
  });

  test("a queued batch without a calls list is dropped", async () => {
    const dir = scratch();
    await enqueueBatches(dir, [batch("b1")]);
    const [queued] = await queuedBatches(dir);
    const { calls: _calls, ...old } = queued!.batch;
    writeFileSync(queued!.file, JSON.stringify({ batch: old }));
    expect(await batchIds(dir)).toEqual([]);
    expect(existsSync(queued!.file)).toBe(false);
  });

  test("a file that does not parse reads as an empty state", async () => {
    const dir = scratch();
    mkdirSync(join(dir, "sessions"), { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, "sessions", "ses_1.json"), "{nope");
    expect(await readSession(dir, "ses_1")).toEqual({ steps: [] });
  });
});

describe("scopeDir", () => {
  const login = (over: Partial<Record<"backend" | "userId" | "deviceId", string>> = {}) => ({
    backend: "https://api.test",
    apiKey: "k",
    userId: "u1",
    deviceId: "d1",
    orgId: "o1",
    email: "e",
    deviceName: "n",
    ...over,
  });

  test("is stable for one login and separate for another user, device or backend", () => {
    const dir = scopeDir("/data", login() as never);
    expect(dir.startsWith(join("/data", "usage") + "/")).toBe(true);
    expect(scopeDir("/data", login() as never)).toBe(dir);
    expect(scopeDir("/data", login({ userId: "u2" }) as never)).not.toBe(dir);
    expect(scopeDir("/data", login({ deviceId: "d2" }) as never)).not.toBe(dir);
    expect(scopeDir("/data", login({ backend: "https://other" }) as never)).not.toBe(dir);
  });
});

describe("usage client", () => {
  // The real usage client over the SDK's edge, against a local server standing for the proxy.
  function over(reply: (path: string) => { status?: number; body?: unknown }) {
    const backend = stubBackend({ "POST /v1/usage/*": ({ path }) => reply(path) });
    const login = { backend: backend.url, apiKey: "ak_usage_key", userId: "u1", deviceId: "d1", orgId: "o1", email: "e", deviceName: "n" };
    const up = uploads(() => login);
    return { backend, up, login, client: createUsageClient(login, up) };
  }

  test("401, 402 and 403 are retryable, so the hours are held", async () => {
    const cases: Array<[number, unknown]> = [
      [401, { code: "key_rejected" }],
      [402, {}],
      [403, { code: "client_outdated" }],
    ];
    for (const [status, body] of cases) {
      const { backend, up, client } = over(() => ({ status, body }));
      const result = await (await client).initialize();
      expect(result.ok).toBe(false);
      expect(result.ok === false && result.retryable).toBe(true);
      expect(result.ok === false && result.status).toBe(status);
      expect(up.reports.map((r) => r.status)).toEqual([status]);
      backend.stop();
    }
  });

  test("a 403 relogin_required is reported as such and keeps the hours", async () => {
    const { backend, up, client } = over(() => ({ status: 403, body: { error: "relogin_required", reason: "signed out elsewhere" } }));
    const result = await (await client).initialize();
    expect(result.ok === false && result.relogin).toBe(true);
    // 403 is held like the other account statuses, so the hours wait for the next sign-in.
    expect(result.ok === false && result.retryable).toBe(true);
    expect(up.reports).toEqual([{ status: 403, body: { error: "relogin_required" } }]);
    backend.stop();
  });

  test.each<[string, boolean, (l: { backend: string }) => string | null]>([
    ["with no proxy address is kept for later", true, () => null],
    ["that is malformed is refused for good", false, (l) => l.backend],
  ])("a batch %s", async (_label, retryable, proxyOf) => {
    const login = { backend: "http://127.0.0.1:9", apiKey: "ak_usage_key", userId: "u1", deviceId: "d1", orgId: "o1", email: "e", deviceName: "n" };
    const client = await createUsageClient(login, uploads(() => login, edgeFor(proxyOf)));
    const sent = retryable ? client.initialize() : client.send(batch("not-a-generation"));
    expect(await sent).toMatchObject({ ok: false, retryable });
  });

  test("a 409 that asks for a new generation is fenced", async () => {
    const { backend, client } = over(() => ({ status: 409, body: { message: "initialize the usage stream" } }));
    const result = await (await client).initialize();
    expect(isFenced(result)).toBe(true);
    backend.stop();
  });

  test("a success carries the generation and does not report a status", async () => {
    const generation = randomUUID();
    const { backend, up, client } = over(() => ({ body: { generation } }));
    expect(await (await client).initialize()).toEqual({ ok: true, value: { generation } });
    expect(up.reports).toEqual([]);
    expect(backend.requests[0]?.path).toBe("/v1/usage/stream");
    expect(backend.requests[0]?.headers.get("x-api-key")).toBe("ak_usage_key");
    backend.stop();
  });

  test("a 503 is retryable", async () => {
    const { backend, client } = over(() => ({ status: 503, body: { message: "down" } }));
    const result = await (await client).initialize();
    expect(result.ok === false && result.retryable).toBe(true);
    backend.stop();
  });

  test("a latency upload failure is retryable", async () => {
    const { backend, client } = over(() => ({ status: 503, body: {} }));
    const result = await (await client).recordLatency({ product: "armorhermes", sessionId: "s", usageDate: "2026-10-12", deviceId: "d1" } as never);
    expect(result.ok === false && result.retryable).toBe(true);
    backend.stop();
  });
});

describe("a malformed queued record", () => {
  test("a record with an unusable time is dropped instead of stalling the queue", async () => {
    const dir = scratch();
    await enqueueBatches(dir, [
      {
        ...batch("b1"),
        calls: [
          {
            sessionId: "ses_1",
            armored: true,
            records: [{ key: "k1", model: "m", inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningOutputTokens: 0, occurredAt: "not-a-date" }],
          },
        ],
      },
    ]);
    const [queued] = await queuedBatches(dir);
    expect(queued!.batch.calls).toEqual([]);
    expect(queued!.batch.snapshots).toHaveLength(1);
  });

  test("two API-key logins with no user id never share a folder", () => {
    const envLogin = (apiKey: string) => ({ backend: "https://api.test", apiKey, userId: "", deviceId: "d1", orgId: "", email: "", deviceName: "n" });
    const a = scopeDir("/data", envLogin("ak_A") as never);
    const b = scopeDir("/data", envLogin("ak_B") as never);
    expect(a).not.toBe(b);
    expect(a).not.toContain("ak_A");
  });
});

describe("parseSessionState", () => {
  test("a stored step whose time is out of range is dropped", () => {
    const stored = { model: "m", inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 };
    const good = { sessionId: "s", messageId: "a", partId: "", at: Date.parse("2026-12-01T10:00:00Z"), repo: "", entry: stored, reasoningTokens: 0, costUsd: null };
    const state = parseSessionState({ steps: [good, { ...good, messageId: "b", at: 1e23 }] });
    expect(state.steps.map((s) => s.messageId)).toEqual(["a"]);
  });
});
