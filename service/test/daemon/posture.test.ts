import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { AuthState, FailClosed, Login } from "../../src/daemon/auth.ts";
import { bundleUnusable, createFailClosed, postureOf, publishPosture } from "../../src/daemon/posture.ts";
import type { Reach } from "../../src/daemon/reachability.ts";
import type { Mode } from "../../src/core/types.ts";
import { resolvePaths } from "../../src/paths.ts";

const login: Login = { backend: "https://b", apiKey: "ak", userId: "u", orgId: "o", email: "e", deviceId: "d", deviceName: "n" };

function deps(over: { state?: AuthState; failClosed?: FailClosed | null; orgMonitor?: boolean; reach?: Reach; bundleUnusable?: boolean } = {}) {
  const probes: Login[] = [];
  return {
    probes,
    failClosed: createFailClosed({
      auth: { state: () => over.state ?? { kind: "active", login }, failClosed: () => over.failClosed ?? null, orgMonitor: () => over.orgMonitor ?? false },
      reachability: { check: async (l) => (probes.push(l), over.reach ?? { kind: "reachable" }) },
      bundleUnusable: () => over.bundleUnusable ?? false,
    }),
  };
}

describe("fail-closed rules", () => {
  test("signed out has nothing to fail closed on and probes nothing", async () => {
    const d = deps({ state: { kind: "logged_out" } });
    expect(await d.failClosed()).toBeNull();
    expect(d.probes).toHaveLength(0);
  });

  test("a healthy signed-in device runs", async () => {
    expect(await deps().failClosed()).toBeNull();
  });

  test("a rejected key (401) or an unconfirmed workspace mode fails closed", async () => {
    expect(await deps({ failClosed: { code: "login_rejected", reason: "key rejected" } }).failClosed()).toBe("key rejected");
    expect(await deps({ failClosed: { code: "org_mode_unknown", reason: "mode unknown" } }).failClosed()).toBe("mode unknown");
  });

  test("an inactive subscription (402) fails closed", async () => {
    expect(await deps({ state: { kind: "refused", login, code: "billing_blocked" } }).failClosed()).toContain("subscription");
  });

  test("an unreachable backend fails closed", async () => {
    expect(await deps({ reach: { kind: "unreachable", reason: "HTTP 503" } }).failClosed()).toContain("unreachable (HTTP 503)");
  });

  test("a workspace policy that cannot be loaded fails closed", async () => {
    expect(await deps({ bundleUnusable: true }).failClosed()).toContain("could not be loaded");
  });

  test("workspace Monitor does not fail closed on reachability or the bundle", async () => {
    expect(await deps({ orgMonitor: true, reach: { kind: "unreachable", reason: "x" }, bundleUnusable: true }).failClosed()).toBeNull();
  });
});

describe("posture file", () => {
  test.each<[AuthState, Mode, Mode, boolean]>([
    [{ kind: "logged_out" }, "monitor", "monitor", false],
    [{ kind: "active", login }, "enforce", "enforce", true],
    [{ kind: "active", login }, "monitor", "monitor", true],
    [{ kind: "local_only", login }, "enforce", "enforce", true],
  ])("%j in %s mode is %s, signed_in=%p", (state, authMode, mode, signedIn) => {
    expect(postureOf(state, authMode)).toEqual({ mode, signed_in: signedIn });
  });

  test("is written owner-only for the plugin to read", () => {
    const dir = mkdtempSync("/tmp/ah-pst-");
    const paths = resolvePaths({ HOME: dir });
    publishPosture(paths, { state: () => ({ kind: "active", login }), mode: () => "enforce" });
    expect(JSON.parse(readFileSync(paths.posture, "utf8"))).toEqual({ mode: "enforce", signed_in: true });
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("workspace bundle (phase 2 review)", () => {
  const agent = { inactive: false, policies: [], tools: [], members: [] };
  test.each<[unknown, boolean, string, boolean]>([
    [null, false, "enforce", true],
    [agent, true, "enforce", true],
    [agent, false, "enforce", false],
    [null, false, "monitor", false],
  ])("bundle %j, agent missing %p, mode %s → unusable %p", (current, missing, mode, unusable) => {
    const check = bundleUnusable({ current: () => current as never, agentMissing: () => missing }, () => mode as Mode);
    expect(check()).toBe(unusable);
  });
});
