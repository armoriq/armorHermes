import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { startService, type RunningService } from "../../src/service.ts";
import { memoryLog } from "../adapter/support/log.ts";

// The gate's budget: a p95 under 5 ms for one decision over the socket on a warm service, with a new
// connection per call as the plugin's client makes. Signed out with a local policy, so no network.
const BUDGET_P95_MS = 5;
const WARMUP = 50;
const SAMPLES = 400;

let service: RunningService;
let home: string;

beforeAll(async () => {
  home = mkdtempSync(path.join(tmpdir(), "ah-latency-"));
  const state = path.join(home, ".armoriq", "armorhermes");
  mkdirSync(state, { recursive: true, mode: 0o700 });
  writeFileSync(
    path.join(state, "policy.json"),
    JSON.stringify({
      schemaVersion: "armor.policy.v1",
      defaults: { decision: "allow" },
      statements: [{ id: "no-rm", effect: "forbid", action: { type: "tool", eq: "Bash" }, conditions: [{ field: "bash.program", op: "eq", value: "rm" }] }],
    }),
  );
  service = await startService({ env: { HOME: home }, log: memoryLog() });
});

afterAll(async () => {
  await service.stop();
  rmSync(home, { recursive: true, force: true });
});

function decideOnce(tool: string, args: Record<string, unknown>, n: number): Promise<[number, string]> {
  const started = performance.now();
  return new Promise((resolve, reject) => {
    const sock = connect(service.paths.socket);
    let data = "";
    sock.setEncoding("utf8");
    sock.on("data", (c) => (data += c));
    sock.on("error", reject);
    sock.on("close", () => {
      const ms = performance.now() - started;
      try {
        resolve([ms, String((JSON.parse((JSON.parse(data) as { body: string }).body) as { verdict?: unknown }).verdict)]);
      } catch {
        reject(new Error(`no verdict: ${data}`));
      }
    });
    const ids = { session_id: "lat", conversation_id: "lat", task_id: "", turn_id: "t", tool_call_id: `c${n}` };
    sock.write(`${JSON.stringify({ v: 1, id: randomBytes(8).toString("hex"), kind: "decide", tool, toolset: "", capability: "", args, ids, cwd: home, workspace: home })}\n`);
  });
}

const percentile = (sorted: number[], p: number) => sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;

test(`a decision over the socket has a p95 under ${BUDGET_P95_MS} ms`, async () => {
  const calls: [string, Record<string, unknown>][] = [
    ["read_file", { path: "notes.txt" }],
    ["terminal", { command: "ls -la" }],
    ["terminal", { command: "rm notes.txt" }],
    ["write_file", { path: "out.txt", content: "x" }],
  ];
  // The real policy decides: rm is forbidden, the rest is allowed while signed out.
  const expected = ["allow", "allow", "deny", "allow"];
  for (let i = 0; i < WARMUP; i++) await decideOnce(...calls[i % calls.length]!, i);
  const times: number[] = [];
  for (let i = 0; i < SAMPLES; i++) {
    const [ms, verdict] = await decideOnce(...calls[i % calls.length]!, WARMUP + i);
    expect(verdict).toBe(expected[i % calls.length]!);
    times.push(ms);
  }
  times.sort((a, b) => a - b);
  const p50 = percentile(times, 50);
  const p95 = percentile(times, 95);
  console.log(`gate latency over ${SAMPLES} calls: p50 ${p50.toFixed(2)} ms, p95 ${p95.toFixed(2)} ms`);
  expect(p95).toBeLessThan(BUDGET_P95_MS);
}, 60_000);
