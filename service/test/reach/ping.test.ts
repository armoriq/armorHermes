import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NOTICE } from "../../src/reach/messages.ts";
import { runPing, type ReachOptions } from "../../src/reach/ping.ts";

const PROD = "https://api.armoriq.ai";

function setup(over: Partial<ReachOptions> = {}, env: Record<string, string | undefined> = {}) {
  const home = mkdtempSync(join(tmpdir(), "ah-ping-"));
  const calls: Array<{ url: string; init: RequestInit }> = [];
  let now = Date.parse("2026-12-04T10:00:00Z");
  const options: ReachOptions = {
    backend: PROD,
    pluginVersion: "0.1.0",
    hostVersion: "0.23.5",
    telemetry: () => true,
    signedIn: () => true,
    ...over,
  };
  const deps = {
    home,
    env,
    now: () => now,
    platform: "darwin",
    fetch: async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response("", { status: 202 });
    },
  };
  return {
    home,
    calls,
    options,
    deps,
    setNow: (time: number) => (now = time),
    cleanup: () => rmSync(home, { recursive: true, force: true }),
  };
}

describe("anonymous daily ping", () => {
  test("posts one anonymous row with the install id", async () => {
    const s = setup();
    await runPing(s.options, s.deps);
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0]!.url).toBe(`${PROD}/install-pings`);
    const body = JSON.parse(String(s.calls[0]!.init.body));
    expect(body).toMatchObject({ schemaVersion: 1, plugin: "armorhermes", pluginVersion: "0.1.0", hostAgent: "hermes", hostVersion: "0.23.5", os: "macos", signedIn: true, environment: "production" });
    expect(body.installId).toMatch(/^[0-9a-f-]{36}$/);
    expect(JSON.stringify(body)).not.toContain(s.home);
    const id = readFileSync(join(s.home, ".armoriq", "install-id"), "utf8");
    expect(id.trim()).toBe(body.installId);
    expect(statSync(join(s.home, ".armoriq", "install-id")).mode & 0o777).toBe(0o600);
    s.cleanup();
  });

  test("telemetry off sends nothing", async () => {
    const s = setup({ telemetry: () => false });
    await runPing(s.options, s.deps);
    expect(s.calls).toEqual([]);
    expect(existsSync(join(s.home, ".armoriq", "install-id"))).toBe(false);
    s.cleanup();
  });

  test("DO_NOT_TRACK and ARMORIQ_USAGE_PING_DISABLED opt out even when telemetry is on", async () => {
    for (const env of [{ DO_NOT_TRACK: "1" }, { ARMORIQ_USAGE_PING_DISABLED: "true" }, { ARMORIQ_USAGE_PING_DISABLED: "1" }]) {
      const s = setup({}, env);
      await runPing(s.options, s.deps);
      expect(s.calls).toEqual([]);
      s.cleanup();
    }
  });

  test("one ping per day, and a new day pings again", async () => {
    const s = setup();
    await runPing(s.options, s.deps);
    await runPing(s.options, s.deps);
    expect(s.calls).toHaveLength(1);
    s.setNow(Date.parse("2026-12-05T01:00:00Z"));
    await runPing(s.options, s.deps);
    expect(s.calls).toHaveLength(2);
    s.cleanup();
  });

  test("a failed send does not burn the day", async () => {
    const s = setup();
    const failing = { ...s.deps, fetch: async () => { throw new Error("offline"); } };
    await runPing(s.options, failing);
    expect(s.calls).toEqual([]);
    await runPing(s.options, s.deps);
    expect(s.calls).toHaveLength(1);
    s.cleanup();
  });

  test("a redirect is a failed send: the day is released and it reports failed", async () => {
    const t = setup();
    t.deps.fetch = async (url: string, init: RequestInit) => {
      t.calls.push({ url, init });
      return new Response(null, { status: 302, headers: { location: "https://elsewhere.test" } });
    };
    expect(await runPing(t.options, t.deps)).toBe("failed");
    expect(t.calls[0]!.init.redirect).toBe("error");
    expect(await runPing(t.options, t.deps)).toBe("failed");
    expect(t.calls).toHaveLength(2);
    t.cleanup();
  });

  test("a send that worked reports sent, and the same day again reports skipped", async () => {
    const t = setup();
    expect(await runPing(t.options, t.deps)).toBe("sent");
    expect(await runPing(t.options, t.deps)).toBe("skipped");
    t.cleanup();
  });

  test("consent withdrawn after the day is claimed sends nothing", async () => {
    let checks = 0;
    const t = setup({ telemetry: () => ++checks < 2 });
    expect(await runPing(t.options, t.deps)).toBe("skipped");
    expect(t.calls).toEqual([]);
    t.cleanup();
  });

  test("the home comes from the service env when given", async () => {
    const home = mkdtempSync(join(tmpdir(), "ah-ping-home-"));
    const calls: Array<{ url: string }> = [];
    await runPing(
      { backend: PROD, pluginVersion: "0.1.0", telemetry: () => true, signedIn: () => false },
      { env: { HOME: home }, now: () => Date.parse("2026-12-04T10:00:00Z"), fetch: async (url: string) => (calls.push({ url }), new Response("", { status: 200 })) },
    );
    expect(existsSync(join(home, ".armoriq", "install-id"))).toBe(true);
    rmSync(home, { recursive: true, force: true });
  });

  test("an unknown backend sends nothing", async () => {
    const s = setup({ backend: "http://127.0.0.1:1" });
    await runPing(s.options, s.deps);
    expect(s.calls).toEqual([]);
    s.cleanup();
  });

  test("an unusable host version is dropped rather than sent raw", async () => {
    const s = setup({ hostVersion: "x".repeat(200) });
    await runPing(s.options, s.deps);
    const body = JSON.parse(String(s.calls[0]!.init.body));
    expect(body.hostVersion).toBeNull();
    s.cleanup();
  });

  test("the notice names both opt-outs", () => {
    expect(NOTICE).toContain("DO_NOT_TRACK");
    expect(NOTICE).toContain("ARMORIQ_USAGE_PING_DISABLED");
    expect(NOTICE.toLowerCase()).toContain("anonymous");
  });
});
