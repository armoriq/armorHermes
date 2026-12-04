// Decision 6: after the service updates, an old plugin may still talk to it until the next Hermes
// session. The service keeps protocol v1 and every request kind the previous release sends.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHmac, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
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

describe("protocol v1 after an update", () => {
  test.each([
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
  ])("the %s kind is still handled", async (kind, body) => {
    const reply = await ask(kind, body);
    expect(reply.error).not.toBe("unknown request kind");
  });
});
