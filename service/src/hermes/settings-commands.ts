import { rmSync } from "node:fs";
import path from "node:path";
import { loadSettings, saveSettings, settingsFile, telemetryOn, type Settings } from "../daemon/settings.ts";

export type SettingsCommandDeps = {
  readonly stateFile: string;
  // The login binding the user is signed in with, or null when signed out.
  readonly binding?: () => string | null;
};

const USAGE = "Use /armor settings to see the settings, or /armor settings telemetry on|off.";
const SIGN_IN = "Sign in first to share telemetry.";

export function deleteTelemetryFiles(stateDir: string, log?: { warn(message: string, fields?: Record<string, unknown>): void }): boolean {
  let ok = true;
  for (const sub of ["traces", "usage"]) {
    try {
      rmSync(path.join(stateDir, sub), { recursive: true, force: true });
    } catch (error) {
      ok = false;
      log?.warn("telemetry files not deleted", { dir: sub, error: String(error) });
    }
  }
  return ok;
}

export function settingsCommand(text: string, deps: SettingsCommandDeps): string | null {
  if (!/^settings\b/i.test(text.trim())) return null;
  const rest = text.trim().replace(/^settings\b\s*/i, "").trim();
  const file = settingsFile(deps.stateFile);
  const settings = loadSettings(file);
  if (!rest || rest.toLowerCase() === "telemetry") return settingsText(settings, deps.binding?.() ?? null);

  const telemetry = rest.match(/^telemetry\s+(\S+)$/i);
  if (!telemetry) return USAGE;
  const value = (telemetry[1] ?? "").toLowerCase();
  if (value !== "on" && value !== "off") return "Use /armor settings telemetry on or off.";
  if (value === "off") {
    saveSettings(file, { ...settings, telemetry: false, telemetrySince: null });
    // Withdrawn consent covers what was captured but not sent yet: it is deleted, never sent later.
    // The service deletes again after the pumps let go of what they hold in memory.
    return deleteTelemetryFiles(path.dirname(deps.stateFile))
      ? "Telemetry is off. Unsent traces and usage on this device were deleted."
      : "Telemetry is off. Some unsent traces or usage could not be deleted; they will not be sent.";
  }
  const binding = deps.binding?.() ?? null;
  if (!binding) return SIGN_IN;
  // Consent starts fresh: anything a withdrawal's bounded wait left on disk is not sent now.
  if (!telemetryOn(settings, binding)) deleteTelemetryFiles(path.dirname(deps.stateFile));
  saveSettings(file, { telemetry: true, binding, telemetrySince: new Date().toISOString() });
  return "Telemetry is on: traces and usage are shared with your ArmorIQ workspace.";
}

function settingsText(settings: Settings, binding: string | null): string {
  // Show what the service actually does now, not what was stored for a previous account.
  const on = settings.telemetry && binding !== null && settings.binding === binding;
  const label = on ? "on" : settings.telemetry && binding !== null && settings.binding !== binding ? "off (on for another account)" : "off";
  return ["ArmorHermes settings:", `  Telemetry: ${label}`, "", "  /armor settings telemetry on|off"].join("\n");
}
