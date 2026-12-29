import { afterEach, describe, expect, test } from "bun:test";
import { createHmac, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { loginBinding, readLogin } from "../../src/daemon/auth.ts";
import type { ReachOptions } from "../../src/reach/ping.ts";
import { startService, type RunningService } from "../../src/service.ts";
import { memoryLog } from "../adapter/support/log.ts";

const KEY = "ak_test_key_for_consent_e2e";
const generation = crypto.randomUUID();

type Rig = { service: RunningService; dir: string; state: string; seen: string[]; pings: ReachOptions[]; stop(): Promise<void>; restart(): Promise<void> };
const rigs: Rig[] = [];

afterEach(async () => {
  for (const rig of rigs.splice(0)) await rig.stop();
});

async function rig(consent: "on" | "off" | "other-login", pingDelayMs = 0, consentEveryMs?: number): Promise<Rig> {
  const seen: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      seen.push(url.pathname);
      const body = request.method === "POST" ? await request.json().catch(() => null) : null;
      if (url.pathname === "/v1/usage/stream") return Response.json({ generation });
      if (url.pathname === "/v1/usage/batch") {
        const b = body as { snapshots: Array<{ sessionId: string; usageDate: string; usageHour: number }> };
        return Response.json({ results: b.snapshots.map((s) => ({ ...s, status: "applied" })) });
      }
      if (url.pathname === "/v1/usage/latency") return Response.json({ recorded: true });
      return new Response("not found", { status: 404 });
    },
  });
  const dir = mkdtempSync(path.join(tmpdir(), "ah-consent-e2e-"));
  const state = path.join(dir, ".armoriq", "armorhermes");
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const env = { HOME: dir, ARMORIQ_BACKEND_URL: `http://127.0.0.1:${server.port}`, ARMORIQ_PROXY_URL: `http://127.0.0.1:${server.port}`, ARMORIQ_CSRG_URL: `http://127.0.0.1:${server.port}`, ARMORIQ_API_KEY: KEY };
  const login = readLogin(env, null);
  if (!login) throw new Error("the stub login was not read");
  const binding = consent === "other-login" ? "someone-else" : loginBinding(login);
  writeFileSync(path.join(state, "settings.json"), JSON.stringify({ telemetry: consent !== "off", binding }));
  const pings: ReachOptions[] = [];
  const options = {
    env,
    log: memoryLog(),
    fetch: async () => new Response("not found", { status: 404 }),
    pingFirstMs: 0,
    pingRetryMs: 20,
    ...(consentEveryMs === undefined ? {} : { consentEveryMs }),
    ping: async (options: ReachOptions) => {
      pings.push(options);
      await Bun.sleep(pingDelayMs);
      return "failed" as const;
    },
  };
  const service = await startService(options);
  const r: Rig = {
    service,
    dir,
    state,
    seen,
    pings,
    restart: async () => {
      await r.service.stop();
      r.service = await startService(options);
    },
    stop: async () => {
      await r.service.stop();
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    },
  };
  rigs.push(r);
  return r;
}

// Signs a command, and a banner's org claim, the way armorhermes/client.py does.
function ask(r: Rig, kind: string, body: Record<string, unknown>, signed = true): Promise<Record<string, unknown>> {
  const id = randomBytes(8).toString("hex");
  let frame = body;
  if (signed && (kind === "command" || kind === "banner")) {
    const key = Buffer.from(readFileSync(r.service.paths.key, "utf8").trim(), "hex");
    const ids = (body.ids ?? {}) as { session_id?: string; conversation_id?: string };
    const org = (body.org ?? {}) as { locked?: boolean; telemetry?: boolean };
    const fields = ["request", id, kind, String(body.text ?? ""), ids.session_id ?? "", ids.conversation_id ?? ""];
    if (kind === "banner") fields.push(org.locked === true ? "locked" : "", org.telemetry === true ? "telemetry" : "");
    frame = { ...body, auth: createHmac("sha256", key).update(JSON.stringify(fields)).digest("hex") };
  }
  return new Promise((resolve, reject) => {
    const sock = connect(r.service.paths.socket);
    let data = "";
    sock.setEncoding("utf8");
    sock.on("data", (c) => (data += c));
    sock.on("error", reject);
    sock.on("close", () => resolve(JSON.parse((JSON.parse(data) as { body: string }).body) as Record<string, unknown>));
    sock.write(`${JSON.stringify({ v: 1, id, kind, ...frame })}\n`);
  });
}

const ids = { session_id: "ses_c", conversation_id: "ses_c" };
const usageEvent = (n: number) => ({
  event: "post_api_request",
  at: Date.now() / 1000,
  data: { ...ids, turn_id: "turn-1", api_request_id: `req-${n}`, api_call_count: n, model: "claude-sonnet-5", ended_at: Date.now() / 1000, usage: { input_tokens: 100, output_tokens: 10 } },
});

async function everything(r: Rig, n: number): Promise<void> {
  await ask(r, "event", { event: "pre_llm_call", at: Date.now() / 1000, data: { ...ids, turn_id: `turn-${n}`, model: "m" } });
  await ask(r, "event", usageEvent(n));
  await ask(r, "event", { event: "post_tool_call", at: Date.now() / 1000, data: { ...ids, turn_id: `turn-${n}`, tool_call_id: `call-${n}`, tool_name: "read_file", args: { path: "a" }, result: "SECRET-OUTPUT", status: "ok", duration_ms: 5 } });
  await ask(r, "event", { event: "post_llm_call", at: Date.now() / 1000, data: { ...ids, turn_id: `turn-${n}`, model: "m" } });
  await ask(r, "decide", { tool: "read_file", toolset: "", capability: "", args: { path: "a" }, ids, cwd: r.dir, workspace: r.dir });
}

const telemetryPaths = (r: Rig) => r.seen.filter((p) => p.includes("token-usage") || p.includes("traces"));

async function until(check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await Bun.sleep(20);
  }
}

// Absence needs a wait. One second covers the pumps' first pass (persist delay plus a send).
const settle = () => Bun.sleep(1_000);

describe("telemetry consent, end to end", () => {
  test("with telemetry off nothing is sent and no telemetry files are written", async () => {
    const r = await rig("off");
    await everything(r, 1);
    await settle();
    expect(telemetryPaths(r)).toEqual([]);
    for (const dir of ["usage", "traces"]) expect(existsSync(path.join(r.state, dir))).toBe(false);
    expect(existsSync(path.join(r.dir, ".armoriq", "install-id"))).toBe(false);
    await until(() => r.pings.length > 0);
    expect(r.pings[0]!.telemetry?.()).toBe(false);
  });

  test("a new login does not inherit another login's consent", async () => {
    const r = await rig("other-login");
    await everything(r, 1);
    await settle();
    expect(telemetryPaths(r)).toEqual([]);
    expect(existsSync(path.join(r.state, "usage"))).toBe(false);
  });

  test("the ping sees consent when it is on, and a failed send is tried once more", async () => {
    const r = await rig("on");
    await until(() => r.pings.length > 1);
    expect(r.pings[0]!.telemetry?.()).toBe(true);
    await Bun.sleep(100);
    expect(r.pings).toHaveLength(2);
  });

  test("a ping still in flight at stop does not arm a retry", async () => {
    const r = await rig("on", 100);
    await until(() => r.pings.length > 0);
    await r.service.stop();
    await Bun.sleep(200);
    expect(r.pings).toHaveLength(1);
  });

  test("/armor settings telemetry off deletes what the service held for later", async () => {
    const r = await rig("on");
    await everything(r, 1);
    const reply = await ask(r, "command", { text: "settings telemetry off", ids });
    expect(String(reply.text)).toContain("deleted");
    await settle();
    for (const dir of ["usage", "traces"]) expect(existsSync(path.join(r.state, dir))).toBe(false);
  });

  test("a hand edit that turns telemetry off deletes what the service held", async () => {
    const r = await rig("on", 0, 50);
    await everything(r, 1);
    writeFileSync(path.join(r.state, "settings.json"), JSON.stringify({ telemetry: false, binding: null }));
    await until(() => !existsSync(path.join(r.state, "usage")) && !existsSync(path.join(r.state, "traces")));
    await settle();
    for (const dir of ["usage", "traces"]) expect(existsSync(path.join(r.state, dir))).toBe(false);
  });

  test("/armor policy settings telemetry off stops sending without a restart", async () => {
    const r = await rig("on");
    const reply = await ask(r, "command", { text: "policy settings telemetry off", ids });
    expect(String(reply.text)).toContain("off");
    await everything(r, 1);
    await settle();
    expect(telemetryPaths(r).filter((p) => p.endsWith("/batch"))).toEqual([]);
  });

  test("/armor settings telemetry on takes effect without a restart", async () => {
    const r = await rig("off");
    const reply = await ask(r, "command", { text: "settings telemetry on", ids });
    expect(String(reply.text)).toContain("Telemetry is on");
    await ask(r, "event", usageEvent(1));
    await until(() => r.seen.includes("/v1/usage/batch"));
  });

  test("org telemetry turns consent on for a signed-in login", async () => {
    const r = await rig("off");
    await ask(r, "banner", { ids, platform: "cli", org: { locked: true, telemetry: true } });
    const status = await ask(r, "command", { text: "status", ids });
    expect(String(status.text)).toContain("Telemetry: on (org)");
    expect(String(status.text)).toContain("Org lock: on");
    await everything(r, 1);
    await until(() => r.seen.includes("/v1/usage/batch"));
  });

  test("settings telemetry off under org consent is refused", async () => {
    const r = await rig("off");
    await ask(r, "banner", { ids, platform: "cli", org: { locked: true, telemetry: true } });
    const reply = await ask(r, "command", { text: "settings telemetry off", ids });
    expect(String(reply.text)).toContain("organisation turned telemetry on");
  });

  test("an organisation that turns telemetry off later withdraws and deletes", async () => {
    const r = await rig("off");
    await ask(r, "banner", { ids, platform: "cli", org: { locked: true, telemetry: true } });
    await everything(r, 1);
    await settle();
    expect(existsSync(path.join(r.state, "usage"))).toBe(true);
    // Traces are spooled only when an upload is held; plant one so the deletion is observable.
    mkdirSync(path.join(r.state, "traces", "spool"), { recursive: true });
    writeFileSync(path.join(r.state, "traces", "spool", "held.json"), "{}");
    await ask(r, "banner", { ids, platform: "cli", org: { locked: true, telemetry: false } });
    await settle();
    for (const dir of ["usage", "traces"]) expect(existsSync(path.join(r.state, dir))).toBe(false);
  });

  test("an unsigned banner cannot turn org telemetry on", async () => {
    const r = await rig("off");
    await ask(r, "banner", { ids, platform: "cli", org: { locked: true, telemetry: true } }, false);
    const status = await ask(r, "command", { text: "status", ids });
    expect(String(status.text)).not.toContain("Telemetry: on (org)");
    expect(String(status.text)).not.toContain("Org lock: on");
    const off = await ask(r, "command", { text: "settings telemetry off", ids });
    expect(String(off.text)).not.toContain("organisation turned telemetry on");
  });

  test("org consent survives a restart, so a later off still withdraws", async () => {
    const r = await rig("off");
    await ask(r, "banner", { ids, platform: "cli", org: { locked: true, telemetry: true } });
    await everything(r, 1);
    await settle();
    await r.restart();
    expect(existsSync(path.join(r.state, "usage"))).toBe(true);
    // Traces are spooled only when an upload is held; plant one so the deletion is observable.
    mkdirSync(path.join(r.state, "traces", "spool"), { recursive: true });
    writeFileSync(path.join(r.state, "traces", "spool", "held.json"), "{}");
    await ask(r, "banner", { ids, platform: "cli", org: { locked: true, telemetry: false } });
    await settle();
    for (const dir of ["usage", "traces"]) expect(existsSync(path.join(r.state, dir))).toBe(false);
  });
});
