import * as sdk from "@armoriq/sdk/plugin";
import { describe, expect, test } from "bun:test";
import {
  bucketByHour,
  changedBuckets,
  hourKey,
  MAX_BATCH_BYTES,
  MAX_BATCH_ENTRIES,
  MAX_BATCH_SNAPSHOTS,
  packBatches,
  splitParts,
  toParts,
  toSnapshots,
  type UsageSnapshot,
} from "../../src/core/usage.ts";
import type { SessionID, StepUsage, TokenUsageEntry } from "../../src/core/types.ts";

const at = (iso: string) => Date.parse(iso);

function step(
  id: string,
  atMs: number,
  entry: Partial<TokenUsageEntry> & { model: string },
  session = "ses_1",
): StepUsage {
  return {
    sessionId: session as SessionID,
    messageId: id,
    partId: "",
    at: atMs,
    repo: "/repo",
    entry: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, ...entry },
    reasoningTokens: 0,
    costUsd: null,
  };
}

describe("usage constants", () => {
  test("match the SDK usage limits", () => {
    expect([MAX_BATCH_SNAPSHOTS, MAX_BATCH_ENTRIES, MAX_BATCH_BYTES]).toEqual([sdk.MAX_BATCH_SNAPSHOTS, sdk.MAX_BATCH_ENTRIES, sdk.MAX_BATCH_BYTES]);
  });
});

describe("bucketByHour", () => {
  test("splits a session at the UTC hour boundary and sums per model", () => {
    const steps = [
      step("a", at("2026-10-11T10:59:59Z"), { model: "claude-sonnet-5", inputTokens: 10, outputTokens: 1 }),
      step("b", at("2026-10-11T11:00:00Z"), { model: "gpt-5.6-sol", inputTokens: 20, outputTokens: 2, cacheReadTokens: 5 }),
      step("c", at("2026-10-11T11:30:00Z"), { model: "claude-sonnet-5", inputTokens: 30, outputTokens: 3, cacheWriteTokens: 7 }),
    ];
    const buckets = bucketByHour(steps);
    expect(buckets.map((b) => [hourKey(b), b.entries])).toEqual([
      ["2026-10-11T10", [{ model: "claude-sonnet-5", inputTokens: 10, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }]],
      [
        "2026-10-11T11",
        [
          { model: "claude-sonnet-5", inputTokens: 30, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 7 },
          { model: "gpt-5.6-sol", inputTokens: 20, outputTokens: 2, cacheReadTokens: 5, cacheWriteTokens: 0 },
        ],
      ],
    ]);
    expect(bucketByHour([...steps].reverse()).map((b) => b.digest)).toEqual(buckets.map((b) => b.digest));
  });

  test("changedBuckets reports a bucket whose digest changed", () => {
    const one = bucketByHour([step("a", at("2026-10-11T10:10:00Z"), { model: "m", inputTokens: 1 })]);
    const two = bucketByHour([step("a", at("2026-10-11T10:10:00Z"), { model: "m", inputTokens: 2 })]);
    expect(changedBuckets(one, { [hourKey(one[0]!)]: one[0]!.digest })).toEqual([]);
    expect(changedBuckets(two, { [hourKey(two[0]!)]: one[0]!.digest })).toEqual(two);
  });
});

describe("snapshots", () => {
  test("carry armored, a bounded repo and the revision", () => {
    const [bucket] = bucketByHour([step("a", at("2026-12-01T00:00:00Z"), { model: "m" }, "ses_1")]);
    const [snapshot] = toSnapshots([{ ...bucket!, repo: "r".repeat(500) }], 7);
    expect(snapshot).toMatchObject({ sessionId: "ses_1", usageDate: "2026-12-01", usageHour: 0, revision: 7, armored: true });
    expect(snapshot!.repo).toHaveLength(200);
  });

  test("a repo cut at the limit never ends in half of a surrogate pair", () => {
    const repo = `${"r".repeat(199)}\u{1F600}tail`;
    const [bucket] = bucketByHour([step("a", 0, { model: "m" })]);
    const [snapshot] = toSnapshots([{ ...bucket!, repo }], 1);
    expect(snapshot!.repo).toBe("r".repeat(199));
    expect(/[\uD800-\uDBFF]$/.test(snapshot!.repo ?? "")).toBe(false);
  });
});

describe("call records", () => {
  test("each step is one record keyed by the Hermes api request id, beside its hour's snapshot", () => {
    const records = [
      step("req-1", at("2026-10-11T10:59:59Z"), { model: "claude-sonnet-5", inputTokens: 10, outputTokens: 4, cacheReadTokens: 2, cacheWriteTokens: 3 }),
      step("req-2", at("2026-10-11T11:00:00Z"), { model: "claude-sonnet-5", inputTokens: 20, outputTokens: 5 }),
    ];
    const parts = toParts(toSnapshots(bucketByHour(records), 1), records);
    expect(parts.map((p) => [p.snapshots.map(hourKey), p.calls.flatMap((c) => c.records.map((r) => r.key))])).toEqual([
      [["2026-10-11T10"], ["req-1"]],
      [["2026-10-11T11"], ["req-2"]],
    ]);
    expect(parts[0]!.calls[0]!.records[0]).toMatchObject({ key: "req-1", inputTokens: 10, outputTokens: 4, cacheReadTokens: 2, cacheWriteTokens: 3 });
  });

  test("a refused batch splits into one session-hour each", () => {
    const steps = [
      step("req-1", at("2026-10-11T10:10:00Z"), { model: "m" }),
      step("req-2", at("2026-10-11T11:10:00Z"), { model: "m" }),
      step("req-3", at("2026-10-11T12:10:00Z"), { model: "m" }),
      step("req-4", at("2026-10-11T10:20:00Z"), { model: "m" }, "ses_2"),
    ];
    const [batch] = packBatches(toParts(toSnapshots(bucketByHour(steps.slice(0, 2)), 1), steps));
    expect(splitParts(batch!).map((p) => [p.snapshots.map((s) => `${s.sessionId} ${hourKey(s)}`), p.calls.flatMap((c) => c.records.map((r) => r.key))])).toEqual([
      [["ses_1 2026-10-11T10"], ["req-1"]],
      [["ses_1 2026-10-11T11"], ["req-2"]],
      [[], ["req-3"]],
      [[], ["req-4"]],
    ]);
  });
});

describe("packBatches", () => {
  test("every batch stays inside the snapshot, entry and byte limits", () => {
    const entry = (m: number) => ({ model: `m${m}`, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 });
    const many: UsageSnapshot[] = Array.from({ length: 250 }, (_, i) => ({
      sessionId: `ses_${i}`,
      usageDate: "2026-10-11",
      usageHour: 1,
      revision: 1,
      armored: true,
      repo: "x".repeat(200),
      entries: Array.from({ length: 1 + (i % 7) }, (_, m) => entry(m)),
    }));
    const batches = packBatches(many.map((s) => ({ snapshots: [s], calls: [] })));
    expect(batches.flatMap((b) => b.snapshots)).toEqual(many);
    for (const batch of batches) {
      expect(batch.snapshots.length).toBeLessThanOrEqual(MAX_BATCH_SNAPSHOTS);
      expect(batch.snapshots.reduce((n, s) => n + s.entries.length, 0)).toBeLessThanOrEqual(MAX_BATCH_ENTRIES);
      expect(Buffer.byteLength(JSON.stringify({ generation: "g", batchId: "b", ...batch }))).toBeLessThanOrEqual(MAX_BATCH_BYTES);
    }
  });

  test("bucketByHour skips a step whose time is out of range instead of throwing", () => {
    const good = step("good", at("2026-12-01T10:15:00Z"), { model: "m" });
    const bad = { ...good, messageId: "bad", at: 1e23 };
    const buckets = bucketByHour([bad, good]);
    expect(buckets).toHaveLength(1);
    expect(buckets[0]!.usageHour).toBe(10);
  });
});
