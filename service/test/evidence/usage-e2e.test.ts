import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { readLogin, loginBinding } from "../../src/daemon/auth.ts";
import { startService, type RunningService } from "../../src/service.ts";
import { memoryLog } from "../adapter/support/log.ts";

const KEY = "ak_test_key_for_usage_e2e";

let server: ReturnType<typeof Bun.serve>;
let service: RunningService;
let dir: string;
const batches: Array<Record<string, unknown>> = [];
const latency: Array<Record<string, unknown>> = [];
const generation = crypto.randomUUID();

function stub() {
  return Bun.serve({ hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const text = await request.text();
      const body = text ? JSON.parse(text) : null;
      if (request.method === "POST" && url.pathname === "/v1/usage/stream") return Response.json({ generation });
      if (request.method === "POST" && url.pathname === "/v1/usage/batch") {
        batches.push(body as Record<string, unknown>);
        const b = body as { snapshots: Array<{ sessionId: string; usageDate: string; usageHour: number }>; calls?: Array<{ records: unknown[] }> };
        const sent = (b.calls ?? []).reduce((n, c) => n + c.records.length, 0);
        return Response.json({
          results: b.snapshots.map((s) => ({ sessionId: s.sessionId, usageDate: s.usageDate, usageHour: s.usageHour, status: "applied" })),
          ...(sent ? { calls: { stored: sent, duplicates: 0 } } : {}),
        });
      }
      if (request.method === "POST" && url.pathname === "/v1/usage/latency") {
        latency.push(body as Record<string, unknown>);
        return Response.json({ recorded: true });
      }
      return new Response("not found", { status: 404 });
    },
  });
}

const ask = (kind: string, body: Record<string, unknown>): Promise<Record<string, unknown>> =>
  new Promise((resolve, reject) => {
    const id = randomBytes(8).toString("hex");
    const sock = connect(service.paths.socket);
    let data = "";
    sock.setEncoding("utf8");
    sock.on("data", (c) => (data += c));
    sock.on("error", reject);
    sock.on("close", () => {
      const reply = JSON.parse(data) as { body: string };
      resolve(JSON.parse(reply.body) as Record<string, unknown>);
    });
    sock.write(`${JSON.stringify({ v: 1, id, kind, ...body })}\n`);
  });

beforeAll(async () => {
  server = stub();
  dir = mkdtempSync(path.join(tmpdir(), "ah-usage-e2e-"));
  const state = path.join(dir, ".armoriq", "armorhermes");
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const env = {
    HOME: dir,
    ARMORIQ_BACKEND_URL: `http://127.0.0.1:${server.port}`,
    ARMORIQ_PROXY_URL: `http://127.0.0.1:${server.port}`,
    ARMORIQ_CSRG_URL: `http://127.0.0.1:${server.port}`,
    ARMORIQ_API_KEY: KEY,
  };
  const login = readLogin(env, null);
  if (!login) throw new Error("the stub login was not read");
  writeFileSync(path.join(state, "settings.json"), JSON.stringify({ telemetry: true, binding: loginBinding(login) }));
  service = await startService({ env, log: memoryLog(), fetch: async () => new Response("not found", { status: 404 }) });
});

afterAll(async () => {
  await service.stop();
  server.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

async function until(check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await Bun.sleep(20);
  }
}

describe("usage over the socket", () => {
  test("a post_api_request with consent sends one batch with the right totals", async () => {
    const reply = await ask("event", {
      event: "post_api_request",
      data: {
        session_id: "ses_e2e",
        conversation_id: "ses_e2e",
        turn_id: "turn-1",
        api_request_id: "local:turn-1:api:1",
        api_call_count: 1,
        model: "claude-sonnet-5",
        provider: "anthropic",
        ended_at: 1796134074.31332,
        usage: { input_tokens: 100, output_tokens: 10, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0 },
      },
    });
    expect(reply).toEqual({});
    await until(() => batches.length > 0);
    const [batch] = batches as Array<{
      generation: string;
      sessions: unknown[];
      snapshots: Array<{ sessionId: string; usageHour: number; entries: Array<{ model: string; inputTokens: number; outputTokens: number }> }>;
      calls: Array<{ sessionId: string; records: Array<{ key: string; inputTokens: number }> }>;
    }>;
    expect(batch?.generation).toBe(generation);
    expect(batch?.sessions ?? []).toEqual([]);
    expect(batch?.snapshots[0]).toMatchObject({ sessionId: "ses_e2e", entries: [{ model: "claude-sonnet-5", inputTokens: 100, outputTokens: 10 }] });
    expect(batch?.calls[0]?.records[0]).toMatchObject({ key: "local:turn-1:api:1", inputTokens: 100 });
  });

  test("turn latency comes from when the hooks fired, not when the events arrived", async () => {
    const start = Date.now() / 1000 - 60;
    const ids = { session_id: "ses_lat", conversation_id: "ses_lat", turn_id: "turn-lat" };
    await ask("event", { event: "pre_llm_call", at: start, data: { ...ids, model: "m" } });
    await ask("event", { event: "post_llm_call", at: start + 0.4, data: { ...ids, model: "m" } });
    await until(() => latency.some((l) => l.sessionId === "ses_lat"), 8_000);
    expect(latency.find((l) => l.sessionId === "ses_lat")).toMatchObject({ sampleCount: 1, totalMs: 400 });
  });

  test("the same event again does not create a second call record", async () => {
    const before = batches.length;
    for (let i = 0; i < 2; i++) {
      await ask("event", {
        event: "post_api_request",
        data: {
          session_id: "ses_e2e",
          turn_id: "turn-1",
          api_request_id: "local:turn-1:api:1",
          api_call_count: 1,
          model: "claude-sonnet-5",
          ended_at: 1796134074.31332,
          usage: { input_tokens: 100, output_tokens: 10, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0 },
        },
      });
    }
    await Bun.sleep(300);
    expect(batches.length).toBe(before);
  });

});

describe("history backfill over the socket", () => {
  test("the banner asks once, and the rows are accepted once", async () => {
    const banner = await ask("banner", { ids: { session_id: "ses_e2e" }, platform: "cli" });
    expect(banner.backfill).toBe(true);

    const sessions = [
      {
        id: "old-session",
        started_at: 1_780_000_000,
        model: "claude-sonnet-5",
        input_tokens: 5_000,
        output_tokens: 500,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        reasoning_tokens: 0,
        cost_usd: 0.25,
      },
    ];
    const token = banner.backfillToken as string;
    expect(token).toMatch(/^[0-9a-f]{32}$/);
    expect(await ask("backfill", { sessions, ids: {}, token })).toEqual({ accepted: 1 });
    expect(await ask("backfill", { sessions, ids: {}, token })).toEqual({ accepted: 0 });
    expect(existsSync(path.join(dir, ".armoriq", "armorhermes", "backfill.json"))).toBe(true);

    const banner2 = await ask("banner", { ids: { session_id: "ses_e2e_2" }, platform: "cli" });
    expect(banner2.backfill).toBeUndefined();
  });

  test("more than 500 rows is refused", async () => {
    const sessions = Array.from({ length: 501 }, (_, i) => ({
      id: `s${i}`,
      started_at: 1_780_000_000 + i,
      model: "m",
      input_tokens: 1,
      output_tokens: 1,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      reasoning_tokens: 0,
      cost_usd: 0,
    }));
    expect(await ask("backfill", { sessions, ids: {}, token: "wrong" })).toEqual({ accepted: 0 });
  });
});
