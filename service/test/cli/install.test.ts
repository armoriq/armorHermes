import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { resolvePaths } from "../../src/paths.ts";
import { installFromDir, normalizeBackend, type InstallDeps } from "../../src/cli/install.ts";
import { chmodSync } from "node:fs";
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
    const h = harness(failed((cmd) => cmd[1] === "bootstrap" || cmd[1] === "load"));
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

  test("a reinstall keeps forceMonitor", async () => {
    const src = source();
    const h = harness();
    try {
      await installFromDir({ env: { HOME: h.home }, sourceDir: src, channel: "stable", skipLogin: true, forceLogin: false }, h.deps);
      const file = path.join(h.paths.stateDir, "config.json");
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), forceMonitor: true }));
      await installFromDir({ env: { HOME: h.home }, sourceDir: src, channel: "stable", skipLogin: true, forceLogin: false }, h.deps);
      expect(JSON.parse(readFileSync(file, "utf8")).forceMonitor).toBe(true);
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

  test("a plugin Hermes already has is replaced with --force, which a plain install refuses", async () => {
    const src = source();
    const h = harness();
    const hermesHome = path.join(h.home, ".hermes");
    mkdirSync(path.join(hermesHome, "plugins", "armorhermes"), { recursive: true });
    try {
      await installFromDir({ env: { HOME: h.home, HERMES_HOME: hermesHome }, sourceDir: src, channel: "stable", skipLogin: true, forceLogin: false }, h.deps);
      expect(h.calls).toContainEqual(["hermes", "plugins", "install", "armoriq/armorHermes/armorhermes", "--enable", "--force", "--ref", SHA]);
    } finally {
      clean(h.home);
      clean(src);
    }
  });

  test("a failed upgrade starts the previous service again", async () => {
    const first = source("0.1.0", OLD);
    const second = source("0.2.0", SHA);
    const h = harness();
    try {
      await installFromDir({ env: { HOME: h.home }, sourceDir: first, channel: "stable", skipLogin: true, forceLogin: false }, h.deps);
      const calls: string[][] = [];
      const broken: InstallDeps = { ...h.deps, run: (cmd) => (calls.push([...cmd]), cmd[2] === "doctor" ? { code: 1, output: "boom" } : { code: 0, output: "" }) };
      await expect(installFromDir({ env: { HOME: h.home }, sourceDir: second, channel: "stable", skipLogin: true, forceLogin: false }, broken)).rejects.toThrow(/Nothing was changed/);
      const plist = path.join(h.home, "Library", "LaunchAgents", "ai.armoriq.armorhermes.plist");
      expect(existsSync(plist)).toBe(true);
      const doctor = calls.findIndex((cmd) => cmd[2] === "doctor");
      expect(calls.slice(doctor).at(-1)).toEqual(["launchctl", "bootstrap", "gui/501", plist]);
    } finally {
      clean(h.home);
      clean(first);
      clean(second);
    }
  });

  test("a copy that fails part-way restores every file it replaced", async () => {
    const first = source("0.1.0", OLD);
    const second = source("0.2.0", SHA);
    const h = harness();
    try {
      await installFromDir({ env: { HOME: h.home }, sourceDir: first, channel: "stable", skipLogin: true, forceLogin: false }, h.deps);
      writeFileSync(path.join(second, "armorhermes-service"), "#!/bin/sh\n# new\n", { mode: 0o755 });
      chmodSync(path.join(second, "armorhermes-service.js"), 0o000);
      await expect(installFromDir({ env: { HOME: h.home }, sourceDir: second, channel: "stable", skipLogin: true, forceLogin: false }, h.deps)).rejects.toThrow(/Nothing was changed/);
      expect(readFileSync(path.join(h.paths.binDir, "armorhermes-service"), "utf8")).toBe(readFileSync(path.join(first, "armorhermes-service"), "utf8"));
    } finally {
      chmodSync(path.join(second, "armorhermes-service.js"), 0o644);
      clean(h.home);
      clean(first);
      clean(second);
    }
  });

  test("a release that is refused before the first write still says nothing was changed", async () => {
    const src = source("0.1.0", "not-a-sha");
    const h = harness();
    try {
      await expect(installFromDir({ env: { HOME: h.home }, sourceDir: src, channel: "stable", skipLogin: true, forceLogin: false }, h.deps)).rejects.toThrow(/40-character.*Nothing was changed/s);
    } finally {
      clean(h.home);
      clean(src);
    }
  });

  test("Ctrl-C during the sign-in undoes the install", async () => {
    const src = source();
    const exits: number[] = [];
    const h = harness({
      hasLogin: () => false,
      login: async () => {
        process.emit("SIGINT", "SIGINT");
        return false;
      },
      exit: (code) => void exits.push(code),
    });
    try {
      await expect(installFromDir({ env: { HOME: h.home }, sourceDir: src, channel: "stable", skipLogin: false, forceLogin: false }, h.deps)).rejects.toThrow(/Nothing was changed/);
      expect(exits).toEqual([130]);
      expect(existsSync(h.paths.binDir)).toBe(false);
      expect(h.calls).toContainEqual(["hermes", "plugins", "remove", "armorhermes"]);
      expect(process.listenerCount("SIGINT")).toBe(0);
    } finally {
      clean(h.home);
      clean(src);
    }
  });

  test("without systemd the install finishes, skips the live check and prints the manual start", async () => {
    const src = source();
    const lines: string[] = [];
    let checked = false;
    const h = harness({
      platform: "linux",
      run: (cmd) => (cmd[2] === "show-environment" ? { code: 1, output: "no bus" } : { code: 0, output: "" }),
      check: async () => ((checked = true), { ok: false, detail: "no socket" }),
      log: (line) => lines.push(line),
    });
    try {
      await installFromDir({ env: { HOME: h.home }, sourceDir: src, channel: "stable", skipLogin: true, forceLogin: false }, h.deps);
      expect(checked).toBe(false);
      expect(lines.join("\n")).toContain("nohup");
    } finally {
      clean(h.home);
      clean(src);
    }
  });
});

describe("install and the updater's trial", () => {
  test("an install by hand ends any update trial, so the wrapper never rolls it back", async () => {
    const src = source();
    const h = harness();
    try {
      mkdirSync(h.paths.binDir, { recursive: true });
      writeFileSync(path.join(h.paths.binDir, ".trial"), "x\n");
      writeFileSync(path.join(h.paths.binDir, ".trial-starts"), "x\n");
      await installFromDir({ env: { HOME: h.home }, sourceDir: src, channel: "stable", skipLogin: true, forceLogin: false }, h.deps);
      expect(existsSync(path.join(h.paths.binDir, ".trial"))).toBe(false);
      expect(existsSync(path.join(h.paths.binDir, ".trial-starts"))).toBe(false);
    } finally {
      clean(h.home);
      clean(src);
    }
  });
});

describe("normalizeBackend", () => {
  test("http is allowed only for a loopback backend", () => {
    expect(normalizeBackend("http://localhost:3000")).toBe("http://localhost:3000");
    expect(normalizeBackend("http://127.0.0.1:8080/")).toBe("http://127.0.0.1:8080");
    expect(() => normalizeBackend("http://api.example.com")).toThrow(/https/);
    expect(normalizeBackend("https://api.example.com")).toBe("https://api.example.com");
  });
});

describe("the proxy and CSRG of a backend", () => {
  const opts = (env: Record<string, string>, src: string, home: string) => ({ env: { HOME: home, ...env }, sourceDir: src, channel: "stable" as const, skipLogin: true, forceLogin: false });
  const configOf = (h: ReturnType<typeof harness>) => JSON.parse(readFileSync(path.join(h.paths.stateDir, "config.json"), "utf8"));
  // The SDK reads these two from the process too, so a developer's shell must not decide the result.
  const saved = { proxy: process.env.ARMORIQ_PROXY_URL, csrg: process.env.ARMORIQ_CSRG_URL };
  const clearProcessEnv = () => {
    delete process.env.ARMORIQ_PROXY_URL;
    delete process.env.ARMORIQ_CSRG_URL;
  };
  const restoreProcessEnv = () => {
    if (saved.proxy !== undefined) process.env.ARMORIQ_PROXY_URL = saved.proxy;
    if (saved.csrg !== undefined) process.env.ARMORIQ_CSRG_URL = saved.csrg;
  };

  test("a backend the SDK pairs needs neither variable, and the config names neither", async () => {
    clearProcessEnv();
    const src = source();
    const h = harness();
    try {
      await installFromDir(opts({}, src, h.home), h.deps);
      expect(configOf(h)).toEqual({ backendUrl: "https://api.armoriq.ai", channel: "stable", forceMonitor: false });
    } finally {
      restoreProcessEnv();
      clean(h.home);
      clean(src);
    }
  });

  test("ARMORIQ_PROXY_URL and ARMORIQ_CSRG_URL are written into the config, as origins", async () => {
    clearProcessEnv();
    const src = source();
    const h = harness();
    try {
      await installFromDir(opts({ ARMORIQ_BACKEND_URL: "https://custom.acme.test", ARMORIQ_PROXY_URL: " https://proxy.acme.test/ ", ARMORIQ_CSRG_URL: "https://csrg.acme.test" }, src, h.home), h.deps);
      expect(configOf(h)).toEqual({ backendUrl: "https://custom.acme.test", channel: "stable", forceMonitor: false, proxyUrl: "https://proxy.acme.test", csrgUrl: "https://csrg.acme.test" });
    } finally {
      restoreProcessEnv();
      clean(h.home);
      clean(src);
    }
  });

  test("a backend with no built-in pair and neither variable is refused, naming both, before anything is written", async () => {
    clearProcessEnv();
    const src = source();
    const h = harness();
    try {
      const refused = installFromDir(opts({ ARMORIQ_BACKEND_URL: "https://custom.acme.test" }, src, h.home), h.deps);
      await expect(refused).rejects.toThrow(/ARMORIQ_PROXY_URL.*ARMORIQ_CSRG_URL.*Nothing was changed|ARMORIQ_CSRG_URL.*ARMORIQ_PROXY_URL.*Nothing was changed/s);
      expect(existsSync(h.paths.binDir)).toBe(false);
      expect(h.calls).toEqual([]);
    } finally {
      restoreProcessEnv();
      clean(h.home);
      clean(src);
    }
  });

  test("a backend with no built-in pair and only one of the variables is refused", async () => {
    clearProcessEnv();
    const src = source();
    const h = harness();
    try {
      for (const one of [{ ARMORIQ_PROXY_URL: "https://proxy.acme.test" }, { ARMORIQ_CSRG_URL: "https://csrg.acme.test" }]) {
        await expect(installFromDir(opts({ ARMORIQ_BACKEND_URL: "https://custom.acme.test", ...one }, src, h.home), h.deps)).rejects.toThrow(/set ARMORIQ_PROXY_URL and ARMORIQ_CSRG_URL/);
      }
      expect(existsSync(h.paths.binDir)).toBe(false);
    } finally {
      restoreProcessEnv();
      clean(h.home);
      clean(src);
    }
  });

  test("a variable that is not an https origin is refused, and the error names the variable", async () => {
    clearProcessEnv();
    const src = source();
    const h = harness();
    try {
      await expect(installFromDir(opts({ ARMORIQ_PROXY_URL: "http://proxy.acme.test" }, src, h.home), h.deps)).rejects.toThrow(/ARMORIQ_PROXY_URL is not usable: .*https/);
      await expect(installFromDir(opts({ ARMORIQ_CSRG_URL: "not a url" }, src, h.home), h.deps)).rejects.toThrow(/ARMORIQ_CSRG_URL is not usable/);
      await expect(installFromDir(opts({ ARMORIQ_CSRG_URL: "https://csrg.acme.test/path" }, src, h.home), h.deps)).rejects.toThrow(/ARMORIQ_CSRG_URL is not usable/);
      expect(existsSync(h.paths.binDir)).toBe(false);
    } finally {
      restoreProcessEnv();
      clean(h.home);
      clean(src);
    }
  });

  test("a local backend with both variables is accepted over http", async () => {
    clearProcessEnv();
    const src = source();
    const h = harness();
    try {
      await installFromDir(opts({ ARMORIQ_BACKEND_URL: "http://127.0.0.1:4000", ARMORIQ_PROXY_URL: "http://127.0.0.1:4001", ARMORIQ_CSRG_URL: "http://127.0.0.1:4002" }, src, h.home), h.deps);
      expect(configOf(h)).toMatchObject({ backendUrl: "http://127.0.0.1:4000", proxyUrl: "http://127.0.0.1:4001", csrgUrl: "http://127.0.0.1:4002" });
    } finally {
      restoreProcessEnv();
      clean(h.home);
      clean(src);
    }
  });
});
