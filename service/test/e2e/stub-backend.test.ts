import { afterEach, describe, expect, test } from "bun:test";
import { createHmac, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { startService, type RunningService } from "../../src/service.ts";
import { memoryLog } from "../adapter/support/log.ts";
import { bundleOf } from "../adapter/support/v2.ts";

// The real service, signed in through ARMORIQ_API_KEY, against a stub ArmorIQ backend, driven over its
// socket the way the plugin drives it. Each rig picks the workspace's Tools mode.

type Mode = { enforcementMode: "shadow" | "enforce"; monitorNotices?: boolean };
type Seen = { method: string; path: string; body: unknown; headers: Headers };
type Rig = { service: RunningService; home: string; seen: Seen[]; stop(): Promise<void> };

const NO_RM = {
  schemaVersion: "armor.policy.v1",
  kind: "PolicyProfile",
  metadata: { name: "no-rm" },
  defaults: { decision: "allow" },
  statements: [{ id: "no-rm", effect: "forbid", action: { type: "tool", eq: "Bash" }, conditions: [{ field: "bash.program", op: "eq", value: "rm" }] }],
};

const rigs: Rig[] = [];
afterEach(async () => {
  for (const r of rigs.splice(0)) await r.stop();
});

async function rig(mode: Mode): Promise<Rig> {
  const seen: Seen[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const text = await req.text();
      const body = text ? JSON.parse(text) : undefined;
      seen.push({ method: req.method, path: url.pathname, body, headers: req.headers });
      const route = `${req.method} ${url.pathname}`;
      if (route === "GET /v1/policy/profiles/active") {
        return Response.json({ version: 1, policy: NO_RM, updatedBy: "dashboard", publishedAt: "2026-12-01T00:00:00.000Z", ...mode });
      }
      if (route === "GET /v1/policy/bundle") return Response.json(bundleOf([]));
      if (route === "GET /v1/mcp/servers") return Response.json({ success: true, data: [] });
      if (route === "POST /iap/sdk/token") {
        const now = Math.floor(Date.now() / 1000);
        return Response.json({
          success: true,
          plan_id: "plan-1",
          plan_hash: "hash-1",
          intent_reference: "intent-1",
          token: { signature: "sig", issued_at: now, expires_at: now + 3600 },
          policy_validation: { validated: true, allowed_tools: ["terminal"] },
        });
      }
      return Response.json({ message: `Cannot ${route}` }, { status: 404 });
    },
  });
  const url = `http://127.0.0.1:${server.port}`;
  const home = mkdtempSync(path.join(tmpdir(), "ah-e2e-"));
  mkdirSync(path.join(home, ".armoriq", "armorhermes"), { recursive: true, mode: 0o700 });
  const env = { HOME: home, ARMORIQ_BACKEND_URL: url, ARMORIQ_PROXY_URL: url, ARMORIQ_CSRG_URL: url, ARMORIQ_API_KEY: "ak_test_e2e" };
  const service = await startService({ env, log: memoryLog() });
  const r: Rig = {
    service,
    home,
    seen,
    stop: async () => {
      await service.stop();
      server.stop(true);
      rmSync(home, { recursive: true, force: true });
    },
  };
  rigs.push(r);
  await until(() => readPosture(r).signed_in === true && seen.some((s) => s.path === "/v1/policy/profiles/active"));
  return r;
}

// Signs a command the way armorhermes/client.py does; other kinds go unsigned.
function ask(r: Rig, kind: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const id = randomBytes(8).toString("hex");
  let frame = body;
  if (kind === "command") {
    const key = Buffer.from(readFileSync(r.service.paths.key, "utf8").trim(), "hex");
    const ids = (body.ids ?? {}) as { session_id?: string; conversation_id?: string };
    const fields = ["request", id, kind, String(body.text ?? ""), ids.session_id ?? "", ids.conversation_id ?? ""];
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

async function until(check: () => boolean, timeoutMs = 10_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await Bun.sleep(25);
  }
}

const readPosture = (r: Rig): { mode?: string; signed_in?: boolean } => {
  try {
    return JSON.parse(readFileSync(r.service.paths.posture, "utf8"));
  } catch {
    return {};
  }
};

const ids = { session_id: "ses_e2e", conversation_id: "ses_e2e", task_id: "", turn_id: "t1" };
const decide = (r: Rig, tool: string, args: Record<string, unknown>, callId: string) =>
  ask(r, "decide", { tool, toolset: tool === "terminal" ? "terminal" : "file", capability: "", args, ids: { ...ids, tool_call_id: callId }, cwd: r.home, workspace: r.home });
const plan = (r: Rig) => ask(r, "register_plan", { args: { goal: "list the files", steps: [{ action: "terminal", description: "list" }] }, ids });
const status = async (r: Rig) => String((await ask(r, "command", { text: "status", ids })).text ?? "");

describe("monitor mode against a stub backend (workspace in shadow)", () => {
  test("the service reports monitor mode while signed in, and calls the backend with the device key", async () => {
    const r = await rig({ enforcementMode: "shadow" });
    await until(() => readPosture(r).mode === "monitor");
    expect(await status(r)).toContain("Mode: Quiet (monitor)");
    const first = r.seen.find((s) => s.path === "/v1/policy/profiles/active")!;
    expect(first.headers.get("x-api-key")).toBe("ak_test_e2e");
    expect(first.headers.get("x-armoriq-client")).toStartWith("armorhermes/");
    expect(first.headers.get("x-armoriq-monitor-aware")).toBe("1");
  });

  test("a call the policy forbids, and one with no plan, still run", async () => {
    const r = await rig({ enforcementMode: "shadow" });
    await until(() => readPosture(r).mode === "monitor");
    const forbidden = await decide(r, "terminal", { command: "rm notes.txt" }, "c1");
    expect(forbidden.verdict).toBe("allow");
    expect(forbidden.notice ?? null).toBeNull();
    expect((await decide(r, "write_file", { path: path.join(r.home, "out.txt"), content: "x" }, "c2")).verdict).toBe("allow");
  });

  test("the audit row tells the workspace what Block mode would have done", async () => {
    const r = await rig({ enforcementMode: "shadow" });
    await until(() => readPosture(r).mode === "monitor");
    expect((await decide(r, "terminal", { command: "rm notes.txt" }, "c9")).verdict).toBe("allow");
    await ask(r, "event", {
      event: "post_tool_call",
      at: Date.now() / 1000,
      data: { ...ids, tool_call_id: "c9", tool_name: "terminal", args: { command: "rm notes.txt" }, result: "", status: "ok", duration_ms: 3 },
    });
    const rows = () => r.seen.filter((s) => s.path === "/iap/audit/batch").flatMap((s) => (s.body as { rows: Record<string, unknown>[] }).rows);
    await until(() => rows().some((row) => row.would_be === "block"), 15_000);
    expect(rows().find((row) => row.would_be === "block")).toMatchObject({ would_be: "block", would_be_code: "policy_forbid" });
  }, 20_000);

  test("self-protection still blocks in monitor mode", async () => {
    const r = await rig({ enforcementMode: "shadow" });
    await until(() => readPosture(r).mode === "monitor");
    const v = await decide(r, "write_file", { path: path.join(r.home, ".armoriq", "credentials.json"), content: "{}" }, "c3");
    expect(v.verdict).toBe("deny");
  });

  test("Show in chat adds a notice naming what Block mode would have stopped", async () => {
    const r = await rig({ enforcementMode: "shadow", monitorNotices: true });
    await until(() => readPosture(r).mode === "monitor");
    expect(await status(r)).toContain("Show in chat");
    const v = await decide(r, "terminal", { command: "rm notes.txt" }, "c4");
    expect(v.verdict).toBe("allow");
    expect(String(v.notice ?? "")).toContain("no-rm");
  });
});

describe("enforce mode against a stub backend", () => {
  test("a change with no plan is blocked", async () => {
    const r = await rig({ enforcementMode: "enforce" });
    await until(() => readPosture(r).mode === "enforce");
    const v = await decide(r, "terminal", { command: "ls" }, "c5");
    expect(v.verdict).toBe("deny");
    expect(String(v.message)).toContain("intent_plan_missing");
  });

  test("a registered plan mints a token, then in-plan calls run and others are blocked", async () => {
    const r = await rig({ enforcementMode: "enforce" });
    await until(() => readPosture(r).mode === "enforce");
    const registered = await plan(r);
    expect(registered.ok).toBe(true);
    expect(r.seen.some((s) => s.method === "POST" && s.path === "/iap/sdk/token")).toBe(true);
    expect((await decide(r, "terminal", { command: "ls" }, "c6")).verdict).toBe("allow");
    const drift = await decide(r, "write_file", { path: path.join(r.home, "out.txt"), content: "x" }, "c7");
    expect(drift.verdict).toBe("deny");
    expect(String(drift.message)).toContain("intent_drift");
    const forbidden = await decide(r, "terminal", { command: "rm notes.txt" }, "c8");
    expect(forbidden.verdict).toBe("deny");
    expect(String(forbidden.message)).toContain("policy_forbid");
  });

  test("a signed-in decision in Block mode stays within the gate's budget", async () => {
    const r = await rig({ enforcementMode: "enforce" });
    await until(() => readPosture(r).mode === "enforce");
    expect((await plan(r)).ok).toBe(true);
    for (let i = 0; i < 30; i++) await decide(r, "terminal", { command: "ls" }, `w${i}`);
    const times: number[] = [];
    for (let i = 0; i < 200; i++) {
      const started = performance.now();
      const v = await decide(r, "terminal", { command: "ls" }, `l${i}`);
      times.push(performance.now() - started);
      expect(v.verdict).toBe("allow");
    }
    times.sort((a, b) => a - b);
    const p95 = times[Math.ceil(0.95 * times.length) - 1]!;
    console.log(`signed-in Block-mode decision: p95 ${p95.toFixed(2)} ms`);
    expect(p95).toBeLessThan(5);
  }, 60_000);
});
