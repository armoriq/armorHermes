// Decision 6: after the service updates, an old plugin may still talk to it until the next Hermes
// session. The service keeps protocol v1 and every request kind the previous release sends.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHmac, randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { startService, type RunningService } from "../../src/service.ts";
import { memoryLog } from "../adapter/support/log.ts";

let home: string;
let service: RunningService;

beforeAll(async () => {
  home = mkdtempSync(path.join(tmpdir(), "armorhermes-skew-"));
  service = await startService({ env: { HOME: home }, log: memoryLog(), fetch: async () => { throw new Error("no network in tests"); } });
});

afterAll(async () => {
  await service.stop();
  rmSync(home, { recursive: true, force: true });
});

const ids = { session_id: "s1", conversation_id: "c1", task_id: "t1", turn_id: "u1", tool_call_id: "call_1" };

function ask(kind: string, body: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const id = randomBytes(8).toString("hex");
  let frame = body;
  if (kind === "command") {
    const key = Buffer.from(readFileSync(service.paths.key, "utf8").trim(), "hex");
    const text = String(body.text ?? "");
    const auth = createHmac("sha256", key).update(JSON.stringify(["request", id, "command", text, String(ids.session_id), String(ids.conversation_id)])).digest("hex");
    frame = { ...body, auth };
  }
  return new Promise((resolve, reject) => {
    const sock = connect(service.paths.socket);
    let data = "";
    sock.setEncoding("utf8");
    sock.on("data", (chunk) => (data += chunk));
    sock.on("error", reject);
    sock.on("close", () => resolve(JSON.parse((JSON.parse(data) as { body: string }).body) as Record<string, unknown>));
    sock.write(`${JSON.stringify({ ...frame, v: 1, id, kind })}\n`);
  });
}

// Every kind the plugin sends, read from its source, so a new kind cannot ship without a row here.
function pluginKinds(): Set<string> {
  const dir = path.resolve(import.meta.dir, "../../../armorhermes");
  const kinds = new Set<string>();
  for (const file of readdirSync(dir).filter((name) => name.endsWith(".py"))) {
    const text = readFileSync(path.join(dir, file), "utf8");
    for (const match of text.matchAll(/\brequest\(\s*"([a-z_]+)"/g)) kinds.add(match[1] as string);
    for (const match of text.matchAll(/ToolSpec\(\s*"[^"]+",\s*"([a-z_]+)"/g)) kinds.add(match[1] as string);
  }
  return kinds;
}

const ROWS: [string, Record<string, unknown>][] = [
    ["decide", { tool: "read_file", toolset: "", capability: "read", args: { path: "/tmp/x" }, ids, cwd: "/tmp", workspace: "/tmp" }],
    ["register_plan", { args: { goal: "g", steps: [] }, ids }],
    ["policy_read", { args: {}, ids }],
    ["trust_reanchor", { args: { updatedPlan: { goal: "g", steps: [] } }, ids }],
    ["trust_revoke", { args: {}, ids }],
    ["trust_delegate", { args: {}, ids }],
    ["command", { text: "status", ids }],
    ["banner", { ids, platform: "cli" }],
    ["backfill", { sessions: [], ids, token: "nope", final: true }],
    ["event", { event: "post_tool_call", data: {}, at: 1 }],
];

describe("protocol v1 after an update", () => {
  test("every kind the plugin sends has a row", () => {
    const tested = new Set(ROWS.map(([kind]) => kind));
    expect([...pluginKinds()].filter((kind) => !tested.has(kind))).toEqual([]);
    expect(pluginKinds().size).toBeGreaterThan(5);
  });

  test.each(ROWS)("the %s kind is answered without an error", async (kind, body) => {
    const reply = await ask(kind, body);
    expect(reply.error).toBeUndefined();
  });
});
