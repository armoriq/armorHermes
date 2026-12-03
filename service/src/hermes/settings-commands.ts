import { loadSettings, saveSettings, settingsFile, type Settings } from "../daemon/settings.ts";

export type SettingsCommandDeps = {
  readonly stateFile: string;
};

const USAGE = "Use /armor settings to see the settings, or /armor settings telemetry on|off.";

export function settingsCommand(text: string, deps: SettingsCommandDeps): string | null {
  if (!/^settings\b/i.test(text.trim())) return null;
  const rest = text.trim().replace(/^settings\b\s*/i, "").trim();
  const file = settingsFile(deps.stateFile);
  const settings = loadSettings(file);
  if (!rest || rest.toLowerCase() === "telemetry") return settingsText(settings);

  const telemetry = rest.match(/^telemetry\s+(\S+)$/i);
  if (!telemetry) return USAGE;
  const value = (telemetry[1] ?? "").toLowerCase();
  if (value !== "on" && value !== "off") return "Use /armor settings telemetry on or off.";
  const next: Settings = { ...settings, telemetry: value === "on" };
  saveSettings(file, next);
  return value === "on"
    ? "Telemetry is on: traces and usage are shared with your ArmorIQ workspace."
    : "Telemetry is off: traces and usage stay on this device.";
}

function settingsText(settings: Settings): string {
  return ["ArmorHermes settings:", `  Telemetry: ${settings.telemetry ? "on" : "off"}`, "", "  /armor settings telemetry on|off"].join("\n");
}
