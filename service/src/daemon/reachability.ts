import { ROUTES } from "@armoriq/sdk/plugin";
import { backendRequest } from "../adapter/backend-http.ts";
import type { EdgeFor } from "../adapter/edge.ts";
import type { Login } from "./auth.ts";
import type { Log } from "../core/types.ts";

// A probe that gets no answer in 2.5 s (the proxy gives its upstream 2 s), fails on the network or gets a
// 5xx marks the backend unreachable for 30 s; a 401 that does not reject the key counts the same. Any
// other answer marks it reachable for as long.
export const PROBE_TIMEOUT_MS = 2_500;
export const CACHE_MS = 30_000;

export type Reach = { readonly kind: "reachable" } | { readonly kind: "unreachable"; readonly reason: string } | { readonly kind: "signed_out" };

export type ProbeResponse = { readonly status: number; readonly body: unknown; readonly keyRejected?: boolean } | { readonly status: null; readonly reason: string };

export interface ReachabilityOptions {
  readonly log: Log;
  readonly edge: EdgeFor;
  // The answers that say something about the login go here, so the auth state applies a rejected key
  // and relogin_required.
  onResponse(probed: Login, status: number, body: unknown): void;
  readonly now?: () => number;
  readonly timeoutMs?: number;
  readonly cacheMs?: number;
}

export interface Reachability {
  // Answers from the cache while it is fresh; otherwise waits for one probe, shared by every caller.
  check(login: Login): Promise<Reach>;
}

export function createReachability(opts: ReachabilityOptions): Reachability {
  const now = opts.now ?? Date.now;
  const timeoutMs = opts.timeoutMs ?? PROBE_TIMEOUT_MS;
  const cacheMs = opts.cacheMs ?? CACHE_MS;
  let cached: { key: string; reach: Reach; until: number } | null = null;
  let inflight: { key: string; done: Promise<Reach> } | null = null;

  async function probe(login: Login): Promise<ProbeResponse> {
    const res = await backendRequest({ edge: opts.edge(login) }, { route: ROUTES.accountKey, body: {}, budget: "hook", timeoutMs });
    if (res.ok) return { status: res.status, body: res.data };
    if (res.keyRejected) return { status: 401, body: res.body, keyRejected: true };
    return res.status === null ? { status: null, reason: res.reason } : { status: res.status, body: res.body, keyRejected: false };
  }

  function toReach(res: ProbeResponse): Reach {
    if (res.status === null) return { kind: "unreachable", reason: res.reason };
    if (res.status >= 500) return { kind: "unreachable", reason: `HTTP ${res.status}` };
    // Only the backend's own key check signs the developer out; any other 401 (a gateway, a proxy) is a failed probe.
    if (res.status === 401) return res.keyRejected ? { kind: "signed_out" } : { kind: "unreachable", reason: "HTTP 401" };
    return { kind: "reachable" };
  }

  async function refresh(login: Login, key: string): Promise<Reach> {
    const res = await probe(login);
    if (res.status !== null && (res.status !== 401 || res.keyRejected)) opts.onResponse(login, res.status, res.body);
    const reach = toReach(res);
    const previous = cached?.key === key ? cached.reach.kind : null;
    cached = { key, reach, until: now() + cacheMs };
    if (reach.kind !== previous) {
      const extra = { backend: login.backend, ...(reach.kind === "unreachable" ? { reason: reach.reason, recheckMs: cacheMs } : {}) };
      if (reach.kind === "unreachable") opts.log.warn("backend unreachable; side-effecting calls are blocked", extra);
      else opts.log.info(`backend ${reach.kind === "reachable" ? "reachable" : "rejected the key"}`, extra);
    }
    return reach;
  }

  return {
    check(login) {
      const key = `${login.backend}\n${login.apiKey}`;
      if (cached?.key === key && now() < cached.until) return Promise.resolve(cached.reach);
      if (inflight?.key === key) return inflight.done;
      const done = refresh(login, key).finally(() => {
        if (inflight?.done === done) inflight = null;
      });
      inflight = { key, done };
      return done;
    },
  };
}
