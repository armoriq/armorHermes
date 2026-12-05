// The background service: one launchd agent on macOS or one systemd user unit on Linux, both
// pointing at the wrapper in ~/.armoriq/armorhermes/bin. The daemon in src/main.ts keeps no state
// here; it runs exactly as it did when a launcher started it by hand.
import { spawnSync } from "node:child_process";
import { accessSync, chmodSync, constants, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Env, Paths } from "../paths.ts";

export const LABEL = "ai.armoriq.armorhermes";
export const SYSTEMD_UNIT = "armorhermes";
export const DAEMON_WRAPPER = "armorhermes-service";

export type Platform = NodeJS.Platform;

export type Run = (cmd: readonly string[]) => { code: number; output: string };

// launchd starts jobs with PATH=/usr/bin:/bin:/usr/sbin:/sbin and systemd with its own short PATH,
// so neither finds a Homebrew, nvm or ~/.local node or hermes. The unit carries both.
export interface UnitRuntime {
  readonly node: string;
  readonly path: string;
}

export interface ServiceDeps {
  readonly platform: Platform;
  readonly paths: Paths;
  readonly run: Run;
  // Defaults to the current process. Injected so a test never asks launchd for the real GUI domain.
  readonly uid?: number;
  readonly runtime?: UnitRuntime;
  // Test seam: blocks between bootstrap retries.
  readonly sleep?: (ms: number) => void;
}

export interface ServiceUnit {
  readonly file: string;
  readonly text: string;
  readonly kind: "launchd" | "systemd" | "manual";
  // Set when no service manager can run it: the command that starts the service by hand.
  readonly manual?: string;
}

const SYSTEM_PATH = ["/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"];

function executable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

// The install runs under the node the wrapper chose, so that is the node the service keeps using.
// ponytail: an nvm node pinned by version breaks if that version is removed; re-running the installer fixes it.
export function unitRuntime(env: Env, node: string = process.execPath): UnitRuntime {
  const hermes = (env.PATH ?? "").split(":").find((dir) => dir !== "" && executable(path.join(dir, "hermes")));
  const dirs = [...(hermes ? [hermes] : []), path.dirname(node), ...SYSTEM_PATH];
  return { node, path: [...new Set(dirs)].join(":") };
}

export const realRun: Run = (cmd) => {
  try {
    const result = spawnSync(cmd[0] as string, cmd.slice(1), { encoding: "utf8" });
    if (result.error) throw result.error;
    return { code: result.status ?? 1, output: `${result.stdout ?? ""}${result.stderr ?? ""}`.trim() };
  } catch (error) {
    return { code: 127, output: String(error) };
  }
};

function xmlEscape(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

// systemd splits ExecStart on whitespace and expands % and $; quote and escape them.
function systemdEscape(s: string): string {
  const escaped = s.replaceAll("%", "%%").replaceAll("$", "$$$$");
  return /[\s"\\]/.test(s) ? `"${escaped.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"` : escaped;
}

export function serviceUnit(platform: Platform, paths: Paths, runtime: UnitRuntime = unitRuntime(process.env)): ServiceUnit {
  if (platform !== "darwin" && platform !== "linux") {
    throw new Error(`the background service supports macOS and Linux, not ${platform}`);
  }
  const bin = path.join(paths.binDir, DAEMON_WRAPPER);
  if (platform === "darwin") {
    const text = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- Written by armorhermes-service. KeepAlive restarts any non-zero exit, including the updater's 75.
     HOME is pinned so the daemon reads the same ~/.armoriq the plugin talks to. -->
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(bin)}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>${xmlEscape(paths.home)}</string>
    <key>ARMORHERMES_NODE</key>
    <string>${xmlEscape(runtime.node)}</string>
    <key>PATH</key>
    <string>${xmlEscape(runtime.path)}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>ExitTimeOut</key>
  <integer>30</integer>
  <key>StandardOutPath</key>
  <string>${xmlEscape(path.join(paths.logsDir, "service.stdout.log"))}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(path.join(paths.logsDir, "service.stderr.log"))}</string>
</dict>
</plist>
`;
    return { file: path.join(paths.home, "Library", "LaunchAgents", `${LABEL}.plist`), text, kind: "launchd" };
  }
  const text = `# Written by armorhermes-service. Restart=on-failure restarts any non-zero exit, including the updater's 75.
[Unit]
Description=ArmorIQ ArmorHermes service

[Service]
Type=simple
Environment=${systemdEscape(`ARMORHERMES_NODE=${runtime.node}`)}
Environment=${systemdEscape(`PATH=${runtime.path}`)}
ExecStart=${systemdEscape(bin)}
Restart=on-failure
RestartSec=5
KillSignal=SIGTERM
TimeoutStopSec=30

[Install]
WantedBy=default.target
`;
  return { file: path.join(paths.home, ".config", "systemd", "user", `${SYSTEMD_UNIT}.service`), text, kind: "systemd" };
}

function writeUnit(file: string, text: string): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o755 });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, text, { mode: 0o644 });
  chmodSync(temp, 0o644);
  renameSync(temp, file);
}

function must(result: { code: number; output: string }, what: string): void {
  if (result.code !== 0) throw new Error(`${what} failed (exit ${result.code})${result.output ? `: ${result.output}` : ""}`);
}

function domain(deps: ServiceDeps): string {
  return `gui/${deps.uid ?? process.getuid?.() ?? 0}`;
}

// Best effort: the job may never have been loaded.
function stopJob(deps: ServiceDeps): void {
  if (deps.platform === "darwin") deps.run(["launchctl", "bootout", `${domain(deps)}/${LABEL}`]);
  else deps.run(["systemctl", "--user", "disable", "--now", `${SYSTEMD_UNIT}.service`]);
}

// Containers and some servers have no user bus: the service is then started by hand.
export function manualCommand(paths: Paths): string {
  const log = path.join(paths.logsDir, "service.log");
  return `nohup ${JSON.stringify(path.join(paths.binDir, DAEMON_WRAPPER))} >> ${JSON.stringify(log)} 2>&1 &`;
}

// bootout returns while launchd is still removing the old job; until it is gone, bootstrap fails with 5 (EIO).
const BOOTSTRAP_TRIES = 40;
const BOOTSTRAP_WAIT_MS = 250;
const LAUNCHD_EIO = 5;

function napSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function startLaunchd(deps: ServiceDeps, file: string): void {
  const job = `${domain(deps)}/${LABEL}`;
  deps.run(["launchctl", "bootout", job]);
  let booted = deps.run(["launchctl", "bootstrap", domain(deps), file]);
  for (let i = 1; i < BOOTSTRAP_TRIES && booted.code === LAUNCHD_EIO; i++) {
    (deps.sleep ?? napSync)(BOOTSTRAP_WAIT_MS);
    booted = deps.run(["launchctl", "bootstrap", domain(deps), file]);
  }
  if (booted.code === 0) return;
  // Still racing after the retries: launchd has not let go of the old job, and a legacy load would only find it.
  if (booted.code === LAUNCHD_EIO) must(booted, "launchctl bootstrap");
  // bootstrap fails over SSH, where there is no GUI domain and the legacy load still works. load exits 0 even when
  // it fails and loads into the caller's domain, so check with `launchctl list`, which looks there.
  if (deps.run(["launchctl", "load", "-w", file]).code !== 0 || deps.run(["launchctl", "list", LABEL]).code !== 0) must(booted, "launchctl bootstrap");
}

// Best effort after a failed start: the old unit file is back, so start the job it describes again.
function restartPrevious(deps: ServiceDeps, file: string): void {
  if (deps.platform === "darwin") {
    deps.run(["launchctl", "bootstrap", domain(deps), file]);
    return;
  }
  deps.run(["systemctl", "--user", "daemon-reload"]);
  deps.run(["systemctl", "--user", "restart", `${SYSTEMD_UNIT}.service`]);
}

// A failed start restores the unit that was there before, so a re-install never leaves a broken
// service where a working one ran.
export function installService(deps: ServiceDeps): ServiceUnit {
  const unit = serviceUnit(deps.platform, deps.paths, deps.runtime);
  if (deps.platform === "linux" && deps.run(["systemctl", "--user", "show-environment"]).code !== 0) {
    return { file: "", text: "", kind: "manual", manual: manualCommand(deps.paths) };
  }
  mkdirSync(deps.paths.logsDir, { recursive: true, mode: 0o700 });
  const previous = existsSync(unit.file) ? readFileSync(unit.file, "utf8") : null;
  writeUnit(unit.file, unit.text);
  try {
    if (deps.platform === "darwin") {
      startLaunchd(deps, unit.file);
    } else {
      must(deps.run(["systemctl", "--user", "daemon-reload"]), "systemctl daemon-reload");
      must(deps.run(["systemctl", "--user", "enable", `${SYSTEMD_UNIT}.service`]), "systemctl enable");
      // `enable --now` leaves a running unit alone, so an upgrade would keep the old daemon.
      must(deps.run(["systemctl", "--user", "restart", `${SYSTEMD_UNIT}.service`]), "systemctl restart");
    }
  } catch (error) {
    if (previous === null) unlinkSync(unit.file);
    else {
      writeFileSync(unit.file, previous, { mode: 0o644 });
      restartPrevious(deps, unit.file);
    }
    throw error;
  }
  return unit;
}

export function uninstallService(deps: ServiceDeps): void {
  stopJob(deps);
  const unit = serviceUnit(deps.platform, deps.paths);
  try {
    unlinkSync(unit.file);
  } catch {}
  if (deps.platform === "linux") deps.run(["systemctl", "--user", "daemon-reload"]);
}

export function serviceStatus(deps: ServiceDeps): "running" | "stopped" | "missing" {
  const unit = serviceUnit(deps.platform, deps.paths);
  if (!existsSync(unit.file)) return "missing";
  if (deps.platform === "darwin") return deps.run(["launchctl", "print", `${domain(deps)}/${LABEL}`]).code === 0 ? "running" : "stopped";
  return deps.run(["systemctl", "--user", "is-active", `${SYSTEMD_UNIT}.service`]).output.trim() === "active" ? "running" : "stopped";
}
