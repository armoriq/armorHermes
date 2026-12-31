import { ROUTES } from "@armoriq/sdk/plugin";
import { backendRequest } from "../adapter/backend-http.ts";
import type { AuditRow, BatchAck, Login } from "../core/types.ts";
import type { Uploads } from "./context.ts";
import { isRecord, retryAfterMs, type CallResult } from "./http.ts";

// The backend can spend 15 s on a batch (10 s budget plus a 5 s row timeout). Abandoning
// sooner makes the client resend batches the server already committed.
export const BATCH_TIMEOUT_MS = 20_000;
// The proxy gives the backend 4 s for an audit call, and the SDK's own audit queue sends 100 rows.
export const MAX_BATCH_ROWS = 100;
export const PAYLOAD_TOO_LARGE = 413;

// Rows on the wire always carry client_row_id, so a resend of a stored row is not stored again.
export type QueuedAuditRow = AuditRow & { readonly client_row_id: string };

// An index outside the batch means the ack does not describe these rows, so none counts as written.
export function parseFailures(body: unknown, rowCount: number): BatchAck["failures"] | null {
  if (!isRecord(body) || !Array.isArray(body.failures)) return null;
  const out: { index: number; error: string }[] = [];
  for (const f of body.failures) {
    if (!isRecord(f)) return null;
    const { index, error } = f;
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= rowCount || typeof error !== "string") return null;
    out.push({ index, error });
  }
  return out;
}

// POST /v1/audit, which the proxy forwards to the backend's audit batch. 200 carries per-row failures; a
// 2xx without them is a failed send.
export async function postAuditBatch(
  login: Login,
  uploads: Uploads,
  rows: readonly QueuedAuditRow[],
  timeoutMs = BATCH_TIMEOUT_MS,
): Promise<CallResult<BatchAck>> {
  // The backend has no "held" status. Mapped on the wire, so rows already queued on disk go out too.
  const sent = rows.map((r) => (r.status === "held" ? { ...r, status: "blocked" as const } : r));
  const res = await backendRequest({ edge: uploads.edge(login) }, { route: ROUTES.audit, body: { rows: sent }, budget: "background", timeoutMs });
  if (res.ok) uploads.report(res.status, res.data, login);
  // Upload routes are not the key check: a 401 counts only when the backend says the key itself is bad.
  else if (res.keyRejected) uploads.report(401, { code: "key_rejected" }, login);
  else if (res.status !== null && res.status !== 401) uploads.report(res.status, res.body, login);
  if (!res.ok) {
    if (res.status === null) return { ok: false, retryable: true, reason: `audit batch request failed: ${res.reason}` };
    const after = retryAfterMs(res.headers.get("retry-after"));
    const detail = typeof res.body === "string" ? res.body : res.body === null || res.body === undefined ? res.reason : JSON.stringify(res.body);
    return {
      ok: false,
      status: res.status,
      // Only 413 is about this batch, and a smaller one can pass. A whole-request 400 or 422 comes
      // from the envelope, a proxy or a DTO mismatch, so it is retried unchanged like a 5xx.
      retryable: res.status !== PAYLOAD_TOO_LARGE,
      ...(after === undefined ? {} : { retryAfterMs: after }),
      reason: `audit batch returned ${res.status}: ${detail.slice(0, 200)}`,
    };
  }
  const failures = parseFailures(res.data, rows.length);
  if (!failures) return { ok: false, status: res.status, retryable: true, reason: `audit batch returned ${res.status} without a valid failures list: ${JSON.stringify(res.data ?? null).slice(0, 200)}` };
  const written = isRecord(res.data) && typeof res.data.written === "number" ? res.data.written : rows.length - failures.length;
  return { ok: true, value: { written, failures } };
}
