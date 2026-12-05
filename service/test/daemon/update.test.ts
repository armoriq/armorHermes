import { describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { releaseHeader } from "../../src/daemon/release-key.ts";
import { pluginSource, takeUpdateNotice, createUpdater, isNewerVersion, realExec, stopRunningCommands, type UpdaterDeps } from "../../src/daemon/update.ts";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const OLD = "fedcba9876543210fedcba9876543210fedcba98";
const sha256 = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");
const KEYS = generateKeyPairSync("ed25519");
const PUBLIC_KEY = KEYS.publicKey.export({ type: "spki", format: "pem" }).toString();
const signed = (text: string) => sign(null, Buffer.from(text), KEYS.privateKey).toString("base64");

function makeArchive(version: string, pluginSha = SHA, builtAt = "2026-01-01T00:00:00.000Z"): { dir: string; file: string; bytes: Buffer } {
  const dir = mkdtempSync(path.join(tmpdir(), "armorhermes-archive-"));
  writeFileSync(path.join(dir, "armorhermes-service"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  writeFileSync(path.join(dir, "armorhermes-service.js"), `// ${version}\n`);
  writeFileSync(path.join(dir, "release.json"), `${JSON.stringify({ schemaVersion: 1, version, pluginSha, nodeMin: 22, builtAt })}\n`);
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

function releaseServer(archive: { file: string; bytes: Buffer }, version = "0.2.0", sum = sha256(archive.bytes), channel = "stable") {
  const name = `armorhermes-${version}.tar.gz`;
  const state = {
    fetches: 0,
    urls: [] as string[],
    sums: `${sum}  ${name}\n`,
    body: archive.bytes as Uint8Array,
    tag: `v${version}`,
    sig: null as string | null,
    // What the release workflow signs into SHA256SUMS; null follows the served channel and tag.
    signedChannel: channel,
    signedTag: null as string | null,
    assets: [
      { name, browser_download_url: "https://dl/archive" },
      { name: "SHA256SUMS", browser_download_url: "https://dl/sums" },
      { name: "SHA256SUMS.sig", browser_download_url: "https://dl/sig" },
    ],
  };
  const fetch = async (url: string | URL | Request): Promise<Response> => {
    state.fetches += 1;
    const href = String(url);
    state.urls.push(href);
    if (href.endsWith("/releases/latest") || href.endsWith("/releases/tags/dev-latest")) {
      return Response.json({ tag_name: state.tag, assets: state.assets });
    }
    const served = `${releaseHeader(state.signedChannel, state.signedTag ?? state.tag)}${state.sums}`;
    if (href === "https://dl/sums") return new Response(served);
    if (href === "https://dl/sig") return new Response(state.sig ?? signed(served));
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
  const server = releaseServer(archive, options.version ?? "0.2.0", undefined, over.channel ?? "stable");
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
    publicKey: PUBLIC_KEY,
    // The staged bundle answers `version` with its release.json version.
    smoke: async (dir) => ({ code: 0, output: JSON.parse(readFileSync(path.join(dir, "release.json"), "utf8")).version }),
    pluginSource: () => options.pluginSource ?? "installer",
    onRestart: (version) => restarts.push(version),
    ...over,
  };
  const clean = () => {
    for (const dir of [archive.dir, dataDir, bin, `${bin}.prev`]) rmSync(dir, { recursive: true, force: true });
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

describe("update safety checks", () => {
  const read = (file: string) => readFileSync(file, "utf8");

  test("a release whose bundle is not the tagged, newer version is rejected", async () => {
    const f = fixture();
    const stale = makeArchive("0.1.0");
    f.server.state.body = stale.bytes;
    f.server.state.sums = `${sha256(stale.bytes)}  armorhermes-0.2.0.tar.gz\n`;
    try {
      const result = await createUpdater(f.deps).check();
      expect(result.kind).toBe("rejected");
      expect(read(path.join(f.bin, "armorhermes-service.js"))).toBe("// old\n");
      expect(f.restarts).toEqual([]);
    } finally {
      rmSync(stale.dir, { recursive: true, force: true });
      f.clean();
    }
  });

  test("an archive that holds another version than its tag is rejected", async () => {
    const f = fixture();
    const other = makeArchive("0.3.0");
    f.server.state.body = other.bytes;
    f.server.state.sums = `${sha256(other.bytes)}  armorhermes-0.2.0.tar.gz\n`;
    try {
      const result = await createUpdater(f.deps).check();
      expect(result.kind === "rejected" && result.reason).toContain("not the tagged 0.2.0");
    } finally {
      rmSync(other.dir, { recursive: true, force: true });
      f.clean();
    }
  });

  test("a stop that lands after the download still swaps nothing", async () => {
    const f = fixture();
    const box: { updater?: ReturnType<typeof createUpdater> } = {};
    const deps: UpdaterDeps = {
      ...f.deps,
      smoke: async () => {
        void box.updater?.stop();
        return { code: 0, output: "0.2.0" };
      },
    };
    box.updater = createUpdater(deps);
    try {
      expect((await box.updater.check()).kind).toBe("unreachable");
      expect(readFileSync(path.join(f.bin, "armorhermes-service.js"), "utf8")).toBe("// old\n");
      expect(f.restarts).toEqual([]);
    } finally {
      f.clean();
    }
  });

  test("SHA256SUMS without a valid signature is rejected", async () => {
    const f = fixture();
    f.server.state.sig = signed("something else");
    const unsigned = fixture();
    unsigned.server.state.assets = unsigned.server.state.assets.filter((asset) => asset.name !== "SHA256SUMS.sig");
    try {
      const bad = await createUpdater(f.deps).check();
      expect(bad.kind === "rejected" && bad.reason).toContain("signature");
      const missing = await createUpdater(unsigned.deps).check();
      expect(missing.kind === "rejected" && missing.reason).toContain("SHA256SUMS.sig");
      expect(readFileSync(path.join(f.bin, "armorhermes-service.js"), "utf8")).toBe("// old\n");
    } finally {
      f.clean();
      unsigned.clean();
    }
  });

  test("a SHA256SUMS signed for the dev channel is refused on stable", async () => {
    const f = fixture();
    f.server.state.signedChannel = "dev";
    try {
      const result = await createUpdater(f.deps).check();
      expect(result.kind === "rejected" && result.reason).toContain("channel");
      expect(readFileSync(path.join(f.bin, "armorhermes-service.js"), "utf8")).toBe("// old\n");
    } finally {
      f.clean();
    }
  });

  test("a SHA256SUMS signed for another tag is refused", async () => {
    const f = fixture();
    f.server.state.signedTag = "v0.1.5";
    try {
      const result = await createUpdater(f.deps).check();
      expect(result.kind === "rejected" && result.reason).toContain("v0.1.5");
    } finally {
      f.clean();
    }
  });

  test("the release key is replaced only together with an update URL override", async () => {
    const f = fixture({ env: { ARMORHERMES_RELEASE_PUBKEY: PUBLIC_KEY } });
    const { publicKey: _key, apiUrl: _api, ...deps } = f.deps;
    const fetch = f.deps.fetch;
    const viaGithub = { ...deps, fetch: (url: string, init: RequestInit) => fetch(String(url).replace("https://api.github.com/repos/armoriq/armorHermes", "https://api.test/x").replace("https://objects.githubusercontent.com/", "https://dl/"), init) } as UpdaterDeps;
    f.server.state.assets = f.server.state.assets.map((asset) => ({ ...asset, browser_download_url: asset.browser_download_url.replace("https://dl/", "https://objects.githubusercontent.com/") }));
    try {
      const result = await createUpdater(viaGithub).check();
      expect(result.kind === "rejected" && result.reason).toContain("signature");
    } finally {
      f.clean();
    }
  });

  test("a bundle that does not start is rejected before the swap", async () => {
    const f = fixture({ smoke: async () => ({ code: 1, output: "SyntaxError" }) });
    try {
      const result = await createUpdater(f.deps).check();
      expect(result.kind).toBe("rejected");
      expect(read(path.join(f.bin, "armorhermes-service.js"))).toBe("// old\n");
    } finally {
      f.clean();
    }
  });

  test("the swap keeps the old bin in bin.prev and marks the new build as on trial", async () => {
    const f = fixture();
    try {
      expect((await createUpdater(f.deps).check()).kind).toBe("updated");
      expect(read(path.join(`${f.bin}.prev`, "armorhermes-service.js"))).toBe("// old\n");
      expect(read(path.join(f.bin, ".trial")).trim()).toBe(`0.2.0:${SHA}:2026-01-01T00:00:00.000Z`);
    } finally {
      f.clean();
    }
  });

  test("a build the wrapper rolled back is not installed again", async () => {
    const f = fixture();
    writeFileSync(path.join(f.bin, ".rejected"), `0.2.0:${SHA}:2026-01-01T00:00:00.000Z\n`);
    try {
      const result = await createUpdater(f.deps).check();
      expect(result.kind).toBe("rejected");
      expect(read(path.join(f.bin, "armorhermes-service.js"))).toBe("// old\n");
    } finally {
      f.clean();
    }
  });

  test("a service that keeps running clears its trial mark", async () => {
    const f = fixture({ healthyMs: 5, env: { ARMORHERMES_NO_AUTO_UPDATE: "1" } });
    writeFileSync(path.join(f.bin, ".trial"), "x\n");
    writeFileSync(path.join(f.bin, ".trial-starts"), "x\n");
    const updater = createUpdater(f.deps);
    try {
      updater.start();
      await Bun.sleep(30);
      expect(existsSync(path.join(f.bin, ".trial"))).toBe(false);
      expect(existsSync(path.join(f.bin, ".trial-starts"))).toBe(false);
    } finally {
      await updater.stop();
      f.clean();
    }
  });

  test("realExec gives up on a command that hangs", async () => {
    const started = Date.now();
    // The second command keeps sh from exec-ing sleep, so sleep is a grandchild holding the pipes.
    const result = await realExec(["sh", "-c", "sleep 5; true"], 100);
    expect(result.code).not.toBe(0);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  test("the timeout also kills what the command started", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "ah-exec-"));
    try {
      const pidFile = path.join(dir, "child.pid");
      await realExec(["sh", "-c", `sleep 30 & echo $! > ${pidFile}; wait`], 200);
      const pid = Number(readFileSync(pidFile, "utf8").trim());
      await Bun.sleep(100);
      expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a command whose child left the process group is still answered after the kill", async () => {
    const started = Date.now();
    const result = await realExec(["sh", "-c", "perl -MPOSIX -e 'POSIX::setsid(); sleep 5' & sleep 5"], 100);
    expect(result.code).toBe(124);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  test("stopping the updater kills the commands it is running", async () => {
    const started = Date.now();
    const running = realExec(["sh", "-c", "sleep 5; true"], 60_000);
    await Bun.sleep(100);
    stopRunningCommands();
    expect((await running).code).not.toBe(0);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  test("a long run of slashes in the API URL is trimmed in linear time", () => {
    const f = fixture();
    try {
      const started = performance.now();
      createUpdater({ ...f.deps, apiUrl: `https://api.example.test${"/".repeat(50_000)}x` });
      expect(performance.now() - started).toBeLessThan(200);
    } finally {
      f.clean();
    }
  });

  test("without an override, a download off GitHub is refused", async () => {
    const f = fixture();
    const fetch = f.deps.fetch;
    const deps = {
      ...f.deps,
      fetch: (url: string, init: RequestInit) => fetch(String(url).replace("https://api.github.com/repos/armoriq/armorHermes", "https://api.test/x"), init),
    };
    delete (deps as { apiUrl?: string }).apiUrl;
    try {
      const result = await createUpdater(deps).check();
      expect(result.kind).toBe("rejected");
      expect(f.server.state.urls).not.toContain("https://dl/archive");
    } finally {
      f.clean();
    }
  });

  test("a plain http API is refused", async () => {
    const f = fixture({ apiUrl: "http://api.test/repos/armoriq/armorHermes" });
    try {
      expect((await createUpdater(f.deps).check()).kind).toBe("unreachable");
      expect(f.server.state.fetches).toBe(0);
    } finally {
      f.clean();
    }
  });

  test("a stable release with two archives uses the one named for its tag", async () => {
    const f = fixture();
    f.server.state.assets = [{ name: "armorhermes-0.1.9.tar.gz", browser_download_url: "https://dl/other" }, ...f.server.state.assets];
    try {
      expect((await createUpdater(f.deps).check()).kind).toBe("updated");
      expect(f.server.state.urls).not.toContain("https://dl/other");
    } finally {
      f.clean();
    }
  });

  test("a dev release with two archives is refused", async () => {
    const f = fixture({ channel: "dev" });
    f.server.state.tag = "dev-latest";
    f.server.state.assets = [{ name: "armorhermes-0.1.9.tar.gz", browser_download_url: "https://dl/other" }, ...f.server.state.assets];
    try {
      const result = await createUpdater(f.deps).check();
      expect(result.kind === "rejected" && result.reason).toContain("2 archives");
    } finally {
      f.clean();
    }
  });

  test("a dev build older than the installed one is not installed", async () => {
    const f = fixture({ channel: "dev" });
    const older = makeArchive("0.2.0", SHA, "2024-01-01T00:00:00.000Z");
    f.server.state.tag = "dev-latest";
    f.server.state.body = older.bytes;
    f.server.state.sums = `${sha256(older.bytes)}  armorhermes-0.2.0.tar.gz\n`;
    try {
      expect((await createUpdater(f.deps).check()).kind).toBe("rejected");
      expect(read(path.join(f.bin, "armorhermes-service.js"))).toBe("// old\n");
    } finally {
      rmSync(older.dir, { recursive: true, force: true });
      f.clean();
    }
  });

  test("stop aborts a download in flight and nothing is swapped", async () => {
    const f = fixture();
    const fetch = f.deps.fetch;
    const deps: UpdaterDeps = {
      ...f.deps,
      fetch: (url, init) =>
        url === "https://dl/archive"
          ? new Promise<Response>((_, reject) => init.signal?.addEventListener("abort", () => reject(new Error("aborted"))))
          : fetch(url, init),
    };
    const updater = createUpdater(deps);
    try {
      const pending = updater.check();
      await Bun.sleep(20);
      await updater.stop();
      expect((await pending).kind).toBe("unreachable");
      expect(read(path.join(f.bin, "armorhermes-service.js"))).toBe("// old\n");
      expect(f.restarts).toEqual([]);
    } finally {
      f.clean();
    }
  });

  test("a pending plugin commit that is not a SHA is never passed to hermes", async () => {
    const f = fixture({}, { version: "0.1.0" });
    writeFileSync(path.join(f.dataDir, "update.json"), JSON.stringify({ pendingPluginSha: "--upgrade-everything" }));
    try {
      await createUpdater(f.deps).check();
      expect(f.calls).toEqual([]);
    } finally {
      f.clean();
    }
  });

  test("an install of unknown origin gets a notice that claims no plugin move", async () => {
    const f = fixture({}, { pluginSource: "unknown" });
    try {
      await createUpdater(f.deps).check();
      expect(takeUpdateNotice(f.dataDir)).toBe("ArmorHermes service updated to 0.2.0.");
    } finally {
      f.clean();
    }
  });

  test("a download larger than the cap is refused before it is read", async () => {
    const f = fixture();
    const fetch = f.deps.fetch;
    const deps: UpdaterDeps = {
      ...f.deps,
      fetch: async (url, init) => (url === "https://dl/archive" ? new Response("x", { headers: { "content-length": String(1024 ** 3) } }) : fetch(url, init)),
    };
    try {
      const result = await createUpdater(deps).check();
      expect(result.kind === "rejected" && result.reason).toContain("larger than");
    } finally {
      f.clean();
    }
  });

  test("a recent check makes the first check after a restart wait for the interval", async () => {
    const f = fixture({ now: () => 1_000_000, firstCheckMs: 1, intervalMs: 60_000 });
    writeFileSync(path.join(f.dataDir, "update.json"), JSON.stringify({ lastCheckedAt: 1_000_000 - 1000 }));
    const updater = createUpdater(f.deps);
    try {
      updater.start();
      await Bun.sleep(30);
      expect(f.server.state.fetches).toBe(0);
    } finally {
      await updater.stop();
      f.clean();
    }
  });

  test("a check that fails outside the network path is logged", async () => {
    const warnings: string[] = [];
    const f = fixture({ firstCheckMs: 1, log: { info: () => {}, warn: (m) => void warnings.push(m), error: () => {} } });
    const file = path.join(f.dataDir, "not-a-dir");
    writeFileSync(file, "");
    const updater = createUpdater({ ...f.deps, dataDir: file });
    try {
      updater.start();
      await Bun.sleep(50);
      expect(warnings).toContain("update check failed");
    } finally {
      await updater.stop();
      f.clean();
    }
  });

  test("a release candidate is older than its release", () => {
    expect(isNewerVersion("1.2.3", "1.2.3-rc1")).toBe(true);
    expect(isNewerVersion("1.2.3-rc1", "1.2.3")).toBe(false);
    expect(isNewerVersion("1.2.3-rc2", "1.2.3-rc1")).toBe(false);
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
