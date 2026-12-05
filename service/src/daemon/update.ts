// Self-update: every six hours the service asks GitHub for the channel's release, verifies the
// archive against its SHA256SUMS, swaps its own bundle into bin/, moves the plugin pin for an
// installer install (a catalog install is never moved), records a one-time notice and asks the
// caller to restart. launchd and systemd restart on the non-zero exit code.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { stripTrailingSlashes } from "../adapter/backend-http.ts";
import type { Log } from "../core/types.ts";
import type { Env } from "../paths.ts";
import { PUBLIC_KEY_ENV, RELEASE_PUBLIC_KEY, releaseScope, verifySums } from "./release-key.ts";

export const REPO = "armoriq/armorHermes";
export const GITHUB_API = `https://api.github.com/repos/${REPO}`;
export const NO_AUTO_UPDATE_ENV = "ARMORHERMES_NO_AUTO_UPDATE";
export const API_URL_ENV = "ARMORHERMES_UPDATE_API_URL";
export const DEV_TAG = "dev-latest";
export const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const FIRST_CHECK_MS = 60_000;
export const RESTART_EXIT_CODE = 75;
export const PLUGIN_SOURCE = "armoriq/armorHermes/armorhermes";
export const ARCHIVE_FILES = ["armorhermes-service", "armorhermes-service.js", "release.json"] as const;
const EXECUTABLE: ReadonlySet<string> = new Set(["armorhermes-service"]);
const PLUGIN_SHA = /^[0-9a-f]{40}$/;
const TIMEOUT_MS = 5_000;
const DOWNLOAD_TIMEOUT_MS = 120_000;
export const EXEC_TIMEOUT_MS = 120_000;
export const HEALTHY_MS = 60_000;
export const MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024;
// Without an override every request stays on GitHub: the API, release pages and asset storage.
const GITHUB_HOST = /^(?:api\.github\.com|github\.com|(?:[a-z0-9-]+\.)*githubusercontent\.com)$/i;
// The wrapper rolls back to <bin>.prev when a build on trial keeps failing to start; see build.ts.
export const TRIAL_FILE = ".trial";
export const TRIAL_STARTS_FILE = ".trial-starts";
export const REJECTED_FILE = ".rejected";

export type Channel = "stable" | "dev";
export interface ExecResult {
  readonly code: number;
  readonly output: string;
}
export type Exec = (cmd: readonly string[]) => ExecResult | Promise<ExecResult>;
export type PluginSource = "installer" | "catalog" | "unknown";

export type CheckResult =
  | { readonly kind: "opted_out" }
  | { readonly kind: "not_installed" }
  | { readonly kind: "unreachable"; readonly reason: string }
  | { readonly kind: "no_update"; readonly latest: string }
  | { readonly kind: "rejected"; readonly latest: string; readonly reason: string }
  | { readonly kind: "updated"; readonly version: string };

export interface UpdaterDeps {
  readonly channel: Channel;
  readonly dataDir: string;
  readonly binDir: string;
  readonly current: string;
  readonly fetch: (input: string, init: RequestInit) => Promise<Response>;
  readonly exec: Exec;
  readonly now: () => number;
  readonly env?: Env;
  readonly log?: Log;
  readonly apiUrl?: string;
  readonly pluginSource?: () => PluginSource;
  readonly onRestart?: (version: string) => void;
  readonly intervalMs?: number;
  readonly firstCheckMs?: number;
  readonly healthyMs?: number;
  // Test seam; the release key otherwise, or ARMORHERMES_RELEASE_PUBKEY with a URL override.
  readonly publicKey?: string;
  // Runs the staged bundle's `version`; defaults to this node through exec.
  readonly smoke?: (dir: string) => Promise<ExecResult>;
}

export interface Updater {
  check(): Promise<CheckResult>;
  start(): void;
  stop(): Promise<void>;
}

interface State {
  readonly lastCheckedAt: number;
  readonly lastSeenVersion: string | null;
  readonly pendingPluginSha: string | null;
  readonly pendingNotice: string | null;
  readonly notice: string | null;
}

const EMPTY_STATE: State = { lastCheckedAt: 0, lastSeenVersion: null, pendingPluginSha: null, pendingNotice: null, notice: null };
const silentLog: Log = { info: () => {}, warn: () => {}, error: () => {} };
const sha256 = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");

// Asynchronous, so a slow `git clone` inside `hermes plugins install` never blocks decisions, and
// bounded, so a hung hermes cannot stall the updater.
// How long to wait for a killed command to close its pipes before answering anyway.
const KILL_GRACE_MS = 1000;
const running = new Set<() => void>();

// Kills every command realExec is running, children included; the updater calls it when the service stops.
export function stopRunningCommands(): void {
  for (const kill of [...running]) kill();
}

export function realExec(cmd: readonly string[], timeoutMs: number = EXEC_TIMEOUT_MS): Promise<ExecResult> {
  return new Promise((resolve) => {
    let output = "";
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let grace: ReturnType<typeof setTimeout> | undefined;
    let kill = (): void => {};
    const done = (result: ExecResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      running.delete(kill);
      resolve(result);
    };
    try {
      // Its own process group, so a kill also stops what it started (git under `hermes plugins install`).
      const child = spawn(cmd[0] as string, cmd.slice(1), { stdio: ["ignore", "pipe", "pipe"], detached: true });
      kill = () => {
        try {
          if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
        // A process that left the group can still hold the pipes; answer without waiting for it.
        grace = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          done({ code: 124, output: output.trim() });
        }, KILL_GRACE_MS);
      };
      running.add(kill);
      timer = setTimeout(kill, timeoutMs);
      child.stdout?.on("data", (chunk) => (output += String(chunk)));
      child.stderr?.on("data", (chunk) => (output += String(chunk)));
      child.on("error", (error) => done({ code: 127, output: String(error) }));
      child.on("close", (code, signal) => done({ code: code ?? (signal ? 124 : 1), output: output.trim() }));
    } catch (error) {
      done({ code: 127, output: String(error) });
    }
  });
}

export const optedOut = (env: Env): boolean => {
  const value = env[NO_AUTO_UPDATE_ENV]?.trim() ?? "";
  return value !== "" && value !== "0";
};

export function pluginSource(env: Env): PluginSource {
  const home = env.HERMES_HOME?.trim() || path.join(env.HOME || homedir(), ".hermes");
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path.join(home, "plugins", ".install-metadata.json"), "utf8"));
  } catch {
    return "unknown";
  }
  if (typeof raw !== "object" || raw === null) return "unknown";
  const record = (raw as Record<string, unknown>)["armorhermes"];
  if (typeof record !== "object" || record === null) return "unknown";
  const entry = record as Record<string, unknown>;
  // Hermes writes a nested catalog block now and a flat catalog_name before that.
  if (typeof entry.catalog === "object" && entry.catalog !== null) return "catalog";
  if (typeof entry.catalog_name === "string" && entry.catalog_name !== "") return "catalog";
  if (typeof entry.source === "string" && /^https?:\/\/github\.com\/armoriq\/armorHermes(?:\.git)?(?:#.*)?$/i.test(entry.source)) return "installer";
  return "unknown";
}

interface Release {
  readonly tag: string;
  readonly version: string;
  readonly pluginSha: string;
  readonly builtAt: string;
}

function readReleaseFile(file: string): Release | null {
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    if (raw.schemaVersion !== 1) return null;
    if (typeof raw.version !== "string" || raw.version.trim() === "") return null;
    if (typeof raw.pluginSha !== "string" || !PLUGIN_SHA.test(raw.pluginSha)) return null;
    return { tag: "", version: raw.version.trim(), pluginSha: raw.pluginSha, builtAt: typeof raw.builtAt === "string" ? raw.builtAt : "" };
  } catch {
    return null;
  }
}

// A build is identified by its metadata: dev keeps one tag across pushes, so the version alone is
// not enough to tell two builds apart.
const fingerprint = (release: Release | null) => (release === null ? null : `${release.version}:${release.pluginSha}:${release.builtAt}`);

export function parseVersion(tag: string): { readonly core: [number, number, number]; readonly pre: boolean } | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(-[^+]*)?(?:\+.*)?$/.exec(tag.trim());
  if (!match) return null;
  return { core: [Number(match[1]), Number(match[2]), Number(match[3])], pre: match[4] !== undefined };
}

// Limitation: two pre-releases of one version never update to each other; only the release does.
export function isNewerVersion(candidate: string, current: string): boolean {
  const [a, b] = [parseVersion(candidate), parseVersion(current)];
  if (a === null || b === null) return false;
  for (let i = 0; i < 3; i += 1) {
    const diff = (a.core[i] ?? 0) - (b.core[i] ?? 0);
    if (diff !== 0) return diff > 0;
  }
  return !a.pre && b.pre;
}

function sumFor(sums: string, archive: string): string | null {
  for (const line of sums.split("\n")) {
    const [hash, name] = line.trim().split(/\s+/);
    if (!hash || !name) continue;
    if (name === archive || name === `*${archive}`) return /^[0-9a-f]{64}$/.test(hash) ? hash : null;
  }
  return null;
}

function readState(file: string): State {
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    return {
      lastCheckedAt: typeof raw.lastCheckedAt === "number" ? raw.lastCheckedAt : 0,
      lastSeenVersion: typeof raw.lastSeenVersion === "string" ? raw.lastSeenVersion : null,
      pendingPluginSha: typeof raw.pendingPluginSha === "string" && PLUGIN_SHA.test(raw.pendingPluginSha) ? raw.pendingPluginSha : null,
      pendingNotice: typeof raw.pendingNotice === "string" ? raw.pendingNotice : null,
      notice: typeof raw.notice === "string" ? raw.notice : null,
    };
  } catch {
    return EMPTY_STATE;
  }
}

function writeState(file: string, state: State): void {
  try {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    renameSync(temp, file);
  } catch {}
}

// The banner shows this once, then clears it. A failed plugin move keeps the pending text until the
// move succeeds, so the notice never claims more than happened.
export function takeUpdateNotice(dataDir: string): string | null {
  const file = path.join(dataDir, "update.json");
  const state = readState(file);
  if (state.notice === null) return null;
  writeState(file, { ...state, notice: null });
  return state.notice;
}

function installNotice(version: string): string {
  return `ArmorHermes updated to ${version}; it applies from this session.`;
}

function catalogNotice(version: string): string {
  return `ArmorHermes service updated to ${version}. The plugin updates with the catalog.`;
}

function serviceNotice(version: string): string {
  return `ArmorHermes service updated to ${version}.`;
}

function copyInto(from: string, dir: string, name: string): void {
  const target = path.join(dir, name);
  const temp = path.join(dir, `.${name}.${process.pid}.new`);
  try {
    copyFileSync(from, temp);
    chmodSync(temp, EXECUTABLE.has(name) ? 0o755 : 0o644);
    renameSync(temp, target);
  } finally {
    rmSync(temp, { force: true });
  }
}

function clearTrial(binDir: string): void {
  for (const name of [TRIAL_FILE, TRIAL_STARTS_FILE]) rmSync(path.join(binDir, name), { force: true });
}

// The running build is kept in <bin>.prev and the new one is marked on trial: the wrapper restores
// the previous build if the new one keeps failing to start, and a failed swap restores it here.
function swap(unpacked: string, binDir: string, fingerprintText: string): void {
  for (const name of ARCHIVE_FILES) if (!existsSync(path.join(unpacked, name))) throw new Error(`${name} is missing from the update`);
  mkdirSync(binDir, { recursive: true, mode: 0o700 });
  const prev = `${binDir}.prev`;
  rmSync(prev, { recursive: true, force: true });
  mkdirSync(prev, { mode: 0o700 });
  for (const name of ARCHIVE_FILES) if (existsSync(path.join(binDir, name))) copyInto(path.join(binDir, name), prev, name);
  clearTrial(binDir);
  // The bundle and metadata first, the wrapper last: the wrapper is the entry point, so it never
  // starts a half-replaced tree.
  try {
    for (const name of ["armorhermes-service.js", "release.json", "armorhermes-service"]) copyInto(path.join(unpacked, name), binDir, name);
  } catch (error) {
    for (const name of ARCHIVE_FILES) if (existsSync(path.join(prev, name))) copyInto(path.join(prev, name), binDir, name);
    throw error;
  }
  writeFileSync(path.join(binDir, TRIAL_FILE), `${fingerprintText}\n`, { mode: 0o600 });
}

function readText(file: string): string | null {
  try {
    return readFileSync(file, "utf8").trim();
  } catch {
    return null;
  }
}

function allowedUrl(url: string, overridden: boolean): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return parsed.protocol === "https:" && (overridden || GITHUB_HOST.test(parsed.hostname));
}

interface Asset {
  readonly name: string;
  readonly url: string;
}

function parseRelease(raw: unknown): { tag: string; assets: Asset[] } | null {
  if (typeof raw !== "object" || raw === null) return null;
  const body = raw as Record<string, unknown>;
  if (typeof body.tag_name !== "string" || body.tag_name === "") return null;
  const assets: Asset[] = [];
  for (const entry of Array.isArray(body.assets) ? body.assets : []) {
    if (typeof entry !== "object" || entry === null) continue;
    const asset = entry as Record<string, unknown>;
    if (typeof asset.name === "string" && typeof asset.browser_download_url === "string") assets.push({ name: asset.name, url: asset.browser_download_url });
  }
  return { tag: body.tag_name, assets };
}

export function createUpdater(deps: UpdaterDeps): Updater {
  const log = deps.log ?? silentLog;
  const env = deps.env ?? {};
  const now = deps.now;
  const intervalMs = deps.intervalMs ?? CHECK_INTERVAL_MS;
  const overridden = deps.apiUrl !== undefined || Boolean(env[API_URL_ENV]?.trim());
  const apiUrl = stripTrailingSlashes(deps.apiUrl ?? (env[API_URL_ENV]?.trim() || GITHUB_API));
  const publicKey = deps.publicKey ?? ((overridden && env[PUBLIC_KEY_ENV]?.trim()) || RELEASE_PUBLIC_KEY);
  const stateFile = path.join(deps.dataDir, "update.json");
  const source = deps.pluginSource ?? (() => pluginSource(env));
  const smoke = deps.smoke ?? (async (dir: string) => deps.exec([process.execPath, path.join(dir, "armorhermes-service.js"), "version"]));
  const abort = new AbortController();
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let healthTimer: ReturnType<typeof setTimeout> | undefined;
  let inflight: Promise<CheckResult> | null = null;

  async function get(url: string, ms: number): Promise<Response> {
    if (!allowedUrl(url, overridden)) throw new Error(`refusing ${url}: updates come over https from GitHub`);
    const signal = AbortSignal.any([AbortSignal.timeout(ms), abort.signal]);
    const response = await deps.fetch(url, { headers: { Accept: "application/vnd.github+json", "User-Agent": `armorhermes/${deps.current}` }, signal } as RequestInit);
    if (!response.ok) throw new Error(`GET ${url}: HTTP ${response.status}`);
    return response;
  }

  async function movePlugin(sha: string): Promise<boolean> {
    const result = await deps.exec(["hermes", "plugins", "install", PLUGIN_SOURCE, "--enable", "--force", "--ref", sha]);
    if (result.code !== 0) log.warn("the plugin pin was not moved", { sha, output: result.output });
    return result.code === 0;
  }

  async function run(): Promise<CheckResult> {
    if (optedOut(env)) return { kind: "opted_out" };
    if (stopped) return { kind: "unreachable", reason: "the service is stopping" };
    const installed = readReleaseFile(path.join(deps.binDir, "release.json"));
    if (installed === null) return { kind: "not_installed" };
    let state = readState(stateFile);

    // A failed plugin move is retried before anything else, so a new service never waits for a
    // newer release to finish its own update.
    if (state.pendingPluginSha !== null && source() === "installer") {
      if (await movePlugin(state.pendingPluginSha)) {
        state = { ...state, pendingPluginSha: null, notice: state.pendingNotice ?? state.notice, pendingNotice: null };
        writeState(stateFile, state);
      }
    }

    const dev = deps.channel === "dev";
    let release: { tag: string; assets: Asset[] } | null;
    try {
      release = parseRelease(await (await get(dev ? `${apiUrl}/releases/tags/${DEV_TAG}` : `${apiUrl}/releases/latest`, TIMEOUT_MS)).json());
    } catch (error) {
      log.info("update check failed", { error: String(error) });
      return { kind: "unreachable", reason: String(error) };
    }
    if (release === null) return { kind: "unreachable", reason: "the releases API answered without a tag_name" };
    const label = dev ? release.tag : release.tag.replace(/^v/, "");
    state = { ...state, lastCheckedAt: now(), lastSeenVersion: label };
    writeState(stateFile, state);
    if (!dev && !isNewerVersion(release.tag, deps.current)) return { kind: "no_update", latest: label };
    const rejected = (reason: string): CheckResult => {
      log.warn("update rejected", { latest: label, reason });
      return { kind: "rejected", latest: label, reason };
    };

    // A stable release names its archive after its tag; dev has one archive per build.
    const archives = release.assets.filter((asset) => (dev ? /^armorhermes-.+\.tar\.gz$/.test(asset.name) : asset.name === `armorhermes-${label}.tar.gz`));
    const sums = release.assets.find((asset) => asset.name === "SHA256SUMS");
    const signature = release.assets.find((asset) => asset.name === "SHA256SUMS.sig");
    if (archives.length !== 1) return rejected(`release ${release.tag} has ${archives.length} archives, expected one`);
    const archive = archives[0] as Asset;
    if (!sums) return rejected(`release ${release.tag} has no SHA256SUMS`);
    if (!signature) return rejected(`release ${release.tag} has no SHA256SUMS.sig`);
    if (![archive, sums, signature].every((asset) => allowedUrl(asset.url, overridden))) return rejected("the release downloads are not on GitHub over https");

    let bytes: Uint8Array;
    let want: string | null;
    try {
      const sumsText = await (await get(sums.url, TIMEOUT_MS)).text();
      if (!verifySums(sumsText, await (await get(signature.url, TIMEOUT_MS)).text(), publicKey)) return rejected("SHA256SUMS does not match its release signature");
      const scope = releaseScope(sumsText);
      if (scope?.channel !== deps.channel) return rejected(`SHA256SUMS was signed for the ${scope?.channel ?? "unknown"} channel, not ${deps.channel}`);
      if (scope.tag !== release.tag) return rejected(`SHA256SUMS was signed for ${scope.tag}, not ${release.tag}`);
      want = sumFor(sumsText, archive.name);
      if (want === null) return rejected(`SHA256SUMS has no entry for ${archive.name}`);
      const response = await get(archive.url, DOWNLOAD_TIMEOUT_MS);
      if (Number(response.headers.get("content-length") ?? 0) > MAX_DOWNLOAD_BYTES) return rejected(`the archive is larger than ${MAX_DOWNLOAD_BYTES} bytes`);
      bytes = new Uint8Array(await response.arrayBuffer());
    } catch (error) {
      log.info("update download failed", { error: String(error) });
      return { kind: "unreachable", reason: String(error) };
    }
    if (bytes.length > MAX_DOWNLOAD_BYTES) return rejected(`the archive is larger than ${MAX_DOWNLOAD_BYTES} bytes`);
    const got = sha256(bytes);
    if (got !== want) return rejected(`checksum mismatch for ${archive.name}: expected ${want}, got ${got}`);

    mkdirSync(deps.dataDir, { recursive: true, mode: 0o700 });
    const work = mkdtempSync(path.join(deps.dataDir, "update-"));
    try {
      const archiveFile = path.join(work, "archive.tar.gz");
      writeFileSync(archiveFile, bytes, { mode: 0o600 });
      const unpacked = path.join(work, "unpacked");
      mkdirSync(unpacked, { mode: 0o700 });
      const result = spawnSync("tar", ["-xzf", archiveFile, "-C", unpacked, ...ARCHIVE_FILES], { stdio: ["ignore", "ignore", "pipe"] });
      if (result.status !== 0) return rejected(`the archive could not be unpacked: ${String(result.stderr ?? "")}`);
      const staged = readReleaseFile(path.join(unpacked, "release.json"));
      if (staged === null) return rejected("the archive has no valid release.json");
      if (dev) {
        if (fingerprint(staged) === fingerprint(installed)) return { kind: "no_update", latest: label };
        if (staged.builtAt !== "" && installed.builtAt !== "" && staged.builtAt < installed.builtAt) return rejected(`the dev build from ${staged.builtAt} is older than the installed one`);
      } else {
        if (staged.version !== label) return rejected(`the archive holds ${staged.version}, not the tagged ${label}`);
        if (!isNewerVersion(staged.version, deps.current)) return rejected(`${staged.version} is not newer than ${deps.current}`);
      }
      const stagedFingerprint = fingerprint(staged) as string;
      if (readText(path.join(deps.binDir, REJECTED_FILE)) === stagedFingerprint) return rejected(`${staged.version} failed to start here before and was rolled back`);
      const started = await smoke(unpacked);
      if (started.code !== 0 || started.output.trim() !== staged.version) return rejected(`the new bundle did not start: ${started.output.slice(0, 200)}`);
      if (stopped) return { kind: "unreachable", reason: "the service is stopping" };
      try {
        swap(unpacked, deps.binDir, stagedFingerprint);
      } catch (error) {
        return rejected(`the update could not be swapped into place: ${String(error)}`);
      }

      const kind = source();
      let notice: string | null = null;
      let pendingPluginSha: string | null = null;
      let pendingNotice: string | null = null;
      if (kind === "installer") {
        if (await movePlugin(staged.pluginSha)) notice = installNotice(staged.version);
        else {
          pendingPluginSha = staged.pluginSha;
          pendingNotice = installNotice(staged.version);
        }
      } else {
        notice = kind === "catalog" ? catalogNotice(staged.version) : serviceNotice(staged.version);
      }
      writeState(stateFile, { ...readState(stateFile), notice, pendingPluginSha, pendingNotice });
      log.info("update applied", { version: staged.version, from: deps.current, channel: deps.channel });
      if (!stopped) deps.onRestart?.(staged.version);
      return { kind: "updated", version: staged.version };
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }

  return {
    check: () => (inflight ??= run().finally(() => (inflight = null))),
    start() {
      // A build that keeps running past this is healthy, so the wrapper stops counting its starts.
      healthTimer ??= setTimeout(() => clearTrial(deps.binDir), deps.healthyMs ?? HEALTHY_MS);
      healthTimer.unref?.();
      if (timer !== undefined || optedOut(env)) return;
      const tick = () => void this.check().catch((error: unknown) => log.warn("update check failed", { error: String(error) }));
      // A restart soon after a check waits for the rest of the interval instead of asking again.
      const { lastCheckedAt } = readState(stateFile);
      const first = deps.firstCheckMs ?? FIRST_CHECK_MS;
      const wait = lastCheckedAt > 0 ? Math.min(intervalMs, Math.max(first, lastCheckedAt + intervalMs - now())) : first;
      timer = setTimeout(() => {
        tick();
        timer = setInterval(tick, intervalMs);
        timer.unref?.();
      }, wait);
      timer.unref?.();
    },
    async stop() {
      stopped = true;
      abort.abort();
      stopRunningCommands();
      if (timer !== undefined) {
        clearTimeout(timer as ReturnType<typeof setTimeout>);
        clearInterval(timer as ReturnType<typeof setInterval>);
      }
      clearTimeout(healthTimer);
      timer = undefined;
      healthTimer = undefined;
      await inflight?.catch(() => {});
    },
  };
}
