// The real install work, run from the unpacked release by the shell installer:
// copy the payload into ~/.armoriq/armorhermes/bin, write config, start the service, pin the
// plugin with Hermes, verify with doctor and one decision, then sign in. Every failure restores
// what was there, and a fresh install leaves no directory behind.
import { loadLoginContext } from "@armoriq/sdk/plugin";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createEdges } from "../adapter/edge.ts";
import { QUIET_LOG, readConfig } from "../daemon/config.ts";
import { writeAtomic } from "../daemon/state.ts";
import { resolvePaths, type Env, type Paths } from "../paths.ts";
import { check as realCheck, type CheckResult } from "./check.ts";
import { runSdkCli } from "./sdk-cli.ts";
import { installService, serviceUnit, uninstallService, type Run, type ServiceUnit } from "./service.ts";

export const PRODUCT = "armorhermes";
export const PLUGIN_SOURCE = "armoriq/armorHermes/armorhermes";
export type Channel = "stable" | "dev";
export const DEFAULT_BACKENDS: Readonly<Record<Channel, string>> = {
  stable: "https://api.armoriq.ai",
  dev: "https://staging-api.armoriq.ai",
};
export const PAYLOAD = ["armorhermes-service", "armorhermes-service.js", "release.json"] as const;
const EXECUTABLE: ReadonlySet<string> = new Set(["armorhermes-service"]);
const PLUGIN_SHA = /^[0-9a-f]{40}$/;
const CHECK_TRIES = 10;
const CHECK_WAIT_MS = 300;

export interface Release {
  readonly schemaVersion: number;
  readonly version: string;
  readonly pluginSha: string;
  readonly nodeMin: number;
}

export interface InstallOptions {
  readonly env: Env;
  readonly sourceDir: string;
  readonly channel: Channel;
  readonly skipLogin: boolean;
  readonly forceLogin: boolean;
}

export interface InstallDeps {
  readonly platform: NodeJS.Platform;
  readonly run: Run;
  readonly uid?: number;
  readonly check?: (socket: string) => Promise<CheckResult>;
  // Test seam: how long to wait between probes while the service starts.
  readonly checkWaitMs?: number;
  readonly hasLogin?: (backend: string) => boolean;
  readonly login?: (backend: string, force: boolean) => Promise<boolean>;
  readonly log?: (line: string) => void;
  // Test seam for the Ctrl-C path; defaults to process.exit.
  readonly exit?: (code: number) => void;
}

export interface InstallResult {
  readonly version: string;
  readonly pluginSha: string;
  readonly signedIn: boolean;
}

export function normalizeBackend(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`backend must be an http(s) URL, got ${url}`);
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
  // The API key travels to the backend, so plain http is only for a local backend.
  if (parsed.protocol === "http:" && !loopback) throw new Error(`backend must use https unless it is on this machine, got ${url}`);
  if (!/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname.replace(/\/+$/, "") !== "") {
    throw new Error(`backend must be an http(s) origin such as ${DEFAULT_BACKENDS.stable}, got ${url}`);
  }
  return parsed.origin;
}

export function readRelease(dir: string): Release {
  const file = path.join(dir, "release.json");
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`${file} is missing or not valid JSON (${error instanceof Error ? error.message : String(error)})`);
  }
  if (typeof raw !== "object" || raw === null) throw new Error(`${file} is not an object`);
  const release = raw as Record<string, unknown>;
  if (release.schemaVersion !== 1) throw new Error(`${file}: unsupported schemaVersion ${String(release.schemaVersion)}`);
  if (typeof release.version !== "string" || release.version.trim() === "") throw new Error(`${file}: version is missing`);
  if (typeof release.pluginSha !== "string" || !PLUGIN_SHA.test(release.pluginSha)) {
    throw new Error(`${file}: pluginSha must be a 40-character hex commit SHA, got ${JSON.stringify(release.pluginSha)}`);
  }
  return { schemaVersion: 1, version: release.version.trim(), pluginSha: release.pluginSha, nodeMin: typeof release.nodeMin === "number" ? release.nodeMin : 22 };
}

function copyFile(source: string, target: string, mode: number): void {
  mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const temp = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.tmp`);
  try {
    writeFileSync(temp, readFileSync(source), { mode });
    chmodSync(temp, mode);
    renameSync(temp, target);
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {}
    throw error;
  }
}

function fileState(file: string): { text: Buffer; mode: number } | null {
  if (!existsSync(file)) return null;
  return { text: readFileSync(file), mode: statSync(file).mode & 0o777 };
}

function restore(file: string, before: { text: Buffer; mode: number } | null): void {
  if (before === null) {
    try {
      unlinkSync(file);
    } catch {}
    return;
  }
  writeFileSync(file, before.text, { mode: before.mode });
  chmodSync(file, before.mode);
}

async function checkWithRetry(socket: string, probe: (socket: string) => Promise<CheckResult>, waitMs: number): Promise<CheckResult> {
  let last: CheckResult = { ok: false, detail: "the service did not start" };
  for (let i = 0; i < CHECK_TRIES; i += 1) {
    try {
      last = await probe(socket);
    } catch (error) {
      last = { ok: false, detail: `the service check failed: ${error instanceof Error ? error.message : String(error)}` };
    }
    if (last.ok) return last;
    if (i < CHECK_TRIES - 1 && waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
  }
  return last;
}

// The same code `armoriq login --product armorhermes` runs, so the profile lands where the daemon
// reads it. No `armoriq` binary on PATH is needed.
export function hasLogin(backend: string): boolean {
  try {
    return Boolean(loadLoginContext({ backend, product: PRODUCT })?.profile?.apiKey);
  } catch {
    return false;
  }
}

export async function deviceLogin(backend: string, force: boolean): Promise<boolean> {
  process.env.ARMORIQ_BACKEND_URL = backend;
  const code = await runSdkCli(["login", "--backend", backend, "--product", PRODUCT, ...(force ? ["--force"] : [])]);
  return code === 0 && hasLogin(backend);
}

function pluginInstalled(env: Env): boolean {
  const hermesHome = env.HERMES_HOME?.trim() || path.join(env.HOME || "", ".hermes");
  return existsSync(path.join(hermesHome, "plugins", PRODUCT));
}

// The SDK pairs a login origin with its proxy and CSRG; any other origin needs both named.
function hasEndpoints(backend: string, proxyUrl: string | null, csrgUrl: string | null): boolean {
  const { endpoints } = createEdges({ product: PRODUCT, version: "0.0.0" }, { proxyUrl, csrgUrl })({ backend, apiKey: "ak_install_probe" });
  return endpoints.proxy !== null && endpoints.csrg !== null;
}

function endpointFrom(env: Env, name: string): string | null {
  const raw = env[name]?.trim();
  if (!raw) return null;
  try {
    return normalizeBackend(raw);
  } catch (error) {
    throw new Error(`${name} is not usable: ${error instanceof Error ? error.message : String(error)}`);
  }
}

interface Prepared {
  readonly paths: Paths;
  readonly backend: string;
  readonly proxyUrl: string | null;
  readonly csrgUrl: string | null;
  readonly release: Release;
  readonly previous: Release | null;
}

// Everything that can refuse the install runs before the first write.
function prepare(opts: InstallOptions, platform: NodeJS.Platform): Prepared {
  try {
    const paths = resolvePaths(opts.env);
    const backend = normalizeBackend(opts.env.ARMORIQ_BACKEND_URL || DEFAULT_BACKENDS[opts.channel]);
    const proxyUrl = endpointFrom(opts.env, "ARMORIQ_PROXY_URL");
    const csrgUrl = endpointFrom(opts.env, "ARMORIQ_CSRG_URL");
    if (!hasEndpoints(backend, proxyUrl, csrgUrl)) {
      throw new Error(`${backend} has no built-in proxy and CSRG; set ARMORIQ_PROXY_URL and ARMORIQ_CSRG_URL to their origins`);
    }
    const release = readRelease(opts.sourceDir);
    for (const name of PAYLOAD) {
      if (!existsSync(path.join(opts.sourceDir, name))) throw new Error(`${name} is missing from ${opts.sourceDir}`);
    }
    serviceUnit(platform, paths);
    const previous = existsSync(path.join(paths.binDir, "release.json")) ? readRelease(paths.binDir) : null;
    return { paths, backend, proxyUrl, csrgUrl, release, previous };
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)}. Nothing was changed.`);
  }
}

export async function installFromDir(opts: InstallOptions, deps: InstallDeps): Promise<InstallResult> {
  const { paths, backend, proxyUrl, csrgUrl, release, previous } = prepare(opts, deps.platform);
  const log = deps.log ?? (() => {});
  const service = { platform: deps.platform, paths, run: deps.run, ...(deps.uid === undefined ? {} : { uid: deps.uid }) };
  const stateExisted = existsSync(paths.stateDir);
  const unitExisted = existsSync(serviceUnit(deps.platform, paths).file);
  const configFile = path.join(paths.stateDir, "config.json");
  const undos: (() => void)[] = [];
  let serviceTouched = false;

  const undoAll = (): void => {
    for (const undo of undos.reverse()) {
      try {
        undo();
      } catch {}
    }
    undos.length = 0;
    if (!stateExisted) rmSync(paths.stateDir, { recursive: true, force: true });
    // An upgrade put the old files back; start the service that ran them before.
    if (serviceTouched && unitExisted) {
      try {
        installService(service);
      } catch {}
    }
  };
  const rollback = (message: string): never => {
    undoAll();
    throw new Error(`${message}. Nothing was changed.`);
  };
  const onSignal = (): void => {
    undoAll();
    (deps.exit ?? process.exit)(130);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    return await installSteps();
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }

  async function installSteps(): Promise<InstallResult> {
    // 1. Payload and config. The undo is registered first: a copy that fails part-way has
    // already replaced the files before it.
    const before = new Map<string, ReturnType<typeof fileState>>();
    for (const name of PAYLOAD) before.set(name, fileState(path.join(paths.binDir, name)));
    const beforeConfig = fileState(configFile);
    undos.push(() => {
      for (const name of PAYLOAD) restore(path.join(paths.binDir, name), before.get(name) ?? null);
      restore(configFile, beforeConfig);
    });
    try {
      for (const name of PAYLOAD) copyFile(path.join(opts.sourceDir, name), path.join(paths.binDir, name), EXECUTABLE.has(name) ? 0o755 : 0o644);
      // A reinstall keeps the user's forceMonitor; the channel, backend and their proxy and CSRG follow this install.
      const forceMonitor = readConfig(configFile, QUIET_LOG).forceMonitor;
      writeAtomic(configFile, `${JSON.stringify({ backendUrl: backend, channel: opts.channel, forceMonitor, ...(proxyUrl ? { proxyUrl } : {}), ...(csrgUrl ? { csrgUrl } : {}) })}\n`);
    } catch (error) {
      rollback(`could not write the release (${error instanceof Error ? error.message : String(error)})`);
    }
    // A build installed by hand is not on an update trial (see the wrapper in scripts/build.ts).
    for (const name of [".trial", ".trial-starts"]) rmSync(path.join(paths.binDir, name), { force: true });
    log(`installed ArmorHermes ${release.version} in ${paths.binDir}`);

    // 2. The background service.
    let unit: ServiceUnit;
    serviceTouched = true;
    undos.push(() => uninstallService(service));
    try {
      unit = installService(service);
    } catch (error) {
      return rollback(`the service did not start (${error instanceof Error ? error.message : String(error)})`);
    }
    if (unit.kind === "manual") {
      log("systemd --user is not available here, so the service was not started.");
      log(`Start it now and at every login with: ${unit.manual}`);
    } else {
      log("started the background service");
    }

    // 3. The plugin, pinned to the release's commit. Hermes scans it; a `dangerous` verdict stops here.
    // Hermes refuses to replace an installed plugin without --force.
    const force = pluginInstalled(opts.env) ? ["--force"] : [];
    const pluginArgs = ["hermes", "plugins", "install", PLUGIN_SOURCE, "--enable", ...force, "--ref", release.pluginSha];
    undos.push(() => {
      if (previous && previous.pluginSha !== release.pluginSha) {
        deps.run(["hermes", "plugins", "install", PLUGIN_SOURCE, "--enable", "--force", "--ref", previous.pluginSha]);
      } else if (previous === null) {
        deps.run(["hermes", "plugins", "remove", "armorhermes"]);
      }
    });
    const installed = deps.run(pluginArgs);
    if (installed.code !== 0) rollback(`the Hermes plugin install failed${installed.output ? `: ${installed.output}` : ""}`);
    log(`pinned the Hermes plugin at ${release.pluginSha.slice(0, 7)}`);

    // 4. Hermes' own registration check.
    const doctor = deps.run(["hermes", "plugins", "doctor", "armorhermes", "--ci"]);
    if (doctor.code !== 0) rollback(`hermes plugins doctor failed${doctor.output ? `: ${doctor.output}` : ""}`);
    log("the plugin passed hermes plugins doctor");

    // 5. One real decision through the socket, with the reply checked against daemon.key. A service
    // started by hand is not running yet, so there is nothing to ask.
    if (unit.kind !== "manual") {
      const probe = deps.check ?? realCheck;
      const checked = await checkWithRetry(paths.socket, probe, deps.checkWaitMs ?? CHECK_WAIT_MS);
      if (!checked.ok) rollback(`the service check failed: ${checked.detail}`);
      log(checked.detail);
    }

    // 6. Sign in last: a failed doctor or check must never leave a login behind.
    let signedIn = false;
    if (opts.skipLogin) {
      log("skipped the ArmorIQ sign-in; the service stays in monitor mode");
    } else if (!opts.forceLogin && (deps.hasLogin ?? hasLogin)(backend)) {
      signedIn = true;
      log("reused the existing ArmorIQ login");
    } else {
      const ok = await (deps.login ?? deviceLogin)(backend, opts.forceLogin).catch(() => false);
      if (!ok) rollback("the ArmorIQ sign-in did not finish");
      signedIn = true;
      log("signed in to ArmorIQ");
    }

    return { version: release.version, pluginSha: release.pluginSha, signedIn };
  }
}
