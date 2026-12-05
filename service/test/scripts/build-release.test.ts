import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildRelease } from "../../scripts/build-release.ts";

const SHA = "0123456789abcdef0123456789abcdef01234567";

function tempDir(): string {
  return mkdtempSync(path.join(tmpdir(), "armorhermes-release-"));
}

function tar(args: string[], cwd: string): string {
  const result = Bun.spawnSync(["tar", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(`tar ${args.join(" ")} failed: ${result.stderr.toString()}`);
  return result.stdout.toString();
}

describe("buildRelease", () => {
  test("archive holds exactly the wrapper, the bundle, release.json and the org lock", () => {
    const out = tempDir();
    try {
      const built = buildRelease({ out, version: "1.2.3", pluginSha: SHA });
      const entries = tar(["-tzf", path.basename(built.archive)], out).trim().split("\n").sort();
      expect(entries).toEqual(["armorhermes-service", "armorhermes-service.js", "org_lock.py", "release.json"]);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  test("the wrapper is executable inside the archive", () => {
    const out = tempDir();
    const unpacked = tempDir();
    try {
      const built = buildRelease({ out, version: "1.2.3", pluginSha: SHA });
      tar(["-xzf", built.archive, "-C", unpacked], out);
      const mode = statSync(path.join(unpacked, "armorhermes-service")).mode & 0o777;
      expect(mode).toBe(0o755);
    } finally {
      rmSync(out, { recursive: true, force: true });
      rmSync(unpacked, { recursive: true, force: true });
    }
  });

  test("release.json records the schema, version, plugin commit and Node floor", () => {
    const out = tempDir();
    const unpacked = tempDir();
    try {
      const built = buildRelease({ out, version: "1.2.3", pluginSha: SHA });
      tar(["-xzf", built.archive, "-C", unpacked], out);
      const release = JSON.parse(readFileSync(path.join(unpacked, "release.json"), "utf8")) as Record<string, unknown>;
      expect(release.schemaVersion).toBe(1);
      expect(release.version).toBe("1.2.3");
      expect(release.pluginSha).toBe(SHA);
      expect(release.nodeMin).toBe(22);
      expect(Number.isNaN(Date.parse(String(release.builtAt)))).toBe(false);
    } finally {
      rmSync(out, { recursive: true, force: true });
      rmSync(unpacked, { recursive: true, force: true });
    }
  });

  test("SHA256SUMS matches the archive", () => {
    const out = tempDir();
    try {
      const built = buildRelease({ out, version: "1.2.3", pluginSha: SHA });
      const digest = createHash("sha256").update(readFileSync(built.archive)).digest("hex");
      const sums = readFileSync(built.sums, "utf8");
      expect(sums).toBe(`${digest}  ${path.basename(built.archive)}\n`);
      expect(existsSync(built.archive)).toBe(true);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  test("a short plugin commit is refused before anything is written", () => {
    const out = tempDir();
    try {
      expect(() => buildRelease({ out, version: "1.2.3", pluginSha: SHA.slice(0, 39) })).toThrow(/40-character|40 hex/i);
      expect(existsSync(path.join(out, "armorhermes-1.2.3.tar.gz"))).toBe(false);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  test("a non-hex plugin commit is refused", () => {
    const out = tempDir();
    try {
      expect(() => buildRelease({ out, version: "1.2.3", pluginSha: "z".repeat(40) })).toThrow(/40-character|40 hex/i);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  test("an empty version is refused", () => {
    const out = tempDir();
    try {
      expect(() => buildRelease({ out, version: " ", pluginSha: SHA })).toThrow(/version/i);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });
});
