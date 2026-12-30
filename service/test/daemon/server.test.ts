import { afterEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { connect } from "node:net";
import path from "node:path";
import { resolvePaths, type Paths } from "../../src/paths.ts";
import { AlreadyRunning, IDLE_MS, MAX_CONNECTIONS, requestMac, startServer, type Handlers, type RunningServer } from "../../src/daemon/server.ts";
import { loadOrCreateKey, writePosture } from "../../src/daemon/state.ts";
import { memoryLog } from "../adapter/support/log.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

function home(): Paths {
  const dir = mkdtempSync("/tmp/ah-srv-");
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return resolvePaths({ HOME: dir });
}

async function start(paths: Paths, handlers: Handlers = { decide: async () => ({ verdict: "allow" }) }): Promise<RunningServer> {
  const server = await startServer({ paths, handlers, log: memoryLog(), version: "0.1.0-test" });
  cleanups.push(() => server.stop());
  return server;
}

function send(socketPath: string, line: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = connect(socketPath);
    let data = "";
    sock.setEncoding("utf8");
    sock.on("data", (c) => (data += c));
    sock.on("end", () => resolve(data));
    sock.on("close", () => resolve(data));
    sock.on("error", reject);
    sock.write(line);
  });
}

const request = (kind: string, body: Record<string, unknown> = {}, id = "a1b2c3") => `${JSON.stringify({ ...body, v: 1, id, kind })}\n`;

describe("socket server", () => {
  test("answers with a body signed over the request id", async () => {
    const paths = home();
    await start(paths);
    const reply = JSON.parse(await send(paths.socket, request("decide", { tool: "terminal" })));
    expect(reply).toMatchObject({ v: 1, id: "a1b2c3" });
    expect(JSON.parse(reply.body)).toEqual({ verdict: "allow" });
    const key = Buffer.from(readFileSync(paths.key, "utf8").trim(), "hex");
    expect(reply.mac).toBe(createHmac("sha256", key).update(`a1b2c3\n${reply.body}`).digest("hex"));
  });

  test("passes the request body to the handler for its kind", async () => {
    const paths = home();
    const seen: unknown[] = [];
    await start(paths, { decide: async (body) => (seen.push(body), { verdict: "deny", message: "no" }) });
    await send(paths.socket, request("decide", { tool: "terminal", args: { command: "ls" } }));
    expect(seen[0]).toMatchObject({ tool: "terminal", args: { command: "ls" }, kind: "decide" });
  });

  test("an unknown kind or a failing handler answers an error body", async () => {
    const paths = home();
    await start(paths, { decide: async () => { throw new Error("boom"); } });
    expect(JSON.parse(JSON.parse(await send(paths.socket, request("nope"))).body)).toEqual({ error: "unknown request kind" });
    expect(JSON.parse(JSON.parse(await send(paths.socket, request("decide"))).body)).toEqual({ error: "the service could not answer" });
  });

  test.each([["not json\n"], [`${JSON.stringify({ v: 2, id: "a1", kind: "decide" })}\n`], [`${JSON.stringify({ v: 1, kind: "decide" })}\n`]])("a malformed request gets no reply: %s", async (line) => {
    const paths = home();
    await start(paths);
    expect(await send(paths.socket, line)).toBe("");
  });

  test("an oversized request is dropped", async () => {
    const paths = home();
    await start(paths);
    expect(await send(paths.socket, "x".repeat(1_100_000))).toBe("");
  });

  test("the socket and its directory are owner-only", async () => {
    const paths = home();
    await start(paths);
    expect(statSync(paths.socket).mode & 0o077).toBe(0);
    expect(statSync(path.dirname(paths.socket)).mode & 0o077).toBe(0);
  });

  test("a second service on the same state is refused", async () => {
    const paths = home();
    await start(paths);
    await expect(startServer({ paths, handlers: {}, log: memoryLog(), version: "x" })).rejects.toBeInstanceOf(AlreadyRunning);
  });

  test("stop removes the socket", async () => {
    const paths = home();
    const server = await start(paths);
    await server.stop();
    expect(existsSync(paths.socket)).toBe(false);
  });

  test("writes install.json once, owner-only", async () => {
    const paths = home();
    await start(paths);
    expect(JSON.parse(readFileSync(paths.install, "utf8"))).toMatchObject({ product: "armorhermes", version: "0.1.0-test" });
    expect(statSync(paths.install).mode & 0o077).toBe(0);
  });
});

describe("state files", () => {
  test("the key is 32 random bytes, owner-only, and kept across restarts", () => {
    const paths = home();
    const a = loadOrCreateKey(paths);
    expect(a).toHaveLength(32);
    expect(statSync(paths.key).mode & 0o777).toBe(0o600);
    expect(loadOrCreateKey(paths).equals(a)).toBe(true);
  });

  test("a key that others can read is replaced", () => {
    const paths = home();
    const a = loadOrCreateKey(paths);
    require("node:fs").chmodSync(paths.key, 0o644);
    expect(loadOrCreateKey(paths).equals(a)).toBe(false);
    expect(statSync(paths.key).mode & 0o777).toBe(0o600);
  });

  test("posture is written atomically, owner-only", () => {
    const paths = home();
    writePosture(paths, { mode: "enforce", signed_in: true });
    expect(JSON.parse(readFileSync(paths.posture, "utf8"))).toEqual({ mode: "enforce", signed_in: true });
    expect(statSync(paths.posture).mode & 0o077).toBe(0);
  });
});

describe("socket limits", () => {
  test("a connection that never sends a full line is closed after the idle timeout", async () => {
    const paths = home();
    await start(paths);
    const sock = connect(paths.socket);
    sock.write("{");
    const closedAt = await new Promise<number>((resolve) => sock.on("close", () => resolve(Date.now())));
    expect(closedAt).toBeGreaterThan(0);
    expect(IDLE_MS).toBeLessThanOrEqual(10_000);
  }, 15_000);

  test("connections past the cap are refused while others still get answers", async () => {
    const paths = home();
    await start(paths);
    const held = Array.from({ length: MAX_CONNECTIONS }, () => connect(paths.socket));
    await Bun.sleep(100);
    expect(await send(paths.socket, request("decide"))).toBe("");
    for (const s of held) s.destroy();
    await Bun.sleep(100);
    expect(JSON.parse(await send(paths.socket, request("decide"))).id).toBe("a1b2c3");
  });
});

describe("the banner's org MAC", () => {
  // Golden values from armorhermes/client.py _request_mac with the same inputs.
  const key = Buffer.from("11".repeat(32), "hex");
  test("matches the plugin's MAC for the org claim", () => {
    expect(requestMac(key, "req-1", "banner", { ids: { session_id: "s1", conversation_id: "c1" }, org: { locked: true, telemetry: true } })).toBe(
      "cb37bc994528e333c3a865e3cf81e7459a2bc463b85c748a03622c6dbac28c75",
    );
    expect(requestMac(key, "req-1", "banner", { ids: { session_id: "s1" }, org: { locked: false, telemetry: true } })).toBe(
      "a7df72d338088396a2df940133667c01ecea3a294c9fe0f30c1f5b3048c9d057",
    );
    expect(requestMac(key, "r", "event", { event: "e", data: { session_id: "s1", request_sha256: "ab" } })).toBe(createHmac("sha256", key).update('["request","r","event","","","","e","s1","","ab"]').digest("hex"));
  });
});
