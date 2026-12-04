import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { resolvePaths } from "../../src/paths.ts";
import { installFromDir, type InstallDeps } from "../../src/cli/install.ts";
import type { Run } from "../../src/cli/service.ts";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const OLD = "fedcba9876543210fedcba9876543210fedcba98";

function source(version = "0.1.0", pluginSha = SHA): string {
  const dir = mkdtempSync(path.join(tmpdir(), "armorhermes-src-"));
  writeFileSync(path.join(dir, "armorhermes-service"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  writeFileSync(path.join(dir, "armorhermes-service.js"), "// bundle\n");
  writeFileSync(path.join(dir, "release.json"), `${JSON.stringify({ schemaVersion: 1, version, pluginSha, nodeMin: 22, builtAt: "2026-01-01T00:00:00.000Z" })}\n`);
  return dir;
}

function harness(over: Partial<InstallDeps> = {}, home = mkdtempSync(path.join(tmpdir(), "armorhermes-install-"))) {
  const calls: string[][] = [];
  const logins: string[] = [];
  const deps: InstallDeps = {
    platform: "darwin",
    uid: 501,
    run: (cmd) => {
      calls.push([...cmd]);
      return { code: 0, output: "" };
    },
    check: async () => ({ ok: true, detail: "the service answered: allow" }),
    hasLogin: () => true,
    login: async (backend) => {
      logins.push(backend);
      return true;
    },
    log: () => {},
    ...over,
  };
  return { home, calls, logins, deps, paths: resolvePaths({ HOME: home }) };
}

const clean = (home: string) => rmSync(home, { recursive: true, force: true });
const failed = (match: (cmd: string[]) => boolean): Partial<InstallDeps> => ({
  run: (cmd) => (match([...cmd]) ? { code: 1, output: "boom" } : { code: 0, output: "" }),
});

describe("installFromDir", () => {
  test("copies the release into bin, writes config, starts the service and pins the plugin", async () => {
    const src = source();
    const h = harness();
    try {
      const result = await installFromDir({ env: { HOME: h.home }, sourceDir: src, channel: "stable", skipLogin: false, forceLogin: false }, h.deps);
      expect(result).toEqual({ version: "0.1.0", pluginSha: SHA, signedIn: true });
      expect(readFileSync(path.join(h.paths.binDir, "armorhermes-service"), "utf8")).toBe(readFileSync(path.join(src, "armorhermes-service"), "utf8"));
      expect(statSync(path.join(h.paths.binDir, "armorhermes-service")).mode & 0o777).toBe(0o755);
      expect(existsSync(path.join(h.paths.binDir, "armorhermes-service.js"))).toBe(true);
      expect(JSON.parse(readFileSync(path.join(h.paths.binDir, "release.json"), "utf8")).pluginSha).toBe(SHA);
      expect(JSON.parse(readFileSync(path.join(h.paths.stateDir, "config.json"), "utf8"))).toEqual({ backendUrl: "https://api.armoriq.ai", channel: "stable", forceMonitor: false });
      expect(h.calls).toContainEqual(["hermes", "plugins", "install", "armoriq/armorHermes/armorhermes", "--enable", "--ref", SHA]);
      expect(h.calls).toContainEqual(["hermes", "plugins", "doctor", "armorhermes", "--ci"]);
      expect(h.calls).toContainEqual(["launchctl", "bootstrap", "gui/501", path.join(h.home, "Library", "LaunchAgents", "ai.armoriq.armorhermes.plist")]);
      expect(h.logins).toEqual([]);
    } finally {
      clean(h.home);
      clean(src);
    }
  });

  test("a plugin install failure removes the plugin, the service and the copied files", async () => {
    const src = source();
    const calls: string[][] = [];
    const h = harness({
      run: (cmd) => {
        calls.push([...cmd]);
        return cmd[2] === "install" ? { code: 1, output: "scan: dangerous" } : { code: 0, output: "" };
      },
    });
    try {
      await expect(installFromDir({ env: { HOME: h.home }, sourceDir: src, channel: "stable", skipLogin: true, forceLogin: false }, h.deps)).rejects.toThrow(/Nothing was changed/);
      expect(existsSync(h.paths.binDir)).toBe(false);
      expect(existsSync(path.join(h.home, "Library", "LaunchAgents", "ai.armoriq.armorhermes.plist"))).toBe(false);
      expect(calls).toContainEqual(["hermes", "plugins", "remove", "armorhermes"]);
    } finally {
      clean(h.home);
      clean(src);
    }
  });

  test("a service start failure leaves no bin directory and no unit", async () => {
    const src = source();
    const h = harness(failed((cmd) => cmd[1] === "bootstrap"));
    try {
      await expect(installFromDir({ env: { HOME: h.home }, sourceDir: src, channel: "stable", skipLogin: true, forceLogin: false }, h.deps)).rejects.toThrow(/Nothing was changed/);
      expect(existsSync(h.paths.binDir)).toBe(false);
      expect(existsSync(path.join(h.home, "Library", "LaunchAgents", "ai.armoriq.armorhermes.plist"))).toBe(false);
    } finally {
      clean(h.home);
      clean(src);
    }
  });

  test("--skip-login installs and never calls the device login", async () => {
    const src = source();
    const h = harness({ hasLogin: () => false });
    try {
      const result = await installFromDir({ env: { HOME: h.home }, sourceDir: src, channel: "stable", skipLogin: true, forceLogin: false }, h.deps);
      expect(result.signedIn).toBe(false);
      expect(h.logins).toEqual([]);
      expect(existsSync(h.paths.binDir)).toBe(true);
    } finally {
      clean(h.home);
      clean(src);
    }
  });

  test("an existing login is reused unless --force-login is given", async () => {
    const src = source();
    const h = harness({ hasLogin: () => true });
    try {
      await installFromDir({ env: { HOME: h.home }, sourceDir: src, channel: "stable", skipLogin: false, forceLogin: false }, h.deps);
      expect(h.logins).toEqual([]);
      await installFromDir({ env: { HOME: h.home }, sourceDir: src, channel: "stable", skipLogin: false, forceLogin: true }, h.deps);
      expect(h.logins).toEqual(["https://api.armoriq.ai"]);
    } finally {
      clean(h.home);
      clean(src);
    }
  });

  test("a failed login rolls the install back", async () => {
    const src = source();
    const h = harness({ hasLogin: () => false, login: async () => false });
    try {
      await expect(installFromDir({ env: { HOME: h.home }, sourceDir: src, channel: "stable", skipLogin: false, forceLogin: false }, h.deps)).rejects.toThrow(/Nothing was changed/);
      expect(existsSync(h.paths.binDir)).toBe(false);
      expect(h.calls).toContainEqual(["hermes", "plugins", "remove", "armorhermes"]);
    } finally {
      clean(h.home);
      clean(src);
    }
  });

  test("a failed doctor check rolls back before any login", async () => {
    const src = source();
    const h = harness({ hasLogin: () => false, ...failed((cmd) => cmd[2] === "doctor") });
    try {
      await expect(installFromDir({ env: { HOME: h.home }, sourceDir: src, channel: "stable", skipLogin: false, forceLogin: false }, h.deps)).rejects.toThrow(/Nothing was changed/);
      expect(h.logins).toEqual([]);
      expect(existsSync(h.paths.binDir)).toBe(false);
    } finally {
      clean(h.home);
      clean(src);
    }
  });

  test("a failed service check rolls back", async () => {
    const src = source();
    const h = harness({ check: async () => ({ ok: false, detail: "no socket" }), checkWaitMs: 0 });
    try {
      await expect(installFromDir({ env: { HOME: h.home }, sourceDir: src, channel: "stable", skipLogin: true, forceLogin: false }, h.deps)).rejects.toThrow(/no socket/);
      expect(existsSync(h.paths.binDir)).toBe(false);
    } finally {
      clean(h.home);
      clean(src);
    }
  });

  test("re-running replaces the files in place and a failed upgrade restores the previous release", async () => {
    const first = source("0.1.0", OLD);
    const second = source("0.2.0", SHA);
    const h = harness();
    try {
      await installFromDir({ env: { HOME: h.home }, sourceDir: first, channel: "stable", skipLogin: true, forceLogin: false }, h.deps);
      expect(JSON.parse(readFileSync(path.join(h.paths.binDir, "release.json"), "utf8")).version).toBe("0.1.0");

      const brokenCalls: string[][] = [];
      const brokenDeps: InstallDeps = {
        ...h.deps,
        run: (cmd) => {
          brokenCalls.push([...cmd]);
          return cmd[2] === "doctor" ? { code: 1, output: "boom" } : { code: 0, output: "" };
        },
      };
      await expect(installFromDir({ env: { HOME: h.home }, sourceDir: second, channel: "stable", skipLogin: true, forceLogin: false }, brokenDeps)).rejects.toThrow(/Nothing was changed/);
      expect(JSON.parse(readFileSync(path.join(h.paths.binDir, "release.json"), "utf8")).version).toBe("0.1.0");
      expect(brokenCalls).toContainEqual(["hermes", "plugins", "install", "armoriq/armorHermes/armorhermes", "--enable", "--force", "--ref", OLD]);

      await installFromDir({ env: { HOME: h.home }, sourceDir: second, channel: "stable", skipLogin: true, forceLogin: false }, h.deps);
      expect(JSON.parse(readFileSync(path.join(h.paths.binDir, "release.json"), "utf8")).version).toBe("0.2.0");
    } finally {
      clean(h.home);
      clean(first);
      clean(second);
    }
  });

  test("a release with a bad plugin commit is refused before anything is written", async () => {
    const src = source("0.1.0", "not-a-sha");
    const h = harness();
    try {
      await expect(installFromDir({ env: { HOME: h.home }, sourceDir: src, channel: "stable", skipLogin: true, forceLogin: false }, h.deps)).rejects.toThrow(/40-character/);
      expect(existsSync(h.paths.stateDir)).toBe(false);
    } finally {
      clean(h.home);
      clean(src);
    }
  });

  test("the dev channel writes the staging backend", async () => {
    const src = source();
    const h = harness();
    try {
      await installFromDir({ env: { HOME: h.home }, sourceDir: src, channel: "dev", skipLogin: true, forceLogin: false }, h.deps);
      expect(JSON.parse(readFileSync(path.join(h.paths.stateDir, "config.json"), "utf8"))).toEqual({ backendUrl: "https://staging-api.armoriq.ai", channel: "dev", forceMonitor: false });
    } finally {
      clean(h.home);
      clean(src);
    }
  });
});
