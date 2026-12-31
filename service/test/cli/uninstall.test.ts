import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { saveLoginProfile } from "@armoriq/sdk";
import { loadLoginContext } from "@armoriq/sdk/plugin";
import { resolvePaths } from "../../src/paths.ts";
import { sandboxHome } from "../daemon/sandbox.ts";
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
  test("removes the service, plugin and binaries but keeps the login and data", async () => {
    const h = makeHome();
    const t = harness(h.home, h.managed);
    try {
      await uninstallFromHome({ env: t.env, purge: false, logout: false }, t.deps);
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

  test("--purge deletes the product data but still keeps the credential store", async () => {
    const h = makeHome();
    const t = harness(h.home, h.managed);
    try {
      await uninstallFromHome({ env: t.env, purge: true, logout: false }, t.deps);
      expect(existsSync(h.paths.stateDir)).toBe(false);
      expect(existsSync(path.join(h.home, ".armoriq", "credentials.json"))).toBe(true);
    } finally {
      clean(h.home);
    }
  });

  test("--logout removes only the ArmorHermes profile for the configured backend", async () => {
    const h = makeHome({ channel: "dev" });
    const t = harness(h.home, h.managed);
    try {
      await uninstallFromHome({ env: t.env, purge: false, logout: true }, t.deps);
      expect(t.logouts).toEqual(["https://staging-api.armoriq.ai"]);
      expect(existsSync(path.join(h.home, ".armoriq", "credentials.json"))).toBe(true);
    } finally {
      clean(h.home);
    }
  });

  test("under an org lock it stops with the admin message and changes nothing", async () => {
    const h = makeHome({ locked: true });
    const t = harness(h.home, h.managed);
    try {
      await expect(uninstallFromHome({ env: t.env, purge: true, logout: true }, t.deps)).rejects.toThrow(/Ask your admin to run the installer with --org-remove first/);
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

describe("orgLocked reads plugins.enabled", () => {
  const cases: [string, boolean][] = [
    ["plugins:\n  enabled:\n  - armorhermes\n  disabled: []\n", true],
    ["plugins:\n  enabled:\n    - armorhermes  # pinned by IT\n", true],
    ["plugins:\n  enabled: [other, 'armorhermes']\n", true],
    ['plugins:\n  enabled:\n    - "armorhermes"\n', true],
    ["plugins:\n  enabled:\n    - other\n  disabled:\n    - armorhermes\n", false],
    ["plugins:\n  disabled: [- armorhermes]\n", false],
    ["plugins:\n  enabled:\n    - armorhermes-extra\n", false],
    ["other:\n  enabled:\n    - armorhermes\n", false],
    ["plugins:\n  entries:\n    x:\n      enabled:\n        - armorhermes\n", false],
  ];
  for (const [text, locked] of cases) {
    test(`${locked ? "locked" : "not locked"}: ${JSON.stringify(text)}`, () => {
      const dir = mkdtempSync(path.join(tmpdir(), "armorhermes-managed-"));
      try {
        writeFileSync(path.join(dir, "config.yaml"), text);
        expect(orgLocked({ HERMES_MANAGED_DIR: dir })).toBe(locked);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});

describe("uninstall order", () => {
  test("a failed plugin removal changes nothing and names the manual command", async () => {
    const { home, paths, managed } = makeHome();
    mkdirSync(path.join(home, ".hermes", "plugins", "armorhermes"), { recursive: true });
    const h = harness(home, managed, { run: (cmd) => (cmd[2] === "remove" ? { code: 1, output: "locked file" } : { code: 0, output: "" }) });
    try {
      await expect(uninstallFromHome({ env: h.env, purge: false, logout: false }, h.deps)).rejects.toThrow(/hermes plugins remove armorhermes.*Nothing was changed/s);
      expect(existsSync(paths.binDir)).toBe(true);
    } finally {
      clean(home);
    }
  });

  test("the plugin is removed before the service and the binaries", async () => {
    const { home, managed } = makeHome();
    const h = harness(home, managed);
    try {
      await uninstallFromHome({ env: h.env, purge: false, logout: false }, h.deps);
      const remove = h.calls.findIndex((cmd) => cmd[2] === "remove");
      const bootout = h.calls.findIndex((cmd) => cmd[1] === "bootout");
      expect(remove).toBeGreaterThanOrEqual(0);
      expect(remove).toBeLessThan(bootout);
    } finally {
      clean(home);
    }
  });

  test("--purge also deletes the anonymous ping's claim files", async () => {
    const { home, managed } = makeHome();
    const reach = path.join(home, ".armoriq", "reach", "v1", "armorhermes");
    mkdirSync(path.join(reach, "production"), { recursive: true });
    mkdirSync(path.join(home, ".armoriq", "reach", "v1", "otherproduct"), { recursive: true });
    const h = harness(home, managed);
    try {
      await uninstallFromHome({ env: h.env, purge: true, logout: false }, h.deps);
      expect(existsSync(reach)).toBe(false);
      expect(existsSync(path.join(home, ".armoriq", "reach", "v1", "otherproduct"))).toBe(true);
    } finally {
      clean(home);
    }
  });
});


describe("uninstall --logout through the SDK", () => {
  test("removes the ArmorHermes profile for the configured backend and no other", async () => {
    const sandbox = sandboxHome();
    const h = makeHome({ channel: "dev" });
    try {
      for (const [backend, product] of [["https://staging-api.armoriq.ai", "armorhermes"], ["https://staging-api.armoriq.ai", "armorclaude"]] as const) {
        saveLoginProfile({ backend, product, apiKey: `ak_${product}`, email: "dev@acme.test", userId: "u", orgId: "o" });
      }
      const t = harness(h.home, h.managed);
      delete (t.deps as { logout?: unknown }).logout;
      await uninstallFromHome({ env: t.env, purge: false, logout: true }, t.deps);
      expect(loadLoginContext({ backend: "https://staging-api.armoriq.ai", product: "armorhermes" })?.profile).toBeUndefined();
      expect(loadLoginContext({ backend: "https://staging-api.armoriq.ai", product: "armorclaude" })?.profile?.apiKey).toBe("ak_armorclaude");
    } finally {
      clean(h.home);
      sandbox.cleanup();
    }
  });
});
