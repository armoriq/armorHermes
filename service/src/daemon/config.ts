import { readFileSync } from "node:fs";
import type { Log } from "../core/types.ts";

// Written by the installer. Read once at startup; the installer restarts the daemon after changing it.
export interface Config {
  readonly backendUrl: string | null;
  readonly channel: "stable" | "dev";
  readonly forceMonitor: boolean;
  // The proxy and CSRG origins of a backend that has no built-in pair; they apply to backendUrl only.
  readonly proxyUrl: string | null;
  readonly csrgUrl: string | null;
}

export const DEFAULT_CONFIG: Config = { backendUrl: null, channel: "stable", forceMonitor: false, proxyUrl: null, csrgUrl: null };

// For the CLI, which reads the config without a service log.
export const QUIET_LOG: Log = { info: () => {}, warn: () => {}, error: () => {} };

export function readConfig(file: string, log: Log): Config {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) log.warn("config unreadable, using defaults", { file, error: String(error) });
    return DEFAULT_CONFIG;
  }
  if (typeof raw !== "object" || raw === null) return DEFAULT_CONFIG;
  const channel = "channel" in raw && raw.channel === "dev" ? "dev" : "stable";
  const forceMonitor = "forceMonitor" in raw && raw.forceMonitor === true;
  const field = (key: "backendUrl" | "proxyUrl" | "csrgUrl") => {
    const value = (raw as Record<string, unknown>)[key];
    return typeof value === "string" && value.trim() ? value.trim() : null;
  };
  return { backendUrl: field("backendUrl"), channel, forceMonitor, proxyUrl: field("proxyUrl"), csrgUrl: field("csrgUrl") };
}
