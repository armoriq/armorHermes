// Self-update: every six hours the service asks GitHub for the channel's release, verifies the
// archive against its SHA256SUMS, swaps its own bundle into bin/, moves the plugin pin for an
// installer install (a catalog install is never moved), records a one-time notice and asks the
// caller to restart. launchd and systemd restart on the non-zero exit code.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { Log } from "../core/types.ts";
import type { Env } from "../paths.ts";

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

export type Channel = "stable" | "dev";
export type Exec = (cmd: readonly string[]) => { code: number; output: string };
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

export const realExec: Exec = (cmd) => {
  const result = spawnSync(cmd[0] as string, cmd.slice(1), { encoding: "utf8" });
  if (result.error) return { code: 127, output: String(result.error) };
  return { code: result.status ?? 1, output: `${result.stdout ?? ""}${result.stderr ?? ""}`.trim() };
};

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

export function parseVersion(tag: string): [number, number, number] | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(tag.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function isNewerVersion(candidate: string, current: string): boolean {
  const [a, b] = [parseVersion(candidate), parseVersion(current)];
  if (a === null || b === null) return false;
  for (let i = 0; i < 3; i += 1) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff > 0;
  }
  return false;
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
      pendingPluginSha: typeof raw.pendingPluginSha === "string" ? raw.pendingPluginSha : null,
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

function swap(unpacked: string, binDir: string): void {
  for (const name of ARCHIVE_FILES) if (!existsSync(path.join(unpacked, name))) throw new Error(`${name} is missing from the update`);
  mkdirSync(binDir, { recursive: true, mode: 0o700 });
  // The bundle and metadata first, the wrapper last: the wrapper is the entry point, so it never
  // starts a half-replaced tree.
  for (const name of ["armorhermes-service.js", "release.json", "armorhermes-service"]) {
    const target = path.join(binDir, name);
    const temp = path.join(binDir, `.${name}.${process.pid}.new`);
    copyFileSync(path.join(unpacked, name), temp);
    chmodSync(temp, EXECUTABLE.has(name) ? 0o755 : 0o644);
    renameSync(temp, target);
  }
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
  const apiUrl = (deps.apiUrl ?? (env[API_URL_ENV]?.trim() || GITHUB_API)).replace(/\/+$/, "");
  const stateFile = path.join(deps.dataDir, "update.json");
  const source = deps.pluginSource ?? (() => pluginSource(env));
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inflight: Promise<CheckResult> | null = null;

  async function get(url: string, ms: number): Promise<Response> {
    const response = await deps.fetch(url, { headers: { Accept: "application/vnd.github+json", "User-Agent": `armorhermes/${deps.current}` }, signal: AbortSignal.timeout(ms) } as RequestInit);
    if (!response.ok) throw new Error(`GET ${url}: HTTP ${response.status}`);
    return response;
  }

  function movePlugin(sha: string): boolean {
    const result = deps.exec(["hermes", "plugins", "install", PLUGIN_SOURCE, "--enable", "--force", "--ref", sha]);
    if (result.code !== 0) log.warn("the plugin pin was not moved", { sha, output: result.output });
    return result.code === 0;
  }

  async function run(): Promise<CheckResult> {
    if (optedOut(env)) return { kind: "opted_out" };
    if (readReleaseFile(path.join(deps.binDir, "release.json")) === null) return { kind: "not_installed" };
    let state = readState(stateFile);

    // A failed plugin move is retried before anything else, so a new service never waits for a
    // newer release to finish its own update.
    if (state.pendingPluginSha !== null && source() === "installer") {
      if (movePlugin(state.pendingPluginSha)) {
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
    const dev0 = deps.channel === "dev";
    const label = dev0 ? release.tag : release.tag.replace(/^v/, "");
    state = { ...state, lastCheckedAt: now(), lastSeenVersion: label };
    writeState(stateFile, state);
    if (!dev && !isNewerVersion(release.tag, deps.current)) return { kind: "no_update", latest: label };

    const archive = release.assets.find((asset) => /^armorhermes-.+\.tar\.gz$/.test(asset.name));
    const sums = release.assets.find((asset) => asset.name === "SHA256SUMS");
    if (!archive || !sums) return { kind: "rejected", latest: label, reason: `release ${release.tag} has no ${!archive ? "archive" : "SHA256SUMS"}` };

    let bytes: Uint8Array;
    let want: string | null;
    try {
      want = sumFor(await (await get(sums.url, TIMEOUT_MS)).text(), archive.name);
      if (want === null) return { kind: "rejected", latest: label, reason: `SHA256SUMS has no entry for ${archive.name}` };
      bytes = new Uint8Array(await (await get(archive.url, DOWNLOAD_TIMEOUT_MS)).arrayBuffer());
    } catch (error) {
      log.info("update download failed", { error: String(error) });
      return { kind: "unreachable", reason: String(error) };
    }
    const got = sha256(bytes);
    if (got !== want) {
      log.warn("update rejected: checksum mismatch", { latest: label, expected: want, got });
      return { kind: "rejected", latest: label, reason: `checksum mismatch for ${archive.name}: expected ${want}, got ${got}` };
    }

    mkdirSync(deps.dataDir, { recursive: true, mode: 0o700 });
    const work = mkdtempSync(path.join(deps.dataDir, "update-"));
    try {
      const archiveFile = path.join(work, "archive.tar.gz");
      writeFileSync(archiveFile, bytes, { mode: 0o600 });
      const unpacked = path.join(work, "unpacked");
      mkdirSync(unpacked, { mode: 0o700 });
      const result = spawnSync("tar", ["-xzf", archiveFile, "-C", unpacked, ...ARCHIVE_FILES], { stdio: ["ignore", "ignore", "pipe"] });
      if (result.status !== 0) return { kind: "rejected", latest: label, reason: `the archive could not be unpacked: ${String(result.stderr ?? "")}` };
      const staged = readReleaseFile(path.join(unpacked, "release.json"));
      if (staged === null) return { kind: "rejected", latest: label, reason: "the archive has no valid release.json" };
      if (dev && fingerprint(staged) === fingerprint(readReleaseFile(path.join(deps.binDir, "release.json")))) {
        return { kind: "no_update", latest: label };
      }
      try {
        swap(unpacked, deps.binDir);
      } catch (error) {
        log.warn("update could not be swapped into place", { error: String(error) });
        return { kind: "rejected", latest: label, reason: String(error) };
      }

      const kind = source();
      let notice: string | null = null;
      let pendingPluginSha: string | null = null;
      let pendingNotice: string | null = null;
      if (kind === "installer") {
        if (movePlugin(staged.pluginSha)) notice = installNotice(staged.version);
        else {
          pendingPluginSha = staged.pluginSha;
          pendingNotice = installNotice(staged.version);
        }
      } else {
        notice = kind === "catalog" ? catalogNotice(staged.version) : installNotice(staged.version);
      }
      writeState(stateFile, { ...readState(stateFile), notice, pendingPluginSha, pendingNotice });
      log.info("update applied", { version: staged.version, from: deps.current, channel: deps.channel });
      deps.onRestart?.(staged.version);
      return { kind: "updated", version: staged.version };
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }

  return {
    check: () => (inflight ??= run().finally(() => (inflight = null))),
    start() {
      if (timer !== undefined || optedOut(env)) return;
      const tick = () => void this.check().catch(() => {});
      timer = setTimeout(() => {
        tick();
        timer = setInterval(tick, intervalMs);
        timer.unref?.();
      }, deps.firstCheckMs ?? FIRST_CHECK_MS);
      timer.unref?.();
    },
    async stop() {
      if (timer !== undefined) {
        clearTimeout(timer as ReturnType<typeof setTimeout>);
        clearInterval(timer as ReturnType<typeof setInterval>);
      }
      timer = undefined;
      await inflight?.catch(() => {});
    },
  };
}
