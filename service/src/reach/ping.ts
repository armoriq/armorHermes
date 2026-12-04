import { homedir } from "node:os";
import { claimDay, ensureInstallId, environmentFor, pingEnabled, releaseDay, type Env } from "./state.ts";

export const DEFAULT_BACKEND = "https://api.armoriq.ai";

export interface ReachOptions {
  backend?: string;
  pluginVersion?: string;
  hostVersion?: unknown;
  // The user's telemetry consent for the current login. Default off.
  telemetry?: () => boolean;
  signedIn?: () => boolean;
}

export interface ReachDependencies {
  home?: string;
  env?: Env;
  now?: () => number;
  platform?: string;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  setTimeout?: typeof setTimeout;
  clearTimeout?: (timer: ReturnType<typeof setTimeout>) => void;
}

export function reachContext(options: ReachOptions, deps: ReachDependencies) {
  const env = deps.env ?? process.env;
  const backend = env.ARMORIQ_BACKEND_URL?.trim() ? env.ARMORIQ_BACKEND_URL : options.backend || DEFAULT_BACKEND;
  return { env, home: deps.home ?? (env.HOME?.trim() || homedir()), backend, environment: environmentFor(backend) };
}

export function validVersion(value: unknown): string | null {
  return typeof value === "string" && value.length <= 64 && /^\d{1,6}\.\d{1,6}\.\d{1,6}(-[0-9A-Za-z.-]{1,32})?$/.test(value) ? value : null;
}

// Called only from an unreferenced timer. Nothing here is awaited by a host hook.
export async function runPing(options: ReachOptions, deps: ReachDependencies = {}): Promise<void> {
  let active = true;
  let claimed: { home: string; environment: "production" | "staging"; day: string } | null = null;
  let acknowledged = false;
  const abort = new AbortController();
  let requestTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const ctx = reachContext(options, deps);
    if (!ctx.environment || !pingEnabled({ env: ctx.env, telemetry: options.telemetry ?? (() => false) })) return;
    const day = new Date((deps.now ?? Date.now)()).toISOString().slice(0, 10);
    const installId = await ensureInstallId(ctx.home);
    if (!installId || !active) return;
    if (!(await claimDay({ home: ctx.home, environment: ctx.environment, day })) || !active) return;
    claimed = { home: ctx.home, environment: ctx.environment, day };
    const signedIn = options.signedIn?.() === true;
    const platform = deps.platform ?? process.platform;
    const body = {
      schemaVersion: 1,
      installId,
      plugin: "armorhermes",
      pluginVersion: options.pluginVersion ?? "0.0.0",
      hostAgent: "hermes",
      hostVersion: validVersion(options.hostVersion),
      os: ({ darwin: "macos", linux: "linux", win32: "windows" } as Record<string, string>)[platform] ?? "other",
      signedIn,
      environment: ctx.environment,
    };
    const expired = new Promise<never>((_resolve, reject) => {
      requestTimer = (deps.setTimeout ?? setTimeout)(() => {
        abort.abort();
        reject(new Error("reach request timed out"));
      }, 3000);
      requestTimer.unref();
    });
    await Promise.race([
      (deps.fetch ?? globalThis.fetch)(`${ctx.backend}/install-pings`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        redirect: "error",
        signal: abort.signal,
      }),
      expired,
    ]).then((response) => {
      acknowledged = response.status >= 200 && response.status < 300;
    });
  } catch {
    // Best effort, including fetch, credentials, settings and state failures.
  } finally {
    active = false;
    if (requestTimer) (deps.clearTimeout ?? clearTimeout)(requestTimer);
    abort.abort();
    if (claimed && !acknowledged) await releaseDay(claimed);
  }
}
