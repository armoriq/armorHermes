import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import pkg from "../../package.json" with { type: "json" };
import { runCli, type CliDeps } from "../../src/cli/main.ts";

function deps(home = mkdtempSync(path.join(tmpdir(), "armorhermes-cli-"))): { deps: CliDeps; out: string[]; err: string[]; home: string } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    home,
    out,
    err,
    deps: {
      env: { HOME: home, HERMES_MANAGED_DIR: path.join(home, "managed") },
      platform: "darwin",
      run: () => ({ code: 0, output: "" }),
      out: (line) => out.push(line),
      err: (line) => err.push(line),
      uid: 501,
      logout: () => {},
    },
  };
}

describe("the service CLI", () => {
  test("version prints the package version", async () => {
    const d = deps();
    try {
      expect(await runCli(["version"], d.deps)).toBe(0);
      expect(d.out).toEqual([pkg.version]);
    } finally {
      rmSync(d.home, { recursive: true, force: true });
    }
  });

  test("help lists the commands", async () => {
    const d = deps();
    try {
      expect(await runCli(["help"], d.deps)).toBe(0);
      expect(d.out.join("\n")).toContain("armorhermes-service service install|uninstall|status");
      expect(d.out.join("\n")).toContain("armorhermes-service check");
    } finally {
      rmSync(d.home, { recursive: true, force: true });
    }
  });

  test("an unknown command fails with the usage text", async () => {
    const d = deps();
    try {
      expect(await runCli(["wat"], d.deps)).toBe(2);
      expect(d.err.join("\n")).toContain("unknown command: wat");
    } finally {
      rmSync(d.home, { recursive: true, force: true });
    }
  });

  test("service with no action fails with the usage text", async () => {
    const d = deps();
    try {
      expect(await runCli(["service"], d.deps)).toBe(2);
      expect(d.err.join("\n")).toContain("service install|uninstall|status");
    } finally {
      rmSync(d.home, { recursive: true, force: true });
    }
  });

  test("service status reports a unit that was never installed", async () => {
    const d = deps();
    try {
      expect(await runCli(["service", "status"], d.deps)).toBe(0);
      expect(d.out).toEqual(["missing"]);
    } finally {
      rmSync(d.home, { recursive: true, force: true });
    }
  });

  test("uninstall prints what it kept", async () => {
    const d = deps();
    try {
      expect(await runCli(["uninstall"], d.deps)).toBe(0);
      expect(d.out.join("\n")).toContain("the login and data are kept");
    } finally {
      rmSync(d.home, { recursive: true, force: true });
    }
  });

  test("uninstall under an org lock fails with the admin message", async () => {
    const d = deps();
    try {
      mkdirSync(path.join(d.home, "managed"), { recursive: true });
      writeFileSync(path.join(d.home, "managed", "config.yaml"), "plugins:\n  enabled:\n    - armorhermes\n");
      expect(await runCli(["uninstall"], d.deps)).toBe(1);
      expect(d.err.join("\n")).toContain("Ask your admin");
    } finally {
      rmSync(d.home, { recursive: true, force: true });
    }
  });

  test("an unknown flag is a usage error with exit 2", async () => {
    const d = deps();
    try {
      expect(await runCli(["install", "--from", "/x", "--nope"], d.deps)).toBe(2);
      expect(await runCli(["uninstall", "--nope"], d.deps)).toBe(2);
      expect(d.err.join("\n")).toContain("--nope");
    } finally {
      rmSync(d.home, { recursive: true, force: true });
    }
  });

  test("uninstall says exactly what it kept", async () => {
    const cases: [string[], string][] = [
      [["uninstall", "--logout"], "ArmorHermes is uninstalled and signed out; its data is kept."],
      [["uninstall", "--purge"], "ArmorHermes is uninstalled and its data is deleted; the login is kept."],
      [["uninstall", "--purge", "--logout"], "ArmorHermes is uninstalled, signed out and its data is deleted."],
    ];
    for (const [argv, line] of cases) {
      const d = deps();
      try {
        expect(await runCli(argv, d.deps)).toBe(0);
        expect(d.out).toContain(line);
      } finally {
        rmSync(d.home, { recursive: true, force: true });
      }
    }
  });
});
