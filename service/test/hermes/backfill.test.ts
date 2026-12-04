import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Settings } from "../../src/daemon/settings.ts";
import { backfillNeeded, backfillRequest, backfillSteps, hasBackfilled, markBackfilled, type BackfillDeps } from "../../src/hermes/backfill.ts";

let dir = "";
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = "";
});

const file = () => {
  dir = mkdtempSync(join(tmpdir(), "ah-backfill-"));
  return join(dir, "backfill.json");
};

const row = (over: Record<string, unknown> = {}) => ({
  id: "ses_1",
  started_at: 1_790_000_000,
  model: "claude-sonnet-5",
  input_tokens: 100,
  output_tokens: 10,
  cache_read_tokens: 3,
  cache_write_tokens: 4,
  reasoning_tokens: 2,
  cost_usd: 0.01,
  ...over,
});

describe("backfillSteps", () => {
  test("one step per session and model, keyed for history", () => {
    const [step] = backfillSteps([row()]);
    expect(String(step!.sessionId)).toBe("ses_1");
    expect(step!.messageId).toBe("history:ses_1:claude-sonnet-5");
    expect(step!.at).toBe(1_790_000_000_000);
    expect(step!.entry).toEqual({ model: "claude-sonnet-5", inputTokens: 100, outputTokens: 10, cacheReadTokens: 3, cacheWriteTokens: 4 });
    expect(step!.reasoningTokens).toBe(2);
    expect(step!.costUsd).toBeGreaterThan(0);
  });

  test("bad rows are skipped, never thrown", () => {
    expect(
      backfillSteps([
        null,
        "x",
        row({ id: "" }),
        row({ id: "a", started_at: -1 }),
        row({ id: "b", started_at: "yesterday" }),
        row({ id: "c", input_tokens: -5 }),
        row({ id: "d", output_tokens: Number.NaN }),
        row({ id: "e", cache_read_tokens: "3" }),
        row({ id: "f", input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0 }),
      ]),
    ).toEqual([]);
  });

  test("a missing cost is computed from the SDK table, and an unknown model has none", () => {
    const [known] = backfillSteps([row({ cost_usd: 0 })]);
    expect(known!.costUsd).toBeGreaterThan(0);
    const [unknown] = backfillSteps([row({ model: "not-a-real-model", cost_usd: null })]);
    expect(unknown!.costUsd).toBeNull();
  });

  test("duplicate session and model rows count once", () => {
    expect(backfillSteps([row(), row({ input_tokens: 999 })])).toHaveLength(1);
  });
});

describe("marker", () => {
  test("a marker is per binding and is an owner-only file", () => {
    const f = file();
    expect(hasBackfilled(f, "b1")).toBe(false);
    markBackfilled(f, "b1", new Date("2026-12-04T10:00:00Z"));
    expect(hasBackfilled(f, "b1")).toBe(true);
    expect(hasBackfilled(f, "b2")).toBe(false);
    expect(JSON.parse(readFileSync(f, "utf8"))).toEqual({ bindings: { b1: "2026-12-04T10:00:00.000Z" } });
    expect(statSync(f).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });

  test("a garbled marker reads as empty", () => {
    const f = file();
    writeFileSync(f, "{nope");
    expect(hasBackfilled(f, "b1")).toBe(false);
  });
});

describe("backfillNeeded", () => {
  const on: Settings = { telemetry: true, binding: "b1", telemetrySince: "2026-12-04T10:00:00.000Z" };
  test("only for a live consent and a binding with no marker", () => {
    const f = file();
    expect(backfillNeeded(f, on, "b1")).toBe(true);
    expect(backfillNeeded(f, on, "b2")).toBe(false);
    expect(backfillNeeded(f, { telemetry: false, binding: "b1", telemetrySince: null }, "b1")).toBe(false);
    expect(backfillNeeded(f, on, null)).toBe(false);
    markBackfilled(f, "b1");
    expect(backfillNeeded(f, on, "b1")).toBe(false);
  });
});

describe("backfillRequest", () => {
  function deps(telemetry = true, binding: string | null = "b1") {
    const steps: number[] = [];
    let token: string | null = "tok-1";
    const f = file();
    const value = {
      telemetry: () => telemetry,
      binding: () => binding,
      file: f,
      token: () => token,
      consumeToken: () => void (token = null),
      backfill: (s: readonly unknown[]) => void steps.push(s.length),
    } satisfies BackfillDeps;
    return { f, steps, setToken: (next: string | null) => (token = next), value };
  }

  test("accepts valid rows once, then refuses", async () => {
    const d = deps();
    expect(await backfillRequest({ sessions: [row(), row({ id: "ses_2" })], token: "tok-1" }, d.value)).toEqual({ accepted: 2 });
    expect(d.steps).toEqual([2]);
    expect(hasBackfilled(d.f, "b1")).toBe(true);
    expect(await backfillRequest({ sessions: [row({ id: "ses_3" })], token: "tok-1" }, d.value)).toEqual({ accepted: 0 });
    expect(d.steps).toEqual([2]);
  });

  test("telemetry off accepts nothing and writes no marker", async () => {
    const d = deps(false);
    expect(await backfillRequest({ sessions: [row()], token: "tok-1" }, d.value)).toEqual({ accepted: 0 });
    expect(existsSync(d.f)).toBe(false);
  });

  test("signed out accepts nothing", async () => {
    const d = deps(true, null);
    expect(await backfillRequest({ sessions: [row()], token: "tok-1" }, d.value)).toEqual({ accepted: 0 });
  });

  test("more than 500 rows or no rows is refused without a marker", async () => {
    const d = deps();
    expect(await backfillRequest({ sessions: Array.from({ length: 501 }, (_, i) => row({ id: `s${i}` })) }, d.value)).toEqual({ accepted: 0 });
    expect(await backfillRequest({ sessions: [], token: "tok-1" }, d.value)).toEqual({ accepted: 0 });
    expect(await backfillRequest({}, d.value)).toEqual({ accepted: 0 });
    expect(hasBackfilled(d.f, "b1")).toBe(false);
  });

  test("rows that are all bad are refused without a marker", async () => {
    const d = deps();
    expect(await backfillRequest({ sessions: [row({ id: "" })], token: "tok-1" }, d.value)).toEqual({ accepted: 0 });
    expect(hasBackfilled(d.f, "b1")).toBe(false);
  });
});


describe("backfill token", () => {
  const deps = (binding = "b1") => {
    const f = file();
    let token: string | null = "tok-1";
    const calls: number[] = [];
    const value = {
      telemetry: () => true,
      binding: () => binding,
      file: f,
      token: () => token,
      consumeToken: () => void (token = null),
      backfill: (s: readonly unknown[]) => void calls.push(s.length),
    } satisfies BackfillDeps;
    return { f, calls, setToken: (next: string | null) => (token = next), value };
  };

  test("a request without the banner token is refused", async () => {
    const d = deps();
    expect(await backfillRequest({ sessions: [row()] }, d.value)).toEqual({ accepted: 0 });
    expect(await backfillRequest({ sessions: [row()], token: "wrong" }, d.value)).toEqual({ accepted: 0 });
    expect(d.calls).toEqual([]);
    expect(hasBackfilled(d.f, "b1")).toBe(false);
  });

  test("an account switch invalidates the pending token", async () => {
    const d = deps("b2");
    d.setToken(null);
    expect(await backfillRequest({ sessions: [row()], token: "tok-1" }, d.value)).toEqual({ accepted: 0 });
    expect(hasBackfilled(d.f, "b2")).toBe(false);
  });

  test("an accepted request consumes the token so it cannot be replayed", async () => {
    const d = deps();
    expect(await backfillRequest({ sessions: [row()], token: "tok-1" }, d.value)).toEqual({ accepted: 1 });
    expect(await backfillRequest({ sessions: [row()], token: "tok-1" }, d.value)).toEqual({ accepted: 0 });
  });

  test("the marker waits for the pump to persist", async () => {
    const d = deps();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    (d.value as { backfill: BackfillDeps["backfill"] }).backfill = async () => {
      await gate;
      d.calls.push(1);
    };
    const call = backfillRequest({ sessions: [row()], token: "tok-1" }, d.value);
    expect(hasBackfilled(d.f, "b1")).toBe(false);
    release();
    expect(await call).toEqual({ accepted: 1 });
    expect(hasBackfilled(d.f, "b1")).toBe(true);
  });

  test("a pump that throws writes no marker", async () => {
    const d = deps();
    (d.value as { backfill: BackfillDeps["backfill"] }).backfill = async () => {
      throw new Error("disk full");
    };
    expect(await backfillRequest({ sessions: [row()], token: "tok-1" }, d.value)).toEqual({ accepted: 0 });
    expect(hasBackfilled(d.f, "b1")).toBe(false);
  });
});

describe("history cost", () => {
  test("Hermes' stored cost never overrides the SDK table, so cost agrees with tokens", () => {
    const [step] = backfillSteps([row({ cost_usd: 0.01 })]);
    expect(step!.costUsd).not.toBe(0.01);
    expect(step!.costUsd).toBeGreaterThan(0);
  });
});
