import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pluginSource, takeUpdateNotice, createUpdater, type UpdaterDeps } from "../../src/daemon/update.ts";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const OLD = "fedcba9876543210fedcba9876543210fedcba98";
const sha256 = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");

function makeArchive(version: string, pluginSha = SHA): { dir: string; file: string; bytes: Buffer } {
  const dir = mkdtempSync(path.join(tmpdir(), "armorhermes-archive-"));
  writeFileSync(path.join(dir, "armorhermes-service"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  writeFileSync(path.join(dir, "armorhermes-service.js"), `// ${version}\n`);
  writeFileSync(path.join(dir, "release.json"), `${JSON.stringify({ schemaVersion: 1, version, pluginSha, nodeMin: 22, builtAt: "2026-01-01T00:00:00.000Z" })}\n`);
  const file = path.join(dir, `armorhermes-${version}.tar.gz`);
  const result = Bun.spawnSync(["tar", "-czf", file, "-C", dir, "armorhermes-service", "armorhermes-service.js", "release.json"], { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return { dir, file, bytes: readFileSync(file) };
}

function binDir(version = "0.1.0"): string {
  const dir = mkdtempSync(path.join(tmpdir(), "armorhermes-bin-"));
  writeFileSync(path.join(dir, "armorhermes-service"), "#!/bin/sh\n# old\n", { mode: 0o755 });
  writeFileSync(path.join(dir, "armorhermes-service.js"), "// old\n");
  writeFileSync(path.join(dir, "release.json"), `${JSON.stringify({ schemaVersion: 1, version, pluginSha: OLD, nodeMin: 22, builtAt: "2025-01-01T00:00:00.000Z" })}\n`);
  return dir;
}

function releaseServer(archive: { file: string; bytes: Buffer }, version = "0.2.0", sum = sha256(archive.bytes)) {
  const name = `armorhermes-${version}.tar.gz`;
  const state = { fetches: 0, sums: `${sum}  ${name}\n`, body: archive.bytes as Uint8Array, tag: `v${version}` };
  const fetch = async (url: string | URL | Request): Promise<Response> => {
    state.fetches += 1;
    const href = String(url);
    if (href.endsWith("/releases/latest") || href.endsWith("/releases/tags/dev-latest")) {
      return Response.json({ tag_name: state.tag, assets: [{ name, browser_download_url: "https://dl/archive" }, { name: "SHA256SUMS", browser_download_url: "https://dl/sums" }] });
    }
    if (href === "https://dl/sums") return new Response(state.sums);
    if (href === "https://dl/archive") return new Response(state.body as unknown as BodyInit);
    return new Response("not found", { status: 404 });
  };
  return { fetch, state };
}

function fixture(over: Partial<UpdaterDeps> = {}, options: { version?: string; pluginSource?: "installer" | "catalog" | "unknown" } = {}) {
  const archive = makeArchive("0.2.0");
  const dataDir = mkdtempSync(path.join(tmpdir(), "armorhermes-update-"));
  const bin = binDir();
  const restarts: string[] = [];
  const calls: string[][] = [];
  const server = releaseServer(archive, options.version ?? "0.2.0");
  const deps: UpdaterDeps = {
    channel: "stable",
    dataDir,
    binDir: bin,
    current: "0.1.0",
    fetch: server.fetch,
    exec: (cmd) => {
      calls.push([...cmd]);
      return { code: 0, output: "" };
    },
    now: () => 0,
    apiUrl: "https://api.test/repos/armoriq/armorHermes",
    pluginSource: () => options.pluginSource ?? "installer",
    onRestart: (version) => restarts.push(version),
    ...over,
  };
  const clean = () => {
    for (const dir of [archive.dir, dataDir, bin]) rmSync(dir, { recursive: true, force: true });
  };
  return { deps, dataDir, bin, restarts, calls, server, archive, clean };
}

describe("the updater", () => {
  test("a newer stable version is verified, swapped into bin and asks for a restart", async () => {
    const f = fixture();
    try {
      const result = await createUpdater(f.deps).check();
      expect(result).toEqual({ kind: "updated", version: "0.2.0" });
      expect(readFileSync(path.join(f.bin, "armorhermes-service.js"), "utf8")).toBe("// 0.2.0\n");
      expect(JSON.parse(readFileSync(path.join(f.bin, "release.json"), "utf8")).version).toBe("0.2.0");
      expect(f.restarts).toEqual(["0.2.0"]);
      expect(takeUpdateNotice(f.dataDir)).toContain("ArmorHermes updated to 0.2.0");
      expect(takeUpdateNotice(f.dataDir)).toBe(null);
    } finally {
      f.clean();
    }
  });

  test("the same or an older version does nothing", async () => {
    const f = fixture({}, { version: "0.1.0" });
    try {
      expect(await createUpdater(f.deps).check()).toEqual({ kind: "no_update", latest: "0.1.0" });
      expect(readFileSync(path.join(f.bin, "armorhermes-service.js"), "utf8")).toBe("// old\n");
      expect(f.restarts).toEqual([]);
    } finally {
      f.clean();
    }
  });

  test("a bad checksum leaves bin untouched", async () => {
    const f = fixture();
    f.server.state.sums = `${"0".repeat(64)}  armorhermes-0.2.0.tar.gz\n`;
    try {
      const result = await createUpdater(f.deps).check();
      expect(result.kind).toBe("rejected");
      expect(readFileSync(path.join(f.bin, "armorhermes-service.js"), "utf8")).toBe("// old\n");
      expect(f.restarts).toEqual([]);
    } finally {
      f.clean();
    }
  });

  test("a truncated download leaves bin untouched", async () => {
    const f = fixture();
    f.server.state.body = f.archive.bytes.subarray(0, 40);
    try {
      const result = await createUpdater(f.deps).check();
      expect(result.kind).toBe("rejected");
      expect(readFileSync(path.join(f.bin, "armorhermes-service.js"), "utf8")).toBe("// old\n");
    } finally {
      f.clean();
    }
  });

  test("ARMORHERMES_NO_AUTO_UPDATE=1 never fetches", async () => {
    const f = fixture({ env: { ARMORHERMES_NO_AUTO_UPDATE: "1" } });
    try {
      expect(await createUpdater(f.deps).check()).toEqual({ kind: "opted_out" });
      expect(f.server.state.fetches).toBe(0);
      expect(f.restarts).toEqual([]);
    } finally {
      f.clean();
    }
  });

  test("an installer install is moved to the new plugin commit", async () => {
    const f = fixture({}, { pluginSource: "installer" });
    try {
      await createUpdater(f.deps).check();
      expect(f.calls).toContainEqual(["hermes", "plugins", "install", "armoriq/armorHermes/armorhermes", "--enable", "--force", "--ref", SHA]);
    } finally {
      f.clean();
    }
  });

  test("a catalog install only gets the service update and the notice", async () => {
    const f = fixture({}, { pluginSource: "catalog" });
    try {
      expect((await createUpdater(f.deps).check()).kind).toBe("updated");
      expect(f.calls).toEqual([]);
      expect(takeUpdateNotice(f.dataDir)).toContain("catalog");
    } finally {
      f.clean();
    }
  });

  test("a failed plugin move keeps the new service and retries on the next check", async () => {
    const f = fixture();
    const failing = {
      ...f.deps,
      exec: (cmd: readonly string[]) => {
        f.calls.push([...cmd]);
        return { code: 1, output: "scan blocked" };
      },
    };
    try {
      expect((await createUpdater(failing).check()).kind).toBe("updated");
      expect(readFileSync(path.join(f.bin, "armorhermes-service.js"), "utf8")).toBe("// 0.2.0\n");
      expect(takeUpdateNotice(f.dataDir)).toBe(null);
      f.server.state.tag = "v0.1.0";
      const succeeding = {
        ...f.deps,
        exec: (cmd: readonly string[]) => {
          f.calls.push([...cmd]);
          return { code: 0, output: "" };
        },
      };
      expect(await createUpdater(succeeding).check()).toEqual({ kind: "no_update", latest: "0.1.0" });
      expect(f.calls.filter((c) => c[1] === "plugins")).toHaveLength(2);
      expect(takeUpdateNotice(f.dataDir)).toContain("0.2.0");
    } finally {
      f.clean();
    }
  });
});

describe("pluginSource", () => {
  function home(record: unknown): string {
    const dir = mkdtempSync(path.join(tmpdir(), "armorhermes-hermes-"));
    mkdirSync(path.join(dir, "plugins"), { recursive: true });
    if (record !== null) writeFileSync(path.join(dir, "plugins", ".install-metadata.json"), JSON.stringify(record));
    return dir;
  }

  test("a git install from our repository is the installer's", () => {
    const dir = home({ armorhermes: { pinned: true, revision: SHA, source: "https://github.com/armoriq/armorHermes#armorhermes" } });
    try {
      expect(pluginSource({ HERMES_HOME: dir })).toBe("installer");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a catalog install is recognized by its catalog block or legacy name", () => {
    const modern = home({ armorhermes: { pinned: true, revision: SHA, source: "https://github.com/armoriq/armorHermes#armorhermes", catalog: { name: "armorhermes", repo: "armoriq/armorHermes", sha: SHA, pin: SHA } } });
    const legacy = home({ armorhermes: { pinned: true, revision: SHA, source: "https://github.com/armoriq/armorHermes#armorhermes", catalog_name: "armorhermes" } });
    try {
      expect(pluginSource({ HERMES_HOME: modern })).toBe("catalog");
      expect(pluginSource({ HERMES_HOME: legacy })).toBe("catalog");
    } finally {
      rmSync(modern, { recursive: true, force: true });
      rmSync(legacy, { recursive: true, force: true });
    }
  });

  test("a missing, malformed or other source is unknown", () => {
    const missing = home(null);
    const other = home({ armorhermes: { pinned: true, revision: SHA, source: "https://github.com/someone/else#plugin" } });
    try {
      expect(pluginSource({ HERMES_HOME: missing })).toBe("unknown");
      expect(pluginSource({ HERMES_HOME: other })).toBe("unknown");
      expect(pluginSource({ HERMES_HOME: path.join(missing, "nope") })).toBe("unknown");
    } finally {
      rmSync(missing, { recursive: true, force: true });
      rmSync(other, { recursive: true, force: true });
    }
  });
});
