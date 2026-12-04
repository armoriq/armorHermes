// The background service: one launchd agent on macOS or one systemd user unit on Linux, both
// pointing at the wrapper in ~/.armoriq/armorhermes/bin. The daemon in src/main.ts keeps no state
// here; it runs exactly as it did when a launcher started it by hand.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Paths } from "../paths.ts";

export const LABEL = "ai.armoriq.armorhermes";
export const SYSTEMD_UNIT = "armorhermes";
export const DAEMON_WRAPPER = "armorhermes-service";

export type Platform = NodeJS.Platform;

export type Run = (cmd: readonly string[]) => { code: number; output: string };

export interface ServiceDeps {
  readonly platform: Platform;
  readonly paths: Paths;
  readonly run: Run;
  // Defaults to the current process. Injected so a test never asks launchd for the real GUI domain.
  readonly uid?: number;
}

export interface ServiceUnit {
  readonly file: string;
  readonly text: string;
  readonly kind: "launchd" | "systemd";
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

export function serviceUnit(platform: Platform, paths: Paths): ServiceUnit {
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
After=default.target

[Service]
Type=simple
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

// A failed start restores the unit that was there before, so a re-install never leaves a broken
// service where a working one ran.
export function installService(deps: ServiceDeps): ServiceUnit {
  const unit = serviceUnit(deps.platform, deps.paths);
  const previous = existsSync(unit.file) ? readFileSync(unit.file, "utf8") : null;
  writeUnit(unit.file, unit.text);
  try {
    if (deps.platform === "darwin") {
      deps.run(["launchctl", "bootout", `${domain(deps)}/${LABEL}`]);
      must(deps.run(["launchctl", "bootstrap", domain(deps), unit.file]), "launchctl bootstrap");
    } else {
      must(deps.run(["systemctl", "--user", "daemon-reload"]), "systemctl daemon-reload");
      must(deps.run(["systemctl", "--user", "enable", "--now", `${SYSTEMD_UNIT}.service`]), "systemctl enable");
    }
  } catch (error) {
    if (previous === null) unlinkSync(unit.file);
    else writeFileSync(unit.file, previous, { mode: 0o644 });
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
