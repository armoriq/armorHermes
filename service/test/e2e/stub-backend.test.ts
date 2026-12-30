import { afterEach, describe, expect, test } from "bun:test";
import { saveLoginProfile } from "@armoriq/sdk";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { startService, type RunningService } from "../../src/service.ts";
import { requestMac } from "../../src/daemon/server.ts";
import { memoryLog } from "../adapter/support/log.ts";
import { APPROVAL, bundleOf, doc, entry, AGENT } from "../adapter/support/v2.ts";
import { sandboxHome } from "../daemon/sandbox.ts";

// The real service, signed in through ARMORIQ_API_KEY, against a stub ArmorIQ backend, driven over its
// socket the way the plugin drives it. Each rig picks the workspace's Tools mode. The stub is the login
// origin, the proxy and CSRG at once (ARMORIQ_PROXY_URL and ARMORIQ_CSRG_URL name it), answers only the
// /v1/* routes the SDK calls, and answers 404 for the paths of the old backend.

type Mode = { enforcementMode: "shadow" | "enforce"; monitorNotices?: boolean };
type Seen = { method: string; path: string; query: Record<string, string>; body: unknown; headers: Headers };
type Reply = { status?: number; body: unknown };
type RigOptions = {
  bundle?: unknown;
  // Answers POST /v1/check; the default allows.
  check?: (body: Record<string, unknown>, key: string) => Reply;
  // The installer's config.json, in place of the ARMORIQ_PROXY_URL and ARMORIQ_CSRG_URL in the environment;
  // `envBackend` still names the stub as the backend.
  config?: (stub: string) => Record<string, unknown>;
  envBackend?: boolean;
  // Do not wait for the first policy pull (a rig that must reach nothing).
  idle?: boolean;
  // Holds each mint this long before it answers.
  mintDelayMs?: number;
  // Answers a mint with this key as an expired sign-in.
  expiredKey?: string;
  // Answers POST /v1/audit; null accepts the rows.
  audit?: (key: string) => Promise<Reply | null>;
  // Signs in through the credentials file instead of ARMORIQ_API_KEY, so a later login can replace it.
  signIn?: (backend: string) => void;
};
type Rig = { service: RunningService; home: string; url: string; seen: Seen[]; stop(): Promise<void> };

const NO_RM = {
  schemaVersion: "armor.policy.v1",
  kind: "PolicyProfile",
  metadata: { name: "no-rm" },
  defaults: { decision: "allow" },
  statements: [{ id: "no-rm", effect: "forbid", action: { type: "tool", eq: "Bash" }, conditions: [{ field: "bash.program", op: "eq", value: "rm" }] }],
};

const rigs: Rig[] = [];
afterEach(async () => {
  for (const r of rigs.splice(0)) {
    try {
      // Every ArmorIQ request goes through the SDK's transport, and none to a path of the old backend.
      expect(r.seen.filter((s) => s.path !== "/install-pings" && !s.headers.get("x-armoriq-transport")?.startsWith("sdk/"))).toEqual([]);
      expect(r.seen.filter((s) => s.path !== "/install-pings" && !s.path.startsWith("/v1/")).map((s) => s.path)).toEqual([]);
    } finally {
      await r.stop();
    }
  }
});

async function rig(mode: Mode, options: RigOptions = {}): Promise<Rig> {
  const seen: Seen[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const text = await req.text();
      const body = text ? JSON.parse(text) : undefined;
      seen.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body, headers: req.headers });
      const route = `${req.method} ${url.pathname}`;
      const key = req.headers.get("x-api-key") ?? "";
      if (route === "GET /v1/policy/profiles/active") {
        return Response.json({ version: 1, policy: NO_RM, updatedBy: "dashboard", publishedAt: "2026-12-01T00:00:00.000Z", ...mode });
      }
      if (route === "GET /v1/policy/bundle") return Response.json(options.bundle ?? bundleOf([]), { headers: { ETag: '"e1"' } });
      if (route === "GET /v1/mcp/servers") return Response.json({ success: true, data: [] });
      if (route === "POST /v1/account/key") return Response.json({ valid: true });
      if (route === "POST /v1/tokens") {
        if (options.mintDelayMs) await Bun.sleep(options.mintDelayMs);
        if (key === options.expiredKey) return Response.json({ error: "relogin_required" }, { status: 403 });
        return Response.json({
          success: true,
          jwt_token: `jwt-for-${key}`,
          plan_id: `plan-for-${key}`,
          plan_hash: "hash-1",
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
          policy_validation: { validated: true, allowed_tools: ["terminal"] },
        });
      }
      if (route === "POST /v1/audit") {
        const reply = await options.audit?.(key);
        return Response.json(reply?.body ?? { written: (body as { rows: unknown[] }).rows.length, failures: [] }, { status: reply?.status ?? 200 });
      }
      if (route === "POST /v1/trust/revoke") return Response.json({ success: true });
      if (route === "POST /v1/check") {
        const reply = options.check?.(body as Record<string, unknown>, key) ?? { body: { allowed: true, enforcementAction: "allow", reason: "allowed" } };
        return Response.json(reply.body, { status: reply.status ?? 200 });
      }
      return Response.json({ message: `Cannot ${route}` }, { status: 404 });
    },
  });
  const url = `http://127.0.0.1:${server.port}`;
  const home = mkdtempSync(path.join(tmpdir(), "ah-e2e-"));
  mkdirSync(path.join(home, ".armoriq", "armorhermes"), { recursive: true, mode: 0o700 });
  const urls = options.config ? (options.envBackend ? { ARMORIQ_BACKEND_URL: url } : {}) : { ARMORIQ_BACKEND_URL: url, ARMORIQ_PROXY_URL: url, ARMORIQ_CSRG_URL: url };
  if (options.config) writeFileSync(path.join(home, ".armoriq", "armorhermes", "config.json"), JSON.stringify(options.config(url)));
  const env = { HOME: home, ...urls, ...(options.signIn ? {} : { ARMORIQ_API_KEY: "ak_test_e2e" }) };
  options.signIn?.(url);
  const service = await startService({ env, log: memoryLog() });
  const r: Rig = {
    service,
    home,
    url,
    seen,
    stop: async () => {
      await service.stop();
      server.stop(true);
      rmSync(home, { recursive: true, force: true });
    },
  };
  rigs.push(r);
  await until(() => readPosture(r).signed_in === true && (options.idle || seen.some((s) => s.path === "/v1/policy/profiles/active")));
  return r;
}

// Signs a command the way armorhermes/client.py does; other kinds go unsigned.
function ask(r: Rig, kind: string, body: Record<string, unknown>, signed = true): Promise<Record<string, unknown>> {
  const id = randomBytes(8).toString("hex");
  let frame = body;
  if (kind === "command") {
    const key = Buffer.from(readFileSync(r.service.paths.key, "utf8").trim(), "hex");
    const ids = (body.ids ?? {}) as { session_id?: string; conversation_id?: string };
    const fields = ["request", id, kind, String(body.text ?? ""), ids.session_id ?? "", ids.conversation_id ?? ""];
    frame = { ...body, auth: createHmac("sha256", key).update(JSON.stringify(fields)).digest("hex") };
  }
  if (kind === "event" && signed) frame = { ...body, auth: requestMac(Buffer.from(readFileSync(r.service.paths.key, "utf8").trim(), "hex"), id, kind, body) };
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
const plan = (r: Rig, planIds: Record<string, unknown> = ids) => ask(r, "register_plan", { args: { goal: "list the files", steps: [{ action: "terminal", description: "list", arguments: { command: "ls" } }] }, ids: planIds });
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
    expect(r.seen.some((s) => s.path === "/v1/policy/bundle" && s.query.agent === "armorhermes")).toBe(true);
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
    const rows = () => r.seen.filter((s) => s.path === "/v1/audit").flatMap((s) => (s.body as { rows: Record<string, unknown>[] }).rows);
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
    expect(r.seen.some((s) => s.method === "POST" && s.path === "/v1/tokens")).toBe(true);
    expect((await decide(r, "terminal", { command: "ls" }, "c6")).verdict).toBe("allow");
    const drift = await decide(r, "write_file", { path: path.join(r.home, "out.txt"), content: "x" }, "c7");
    expect(drift.verdict).toBe("deny");
    expect(String(drift.message)).toContain("intent_drift");
    const forbidden = await decide(r, "terminal", { command: "rm notes.txt" }, "c8");
    expect(forbidden.verdict).toBe("deny");
    expect(String(forbidden.message)).toContain("policy_forbid");
  });

  test("a plan is a version 2 plan with the trigger of the user turn the plugin reported, consent or not", async () => {
    const r = await rig({ enforcementMode: "enforce" });
    await until(() => readPosture(r).mode === "enforce");
    const hash = createHash("sha256").update("list the files please").digest("hex");
    await ask(r, "event", { event: "pre_llm_call", at: Date.now() / 1000, data: { session_id: ids.session_id, conversation_id: ids.conversation_id, turn_id: "turn-A", request_sha256: hash } });
    await ask(r, "event", { event: "pre_llm_call", data: { session_id: ids.session_id, turn_id: "forged", request_sha256: "0".repeat(64) } }, false);
    expect((await plan(r, { ...ids, turn_id: "" })).ok).toBe(true);
    const mint = r.seen.find((s) => s.method === "POST" && s.path === "/v1/tokens")?.body as Record<string, unknown>;
    expect(mint).toMatchObject({
      plan: { version: "2", goal: "list the files", steps: [{ mcp: "hermes", tool: "terminal", arguments: { command: { lit: "ls" } } }] },
      trigger: { turn: 1, request_sha256: hash },
      agent_id: "hermes",
    });
    expect(mint).not.toHaveProperty("policy");
    expect((mint.plan as Record<string, unknown>).metadata).toBeUndefined();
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

describe("a held call against a stub backend", () => {
  const holdBundle = () => bundleOf([entry("Review terminal", "agent", "active", doc("review-terminal", AGENT, "      terminal: hold\n", "allow", APPROVAL))]);

  test("a workspace require_approval rule holds the call, /v1/check files it, and the retry after approval runs", async () => {
    let approved = false;
    const checks: Record<string, unknown>[] = [];
    const r = await rig(
      { enforcementMode: "enforce" },
      {
        bundle: holdBundle(),
        check: (body) => {
          checks.push(body);
          if (approved) return { body: { allowed: true, enforcementAction: "allow", reason: "approved_delegation" } };
          return { body: { allowed: false, enforcementAction: "hold", reason: "approval_required", approval: { delegationId: typeof body.delegation_id === "string" ? body.delegation_id : "dlg-1" } } };
        },
      },
    );
    await until(() => readPosture(r).mode === "enforce");
    await until(() => r.seen.some((s) => s.path === "/v1/policy/bundle"));
    expect((await plan(r)).ok).toBe(true);

    const held = await decide(r, "terminal", { command: "ls" }, "h1");
    expect(held.verdict).toBe("deny");
    expect(String(held.message)).toContain("dlg-1");
    expect(checks).toHaveLength(1);
    expect(checks[0]).toMatchObject({ token: "jwt-for-ak_test_e2e", mcp: "hermes", tool: "terminal", arguments: { command: "ls" }, session_id: "ses_e2e", agent_id: "hermes" });
    expect(checks[0]).not.toHaveProperty("delegation_id");

    const waiting = await decide(r, "terminal", { command: "ls" }, "h2");
    expect(waiting.verdict).toBe("deny");
    expect(checks[1]).toMatchObject({ delegation_id: "dlg-1", token: "jwt-for-ak_test_e2e" });

    approved = true;
    expect((await decide(r, "terminal", { command: "ls" }, "h3")).verdict).toBe("allow");
    expect(checks[2]).toMatchObject({ delegation_id: "dlg-1" });
  }, 20_000);
});

describe("a login change against a stub backend", () => {
  // Signed in with key A in enforce mode; `useB` signs in with key B and waits until the service uses it.
  async function asKeyA(options: RigOptions, run: (r: Rig, useB: () => Promise<void>) => Promise<void>): Promise<void> {
    const sandbox = sandboxHome();
    const save = (backend: string, apiKey: string) => saveLoginProfile({ backend, product: "armorhermes", apiKey, email: "dev@acme.test", userId: "user-1", orgId: "org-1" });
    try {
      const r = await rig({ enforcementMode: "enforce" }, { ...options, signIn: (backend) => save(backend, "ak_A") });
      await until(() => readPosture(r).mode === "enforce");
      await run(r, async () => {
        save(r.url, "ak_B");
        await until(() => r.seen.some((s) => s.headers.get("x-api-key") === "ak_B"));
      });
    } finally {
      sandbox.cleanup();
    }
  }
  const revoked = (r: Rig) => r.seen.find((s) => s.path === "/v1/trust/revoke");

  test("key A mints, key B takes over: the plan is gone, A's token is revoked with A's key, and no request pairs it with B's key", () =>
    asKeyA({}, async (r, useB) => {
      expect((await plan(r)).ok).toBe(true);
      expect((await decide(r, "terminal", { command: "ls" }, "a1")).verdict).toBe("allow");
      await useB();
      await until(() => revoked(r) !== undefined);
      expect(await decide(r, "terminal", { command: "ls" }, "b1")).toMatchObject({ verdict: "deny", message: expect.stringContaining("intent_plan_missing") });
      expect(revoked(r)?.headers.get("x-api-key")).toBe("ak_A");
      expect(revoked(r)?.body).toMatchObject({ token: "jwt-for-ak_A", planId: "plan-for-ak_A" });
      expect(r.seen.filter((s) => s.headers.get("x-api-key") === "ak_B" && JSON.stringify(s.body ?? null).includes("jwt-for-ak_A"))).toEqual([]);
    }), 20_000);

  test("a mint that finishes after the login changed installs no plan, and its token is revoked with the key that minted it", () =>
    asKeyA({ mintDelayMs: 600 }, async (r, useB) => {
      const registering = plan(r);
      await until(() => r.seen.some((s) => s.path === "/v1/tokens"));
      await useB();
      expect(await registering).toMatchObject({ ok: false, text: expect.stringContaining("login changed") });
      await until(() => revoked(r) !== undefined);
      expect(revoked(r)?.headers.get("x-api-key")).toBe("ak_A");
      expect(String((await decide(r, "terminal", { command: "ls" }, "b2")).message)).toContain("intent_plan_missing");
    }), 20_000);

  test("a mint refused as expired after the login changed does not expire the new login", () =>
    asKeyA({ mintDelayMs: 600, expiredKey: "ak_A" }, async (r, useB) => {
      const registering = plan(r);
      await until(() => r.seen.some((s) => s.path === "/v1/tokens"));
      await useB();
      expect(await registering).toMatchObject({ ok: false, text: expect.stringContaining("login changed") });
      await plan(r);
      expect(r.seen.filter((s) => s.path === "/v1/tokens").map((s) => s.headers.get("x-api-key"))).toEqual(["ak_A", "ak_B"]);
      expect(revoked(r)).toBeUndefined();
    }), 20_000);

  test("an upload answered relogin_required after the login changed does not expire the new login", () => {
    const gate = Promise.withResolvers<Reply>();
    return asKeyA({ audit: async (key) => (key === "ak_A" ? gate.promise : null) }, async (r, useB) => {
      await decide(r, "terminal", { command: "ls" }, "u1");
      await until(() => r.seen.some((s) => s.path === "/v1/audit"), 15_000);
      await useB();
      gate.resolve({ status: 403, body: { error: "relogin_required" } });
      await Bun.sleep(300);
      expect(await status(r)).toContain("Signed in: dev@acme.test");
    });
  }, 30_000);
});

describe("the proxy and CSRG of the installer's config", () => {
  test("a config that names them for its backend carries every call to them, with no variable set", async () => {
    const r = await rig({ enforcementMode: "shadow" }, { config: (url) => ({ backendUrl: url, channel: "stable", forceMonitor: false, proxyUrl: url, csrgUrl: url }) });
    expect(r.seen.some((s) => s.path === "/v1/policy/profiles/active")).toBe(true);
  });

  test("they do not apply when the environment names another backend", async () => {
    const r = await rig({ enforcementMode: "shadow" }, { config: (url) => ({ backendUrl: "https://elsewhere.acme.test", channel: "stable", forceMonitor: false, proxyUrl: url, csrgUrl: url }), envBackend: true, idle: true });
    await Bun.sleep(300);
    // The stub is the config's proxy; had the config applied, the policy pull would have reached it.
    expect(r.seen).toEqual([]);
  });
});
