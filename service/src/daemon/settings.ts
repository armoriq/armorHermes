import { readFileSync } from "node:fs";
import path from "node:path";
import { writeAtomic } from "./state.ts";

export type Settings = { readonly telemetry: boolean; readonly binding: string | null; readonly telemetrySince: string | null };

export const DEFAULT_SETTINGS: Settings = { telemetry: false, binding: null, telemetrySince: null };

export function settingsFile(stateFile: string): string {
  return path.join(path.dirname(stateFile), "settings.json");
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === "object" && value !== null && !Array.isArray(value);

const nonEmpty = (value: unknown): value is string => typeof value === "string" && value !== "";

// Telemetry is opt-in: a missing or unreadable file means off.
export function loadSettings(file: string): Settings {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return DEFAULT_SETTINGS;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return DEFAULT_SETTINGS;
  }
  if (!isRecord(raw)) return DEFAULT_SETTINGS;
  const since = nonEmpty(raw.telemetrySince) && Number.isFinite(Date.parse(raw.telemetrySince)) ? raw.telemetrySince : null;
  return { telemetry: raw.telemetry === true, binding: nonEmpty(raw.binding) ? raw.binding : null, telemetrySince: since };
}

export function saveSettings(file: string, settings: Settings): void {
  writeAtomic(file, `${JSON.stringify(settings)}\n`);
}

// Consent belongs to a login: it counts only while the same binding is signed in.
export function telemetryOn(settings: Settings, binding: string | null): boolean {
  return settings.telemetry && binding !== null && settings.binding === binding;
}

export interface Consent {
  current(): boolean;
  // The moment consent was granted, so a spooled event from before it is not exported.
  since(): string | null;
  // Reads the file again. Called after every command and on a timer, never on a hook.
  refresh(): void;
}

// Cached in memory: reading settings.json on every event would put disk I/O on the tool path.
export function createConsent(file: string, binding: () => string | null): Consent {
  let settings = loadSettings(file);
  return {
    current: () => telemetryOn(settings, binding()),
    since: () => settings.telemetrySince,
    refresh: () => {
      settings = loadSettings(file);
    },
  };
}
