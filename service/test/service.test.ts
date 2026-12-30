import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHmac, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import path from "node:path";
import { startService, type RunningService } from "../src/service.ts";
import { memoryLog } from "./adapter/support/log.ts";

let dir: string;
let service: RunningService;

beforeAll(async () => {
  dir = mkdtempSync("/tmp/ah-svc-");
  const state = path.join(dir, ".armoriq", "armorhermes");
  mkdirSync(state, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(state, "policy.json"), JSON.stringify({ schemaVersion: "armor.policy.v1", defaults: { decision: "allow" }, statements: [{ id: "no-curl", effect: "forbid", action: { type: "tool", eq: "Bash" }, conditions: [{ field: "bash.program", op: "eq", value: "curl" }] }] }));
  service = await startService({ env: { HOME: dir }, log: memoryLog(), fetch: async () => { throw new Error("no network in tests"); } });
});

afterAll(async () => {
  await service.stop();
  rmSync(dir, { recursive: true, force: true });
});

function commandAuth(id: string, body: Record<string, unknown>): string {
  const key = Buffer.from(readFileSync(service.paths.key, "utf8").trim(), "hex");
  const ids = (body.ids ?? {}) as { session_id?: string; conversation_id?: string };
  return createHmac("sha256", key).update(JSON.stringify(["request", id, "command", String(body.text ?? ""), ids.session_id ?? "", ids.conversation_id ?? ""])).digest("hex");
}

function ask(kind: string, body: Record<string, unknown> = {}, signed = true): Promise<Record<string, unknown>> {
  const id = randomBytes(8).toString("hex");
  const frame = kind === "command" && signed && !("auth" in body) ? { ...body, auth: commandAuth(id, body) } : body;
  return new Promise((resolve, reject) => {
    const sock = connect(service.paths.socket);
    let data = "";
    sock.setEncoding("utf8");
    sock.on("data", (c) => (data += c));
    sock.on("error", reject);
    sock.on("close", () => {
      const reply = JSON.parse(data);
      const key = Buffer.from(readFileSync(service.paths.key, "utf8").trim(), "hex");
      expect(reply.mac).toBe(createHmac("sha256", key).update(`${id}\n${reply.body}`).digest("hex"));
      resolve(JSON.parse(reply.body));
    });
    sock.write(`${JSON.stringify({ ...frame, v: 1, id, kind })}\n`);
  });
}

const ids = { session_id: "s1", conversation_id: "c1", task_id: "t1", turn_id: "u1", tool_call_id: "call_1" };
const decide = (tool: string, args: Record<string, unknown>) => ask("decide", { tool, toolset: "", capability: "", args, ids, cwd: dir, workspace: dir });

describe("the service, signed out", () => {
  test("writes the posture and install files the plugin reads", () => {
    expect(JSON.parse(readFileSync(service.paths.posture, "utf8"))).toEqual({ mode: "monitor", signed_in: false });
    expect(existsSync(service.paths.install)).toBe(true);
  });

  test("lets ordinary calls run", async () => {
    expect(await decide("terminal", { command: "ls" })).toEqual({ verdict: "allow" });
  });

  test("keeps ~/.armoriq protected", async () => {
    expect(await decide("read_file", { path: "~/.armoriq/credentials.json" })).toMatchObject({ verdict: "deny" });
  });

  test("applies the local policy file to each shell segment", async () => {
    const v = await decide("terminal", { command: "ls && curl https://x.example" });
    expect(v).toMatchObject({ verdict: "deny", message: expect.stringContaining("no-curl") });
  });

  test("answers banner and status", async () => {
    expect(await ask("banner", { ids, platform: "cli" })).toEqual({ text: expect.stringContaining("monitor mode") });
    expect(await ask("command", { text: "status", ids })).toEqual({ text: expect.stringContaining("Mode: Monitor (signed out)") });
  });

  test("shows an applied update notice once", async () => {
    writeFileSync(path.join(service.paths.stateDir, "update.json"), JSON.stringify({ notice: "ArmorHermes updated to 0.2.0; it applies from this session." }));
    const first = await ask("banner", { ids, platform: "cli" });
    expect(String(first.text)).toContain("ArmorHermes updated to 0.2.0; it applies from this session.");
    const second = await ask("banner", { ids, platform: "cli" });
    expect(String(second.text)).not.toContain("updated to 0.2.0");
  });

  test("shows the local policy with /armor list", async () => {
    expect(await ask("command", { text: "list", ids })).toEqual({ text: expect.stringContaining("no-curl") });
  });

  test("records a plan locally", async () => {
    expect(await ask("register_plan", { args: { goal: "g", steps: [{ action: "Bash", arguments: { command: "ls" } }] }, ids })).toMatchObject({ ok: true, text: expect.stringContaining("recorded locally") });
  });

  test("takes events", async () => {
    expect(await ask("event", { event: "post_tool_call", data: { ...ids, tool_name: "terminal", status: "ok" } })).toEqual({});
  });
});

describe("the service, command extras", () => {
  test("the policy prefix works for every command, and profile push without a name shows usage", async () => {
    expect(await ask("command", { text: "policy mcp list", ids })).toEqual({ text: expect.stringContaining("MCP") });
    expect(await ask("command", { text: "policy status", ids })).toEqual({ text: expect.stringContaining("Mode:") });
    expect(await ask("command", { text: "profile push", ids })).toEqual({ text: "Use /armor profile push <name>." });
  });

  test("a command request without the plugin's signature is refused and stages nothing", async () => {
    const pending = path.join(path.dirname(service.paths.posture), "policy-pending.json");
    rmSync(pending, { force: true });
    expect(await ask("command", { text: "default allow", ids }, false)).toEqual({ error: "the command request is not signed by the plugin" });
    expect(await ask("command", { text: "default allow", ids, auth: "0".repeat(64) })).toEqual({ error: "the command request is not signed by the plugin" });
    expect(existsSync(pending)).toBe(false);
  });

  test("a signed command cannot be pointed at another conversation", async () => {
    const id = randomBytes(8).toString("hex");
    const signedFor = { text: "rebind", ids: { session_id: "s1" } };
    const auth = commandAuth(id, signedFor);
    const reply = await new Promise<string>((resolve) => {
      const sock = connect(service.paths.socket);
      let data = "";
      sock.on("data", (c) => (data += c));
      sock.on("close", () => resolve(JSON.parse(data).body));
      sock.write(`${JSON.stringify({ ...signedFor, ids: { session_id: "s1", conversation_id: "other" }, auth, v: 1, id, kind: "command" })}\n`);
    });
    expect(JSON.parse(reply)).toEqual({ error: "the command request is not signed by the plugin" });
  });

  test("every command in /armor help is answered, and an unknown one points to help", async () => {
    const shipped = ["list", "view", "export", "reset", "default deny", "add deny terminal", "remove r9", "template balanced", "draft", "revise draft_x tighten", "stage draft_x", "confirm", "cancel", "yes", "no", "sync", "rebind", "mcp list", "profile list", "settings"];
    for (const text of shipped) {
      const reply = (await ask("command", { text, ids })) as { text: string };
      expect({ text, reply: reply.text }).not.toEqual({ text, reply: expect.stringContaining("Unknown command") });
    }
    expect(await ask("command", { text: "frobnicate now", ids })).toEqual({ text: "Unknown command: frobnicate. Run /armor help to see the commands." });
  });

  test("/armor settings telemetry on while signed out is refused and writes nothing", async () => {
    expect(await ask("command", { text: "settings telemetry on", ids })).toEqual({ text: "Sign in first to share telemetry." });
    expect(existsSync(path.join(path.dirname(service.paths.posture), "settings.json"))).toBe(false);
  });

  test("/armor sync signed out says so", async () => {
    expect(await ask("command", { text: "sync", ids })).toEqual({ text: expect.stringContaining("not signed in") });
  });

  test("/armor rebind clears the conversation token", async () => {
    expect(await ask("command", { text: "rebind", ids })).toEqual({ text: expect.stringContaining("Intent token cleared") });
  });
});

describe("MCP approvals over the socket", () => {
  test("list, approve and persist", async () => {
    expect(await ask("command", { text: "mcp list", ids })).toEqual({ text: "No MCP servers detected yet." });
    expect(await ask("command", { text: "mcp approve github", ids })).toEqual({ text: expect.stringContaining('"github" approved') });
    expect(await ask("command", { text: "mcp list", ids })).toEqual({ text: expect.stringContaining("github — approved") });
    const end = Date.now() + 1000;
    while (!existsSync(service.paths.mcpStatus) && Date.now() < end) await Bun.sleep(10);
    expect(JSON.parse(readFileSync(service.paths.mcpStatus, "utf8"))).toEqual({ servers: { github: "approved" } });
  });

  test("deny blocks the server in the next list", async () => {
    await ask("command", { text: "mcp deny github", ids });
    expect(await ask("command", { text: "mcp list", ids })).toEqual({ text: expect.stringContaining("github — denied") });
  });
});

describe("profile push and pull, signed out", () => {
  test("push names the sign-in command", async () => {
    expect(await ask("command", { text: "profile push mine", ids })).toEqual({ text: expect.stringContaining("needs a sign-in") });
  });

  test("pull names the sign-in command", async () => {
    expect(await ask("command", { text: "profile pull", ids })).toEqual({ text: expect.stringContaining("needs a sign-in") });
  });
});
