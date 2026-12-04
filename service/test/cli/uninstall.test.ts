import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { resolvePaths } from "../../src/paths.ts";
import type { Run } from "../../src/cli/service.ts";
import { orgLocked, uninstallFromHome, type UninstallDeps } from "../../src/cli/uninstall.ts";

function makeHome(over: { locked?: boolean; channel?: "stable" | "dev"; backend?: string } = {}) {
  const home = mkdtempSync(path.join(tmpdir(), "armorhermes-uninstall-"));
  const paths = resolvePaths({ HOME: home });
  mkdirSync(paths.binDir, { recursive: true });
  writeFileSync(path.join(paths.binDir, "armorhermes-service"), "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(path.join(paths.binDir, "armorhermes-service.js"), "//\n");
  writeFileSync(path.join(paths.binDir, "release.json"), "{}\n");
  writeFileSync(path.join(paths.stateDir, "policy.json"), "{}\n");
  writeFileSync(path.join(paths.stateDir, "config.json"), `${JSON.stringify({ backendUrl: over.backend ?? (over.channel === "dev" ? "https://staging-api.armoriq.ai" : "https://api.armoriq.ai"), channel: over.channel ?? "stable", forceMonitor: false })}\n`);
  // A sentinel for the shared credential store: uninstall must not touch it except --logout.
  writeFileSync(path.join(home, ".armoriq", "credentials.json"), '{"profiles":{}}\n');
  const managed = path.join(home, "managed");
  mkdirSync(managed, { recursive: true });
  if (over.locked) {
    writeFileSync(path.join(managed, "config.yaml"), "plugins:\n  enabled:\n    - armorhermes\n  disabled: []\n");
  }
  return { home, paths, managed };
}

function harness(home: string, managed: string, over: Partial<UninstallDeps> = {}) {
  const calls: string[][] = [];
  const logouts: string[] = [];
  const deps: UninstallDeps = {
    platform: "darwin",
    uid: 501,
    run: (cmd) => {
      calls.push([...cmd]);
      return { code: 0, output: "" };
    },
    logout: (backend) => {
      logouts.push(backend);
    },
    ...over,
  };
  const env = { HOME: home, HERMES_MANAGED_DIR: managed };
  return { calls, logouts, deps, env };
}

const clean = (home: string) => rmSync(home, { recursive: true, force: true });

describe("uninstallFromHome", () => {
  test("removes the service, plugin and binaries but keeps the login and data", () => {
    const h = makeHome();
    const t = harness(h.home, h.managed);
    try {
      uninstallFromHome({ env: t.env, purge: false, logout: false }, t.deps);
      expect(existsSync(h.paths.binDir)).toBe(false);
      expect(existsSync(path.join(h.home, ".armoriq", "credentials.json"))).toBe(true);
      expect(existsSync(path.join(h.paths.stateDir, "policy.json"))).toBe(true);
      expect(t.calls).toContainEqual(["hermes", "plugins", "remove", "armorhermes"]);
      expect(t.calls).toContainEqual(["launchctl", "bootout", "gui/501/ai.armoriq.armorhermes"]);
      expect(t.logouts).toEqual([]);
    } finally {
      clean(h.home);
    }
  });

  test("--purge deletes the product data but still keeps the credential store", () => {
    const h = makeHome();
    const t = harness(h.home, h.managed);
    try {
      uninstallFromHome({ env: t.env, purge: true, logout: false }, t.deps);
      expect(existsSync(h.paths.stateDir)).toBe(false);
      expect(existsSync(path.join(h.home, ".armoriq", "credentials.json"))).toBe(true);
    } finally {
      clean(h.home);
    }
  });

  test("--logout removes only the ArmorHermes profile for the configured backend", () => {
    const h = makeHome({ channel: "dev" });
    const t = harness(h.home, h.managed);
    try {
      uninstallFromHome({ env: t.env, purge: false, logout: true }, t.deps);
      expect(t.logouts).toEqual(["https://staging-api.armoriq.ai"]);
      expect(existsSync(path.join(h.home, ".armoriq", "credentials.json"))).toBe(true);
    } finally {
      clean(h.home);
    }
  });

  test("under an org lock it stops with the admin message and changes nothing", () => {
    const h = makeHome({ locked: true });
    const t = harness(h.home, h.managed);
    try {
      expect(() => uninstallFromHome({ env: t.env, purge: true, logout: true }, t.deps)).toThrow(/Ask your admin to remove the ArmorHermes lock first/);
      expect(existsSync(h.paths.binDir)).toBe(true);
      expect(existsSync(path.join(h.paths.stateDir, "policy.json"))).toBe(true);
      expect(t.calls).toEqual([]);
      expect(t.logouts).toEqual([]);
    } finally {
      clean(h.home);
    }
  });

  test("an absent managed directory is not a lock", () => {
    const h = makeHome();
    try {
      expect(orgLocked({ HOME: h.home, HERMES_MANAGED_DIR: path.join(h.home, "nope") })).toBe(false);
      expect(orgLocked({ HOME: h.home, HERMES_MANAGED_DIR: h.managed })).toBe(false);
    } finally {
      clean(h.home);
    }
  });
});
