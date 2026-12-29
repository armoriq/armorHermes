import { postureFrom, type Budget, type Route } from "@armoriq/sdk/plugin";
import type { Login } from "../core/types.ts";
import type { ReadyEdge } from "./edge.ts";

// For the calls that are not to an ArmorIQ edge: the updater and the anonymous ping.
export type Fetch = (input: string, init: RequestInit) => Promise<Response>;

export type BackendAccess = {
  readonly login: Login;
  readonly edge: Pick<ReadyEdge, "request">;
};

export type BackendRequest = {
  readonly route: Route;
  readonly params?: Record<string, string>;
  readonly query?: Record<string, string>;
  readonly body?: unknown;
  readonly headers?: Record<string, string>;
  readonly idempotencyKey?: string;
  readonly budget?: Budget;
  readonly timeoutMs?: number;
};

export type BackendFailure = {
  readonly ok: false;
  // Null when no answer came back.
  readonly status: number | null;
  readonly reason: string;
  readonly body: unknown;
  readonly headers: Headers;
  // The backend refused the key itself. Any other 401 says nothing about the key.
  readonly keyRejected: boolean;
};

export type BackendResult = { readonly ok: true; readonly status: number; readonly data: unknown; readonly headers: Headers } | BackendFailure;

// Scanned rather than `.replace(/\/+$/, "")`, which backtracks quadratically on a
// long run of slashes.
export function stripTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url[end - 1] === "/") end--;
  return end === url.length ? url : url.slice(0, end);
}

function toHeaders(raw: unknown): Headers {
  const headers = new Headers();
  if (typeof raw !== "object" || raw === null) return headers;
  for (const [name, value] of Object.entries(raw)) if (typeof value === "string") headers.set(name, value);
  return headers;
}

// The SDK raises its status contract as typed errors that `@armoriq/sdk/plugin` does not export;
// `postureFrom` is its public reading of them.
function failureOf(error: unknown): BackendFailure {
  const kind = postureFrom(error, Date.now())?.kind;
  const numberIn = (key: "status" | "retryAfterMs"): number | null => {
    const value = typeof error === "object" && error !== null ? (error as Record<string, unknown>)[key] : null;
    return typeof value === "number" ? value : null;
  };
  const own = numberIn("status");
  const retryAfter = numberIn("retryAfterMs");
  const status = kind === "key_rejected" ? 401 : kind === "quota_exhausted" ? 402 : kind === "outdated" ? 403 : own;
  const message = error instanceof Error ? error.message : String(error);
  return {
    ok: false,
    status,
    reason: kind === "outdated" || status === null ? message : `HTTP ${status}`,
    body: null,
    headers: retryAfter === null ? new Headers() : new Headers({ "Retry-After": String(retryAfter / 1000) }),
    keyRejected: kind === "key_rejected",
  };
}

// One attempt through the SDK's edge, on the "command" budget (8 s) unless the caller names another.
// It never throws.
export async function backendRequest(access: Pick<BackendAccess, "edge">, request: BackendRequest): Promise<BackendResult> {
  try {
    const res = await access.edge.request<unknown>(request.route, request.budget ?? "command", {
      retries: 0,
      // A refusal comes back with its body, so the caller can read relogin_required.
      passRefusals: true,
      ...(request.params ? { params: request.params } : {}),
      ...(request.query ? { query: request.query } : {}),
      ...(request.body === undefined ? {} : { body: request.body }),
      ...(request.headers ? { headers: request.headers } : {}),
      ...(request.idempotencyKey ? { idempotencyKey: request.idempotencyKey } : {}),
      ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
    });
    const headers = toHeaders(res.headers);
    // 304 answers a conditional GET; the caller kept the body it validated.
    if ((res.status >= 200 && res.status < 300) || res.status === 304) return { ok: true, status: res.status, data: res.data, headers };
    return { ok: false, status: res.status, reason: `HTTP ${res.status}`, body: res.data, headers, keyRejected: false };
  } catch (error) {
    return failureOf(error);
  }
}
