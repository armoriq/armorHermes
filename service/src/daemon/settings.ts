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

// Consent comes from the user's own switch or, when an organisation turned it on, from the
// root-owned managed config the plugin reads on the first banner. It always needs a login.
export function telemetryOn(settings: Settings, binding: string | null, org = false): boolean {
  if (org) return binding !== null;
  return settings.telemetry && binding !== null && settings.binding === binding;
}

export type ConsentSource = "you" | "org" | null;

export function consentSource(settings: Settings, binding: string | null, org = false): ConsentSource {
  if (org && binding !== null) return "org";
  if (settings.telemetry && binding !== null && settings.binding === binding) return "you";
  return null;
}

export interface Consent {
  current(): boolean;
  // Who turned it on: the user in /armor settings, or the organisation's managed config.
  source(): ConsentSource;
  // The moment consent was granted, so a spooled event from before it is not exported.
  since(): string | null;
  // Reads the file again. Called after every command and on a timer, never on a hook.
  refresh(): void;
}

// Cached in memory: reading settings.json on every event would put disk I/O on the tool path.
export function createConsent(
  file: string,
  binding: () => string | null,
  org: () => boolean = () => false,
  orgSince: () => string | null = () => null,
): Consent {
  let settings = loadSettings(file);
  return {
    current: () => telemetryOn(settings, binding(), org()),
    source: () => consentSource(settings, binding(), org()),
    since: () => (consentSource(settings, binding(), org()) === "org" ? orgSince() : settings.telemetrySince),
    refresh: () => {
      settings = loadSettings(file);
    },
  };
}
