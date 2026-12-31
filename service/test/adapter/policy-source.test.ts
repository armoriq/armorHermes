import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BackendAccess } from "../../src/adapter/backend-http.ts";
import type { SessionID, ToolCall as CoreToolCall } from "../../src/core/types.ts";
import { createPolicySource, type OrgMode, type PolicySource } from "../../src/adapter/policy-source.ts";
import { accessOver } from "../support/access.ts";
import { createEdges } from "../../src/adapter/edge.ts";
import { TEST_CLIENT, type EdgeCall, type EdgeReply } from "../support/edge.ts";
import { compilePolicy, DEFAULT_POLICY_SOURCE } from "../../src/core/policy.ts";
import { HERMES_VOCABULARY } from "../../src/hermes/tools.ts";

const compileHermesPolicy = (raw: unknown) => compilePolicy(raw, HERMES_VOCABULARY);
import { memoryLog } from "./support/log.ts";

const call = (tool: string): CoreToolCall => ({ sessionId: "c0ffee00" as SessionID, callId: "1", tool, args: {} });

const forbid = (id: string, tool: string) => ({
  schemaVersion: "armor.policy.v1",
  kind: "PolicyProfile",
  metadata: { name: "current", description: "" },
  defaults: { decision: "allow", conflictResolution: "deny_overrides" },
  statements: [{ id, effect: "forbid", principal: { type: "agent", id: "claude-code" }, action: { type: "tool", eq: tool }, resource: { type: "workspace", scope: "current" }, conditions: [] }],
});

// The backend route for the active org policy.
const active = (version: number, policy: unknown): EdgeReply => ({ body: { version, policy, updatedBy: "dashboard", publishedAt: policy ? "2026-10-12T10:00:00.000Z" : null } });

// The SDK's real edge answering the one route this source reads.
function stubBackend(answer: (call: EdgeCall) => EdgeReply | Promise<EdgeReply>) {
  const backend = accessOver(answer);
  return { ...backend, seen: backend.calls };
}

let dir = "";
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function source(opts: { access?: () => BackendAccess | null; refreshMs?: number; file?: unknown; onOrgMode?: (mode: OrgMode) => void } = {}): { src: PolicySource; path: string; log: ReturnType<typeof memoryLog> } {
  dir = mkdtempSync(join(tmpdir(), "agd-policy-"));
  const path = join(dir, "policy.json");
  if (opts.file !== undefined) writeFileSync(path, typeof opts.file === "string" ? opts.file : JSON.stringify(opts.file));
  const log = memoryLog();
  const src = createPolicySource({
    path,
    compile: compileHermesPolicy,
    defaultSource: DEFAULT_POLICY_SOURCE,
    access: opts.access ?? (() => null),
    log,
    pollMs: 10,
    refreshMs: opts.refreshMs ?? 60_000,
    ...(opts.onOrgMode ? { onOrgMode: opts.onOrgMode } : {}),
  });
  cleanups.push(() => src.stop());
  return { src, path, log };
}

const until = async (check: () => boolean, ms = 1000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(5);
  }
};

describe("local policy file", () => {
  test("missing file uses the default allow-all policy", () => {
    const { src } = source();
    expect(src.current().origin).toBe("default");
    expect(src.current().policy.evaluate(call("terminal")).effect).toBe("permit");
  });

  test("a valid file is enforced and an edit is picked up without a restart", async () => {
    const { src, path } = source({ file: forbid("no-shell", "terminal") });
    expect(src.current().origin).toBe("file");
    expect(src.current().policy.evaluate(call("terminal"))).toMatchObject({ effect: "forbid", ruleId: "no-shell" });
    writeFileSync(path, JSON.stringify(forbid("no-writes", "write_file")));
    await until(() => src.current().policy.evaluate(call("write_file")).effect === "forbid");
    expect(src.current().policy.evaluate(call("terminal")).effect).toBe("permit");
  });

  test("a file that never compiled fails closed", () => {
    const { src, log } = source({ file: "{ not json" });
    expect(src.current().origin).toBe("fail_closed");
    expect(src.current().policy.evaluate(call("read_file")).effect).toBe("forbid");
    expect(log.entries.some((e) => e.level === "error")).toBe(true);
  });

  test("a bad edit keeps the last good policy", async () => {
    const { src, path, log } = source({ file: forbid("no-shell", "terminal") });
    writeFileSync(path, JSON.stringify({ schemaVersion: "armor.policy.v2" }));
    await until(() => log.entries.some((e) => e.message.startsWith("policy change rejected")));
    expect(src.current().policy.evaluate(call("terminal")).ruleId).toBe("no-shell");
  });

  test("deleting the file falls back to the default", async () => {
    const { src, path } = source({ file: forbid("no-shell", "terminal") });
    unlinkSync(path);
    await until(() => src.current().origin === "default");
  });
});

describe("org policy from the profilesActive route", () => {
  test("a confirmed org policy wins over the local file and is pulled with the API key and client header on the SDK's route", async () => {
    const backend = stubBackend(() => active(3, forbid("org-no-shell", "terminal")));
    cleanups.push(backend.stop);
    const { src } = source({ file: forbid("local-no-writes", "write_file"), access: backend.access });

    expect(await src.refresh()).toMatchObject({ kind: "applied", version: 3 });
    expect(src.current()).toMatchObject({ origin: "backend", backendVersion: 3 });
    expect(src.current().policy.evaluate(call("terminal")).ruleId).toBe("org-no-shell");
    expect(src.current().policy.evaluate(call("write_file")).effect).toBe("permit");

    const req = backend.seen[0];
    expect(req?.method).toBe("GET");
    expect(req?.headers.get("x-api-key")).toBe("ak_test");
    expect(req?.path).toBe("/v1/policy/profiles/active");
    expect(req?.headers.get("x-armoriq-client")).toStartWith("armorhermes/");
    expect(req?.headers.get("x-armoriq-transport")).toStartWith("sdk/");
  });

  test("an answer without a Tools mode confirms Block, and one with a mode confirms that mode", async () => {
    let mode: string | undefined;
    const backend = stubBackend(() => (mode ? { body: { version: 0, policy: null, enforcementMode: mode } } : active(0, null)));
    cleanups.push(backend.stop);
    const seen: OrgMode[] = [];
    const { src } = source({ access: backend.access, onOrgMode: (m) => seen.push(m) });
    await src.refresh();
    mode = "shadow";
    await src.refresh();
    expect(seen).toEqual([{ mode: "enforce", notices: false }, { mode: "shadow", notices: false }]);
  });

  test("an org with no confirmed policy (policy:null) keeps the local policy", async () => {
    const backend = stubBackend(() => active(0, null));
    cleanups.push(backend.stop);
    const { src } = source({ file: forbid("local", "write_file"), access: backend.access });
    expect(await src.refresh()).toEqual({ kind: "no_backend_policy" });
    expect(src.current().origin).toBe("file");
  });

  test("a confirmed org policy wins over a local change", async () => {
    const org = forbid("org-no-shell", "terminal");
    const local = { ...forbid("local-no-writes", "write_file"), defaults: { decision: "allow" } };
    const backend = stubBackend(() => active(3, org));
    cleanups.push(backend.stop);
    const file = {
      version: 1,
      updatedAt: "x",
      updatedBy: "user",
      policy: local,
      history: [{ version: 1, updatedAt: "x", updatedBy: "user", reason: "default allow", policy: local }],
    };
    const { src } = source({ file, access: backend.access });

    expect(await src.refresh()).toMatchObject({ kind: "applied", version: 3 });
    expect(src.current()).toMatchObject({ origin: "backend", backendVersion: 3 });
    expect(src.current().policy.evaluate(call("terminal")).ruleId).toBe("org-no-shell");
  });

  test("a state file last written by a sync takes the org policy", async () => {
    const synced = forbid("from-org", "terminal");
    const org = forbid("org-no-shell", "terminal");
    const backend = stubBackend(() => active(3, org));
    cleanups.push(backend.stop);
    const file = {
      version: 1,
      updatedAt: "x",
      updatedBy: "dashboard-sync",
      policy: synced,
      history: [{ version: 1, updatedAt: "x", updatedBy: "dashboard-sync", reason: "pulled", policy: synced }],
    };
    const { src } = source({ file, access: backend.access });

    expect(await src.refresh()).toMatchObject({ kind: "applied", version: 3 });
    expect(src.current()).toMatchObject({ origin: "backend", backendVersion: 3 });
    expect(src.current().policy.evaluate(call("terminal")).ruleId).toBe("org-no-shell");
  });

  test("an admin unpublishing the policy drops it on the next refresh", async () => {
    let policy: unknown = forbid("org", "terminal");
    const backend = stubBackend(() => active(policy ? 1 : 0, policy));
    cleanups.push(backend.stop);
    const { src } = source({ access: backend.access });
    await src.refresh();
    expect(src.current().origin).toBe("backend");
    policy = null;
    await src.refresh();
    expect(src.current().origin).toBe("default");
  });

  test.each([
    ["a 500", (): EdgeReply => ({ status: 500, body: { message: "boom" } })],
    ["a 401", (): EdgeReply => ({ status: 401, body: { message: "Invalid API key" } })],
    ["an invalid org policy", () => active(4, { schemaVersion: "armor.policy.v9" })],
  ])("%s keeps the org policy already enforced", async (_label, failing) => {
    let fail = false;
    const backend = stubBackend(() => (fail ? failing() : active(2, forbid("org", "terminal"))));
    cleanups.push(backend.stop);
    const { src } = source({ access: backend.access });
    await src.refresh();
    fail = true;
    expect((await src.refresh()).kind).toBe("failed");
    expect(src.current()).toMatchObject({ origin: "backend", backendVersion: 2 });
  });

  test("an unreachable backend keeps the local policy", async () => {
    const login = { backend: "http://127.0.0.1:1", apiKey: "k", userId: "", orgId: "", email: "", deviceId: "", deviceName: "" };
    const edge = createEdges(TEST_CLIENT, { proxyUrl: login.backend, csrgUrl: login.backend })(login);
    const { src } = source({ file: forbid("local", "write_file"), access: () => ({ login, edge }) });
    expect((await src.refresh()).kind).toBe("failed");
    expect(src.current().origin).toBe("file");
  });

  test("logging out drops the org policy", async () => {
    const backend = stubBackend(() => active(1, forbid("org", "terminal")));
    cleanups.push(backend.stop);
    let loggedIn = true;
    const { src } = source({ access: () => (loggedIn ? backend.access() : null) });
    await src.refresh();
    loggedIn = false;
    expect(await src.refresh()).toEqual({ kind: "skipped", reason: "not logged in" });
    expect(src.current().origin).toBe("default");
  });

  test("a pull that returns after the key changed is discarded", async () => {
    let apiKey = "ak_old";
    const backend = stubBackend(async () => {
      apiKey = "ak_new";
      return active(1, forbid("old-org", "terminal"));
    });
    cleanups.push(backend.stop);
    const { src } = source({ access: () => ({ login: { ...backend.login, apiKey }, edge: backend.edge }) });
    expect(await src.refresh()).toEqual({ kind: "skipped", reason: "login changed" });
    expect(src.current().origin).toBe("default");
  });

  test("concurrent refreshes share one request", async () => {
    const backend = stubBackend(() => active(1, forbid("org", "terminal")));
    cleanups.push(backend.stop);
    const { src } = source({ access: backend.access });
    await Promise.all([src.refresh(), src.refresh(), src.refresh()]);
    expect(backend.seen.length).toBe(1);
  });

  test("the refresh timer picks up a newly confirmed policy without a restart", async () => {
    let policy: unknown = null;
    const backend = stubBackend(() => active(policy ? 5 : 0, policy));
    cleanups.push(backend.stop);
    const { src } = source({ access: backend.access, refreshMs: 20 });
    policy = forbid("org", "terminal");
    await until(() => src.current().origin === "backend");
    expect(src.current().backendVersion).toBe(5);
  });
});

describe("remoteSource", () => {
  test("keeps the raw org policy for an explicit sync", async () => {
    const org = forbid("org-no-shell", "terminal");
    const backend = stubBackend(() => active(3, org));
    cleanups.push(backend.stop);
    const { src } = source({ access: backend.access });
    expect(src.remoteSource()).toBeNull();
    await src.refresh();
    expect(src.remoteSource()).toEqual({ policy: org, version: 3 });
  });

  test("drops it when the org has no confirmed policy", async () => {
    let policy: unknown = forbid("org", "terminal");
    const backend = stubBackend(() => active(policy ? 1 : 0, policy));
    cleanups.push(backend.stop);
    const { src } = source({ access: backend.access });
    await src.refresh();
    policy = null;
    await src.refresh();
    expect(src.remoteSource()).toBeNull();
  });
});
