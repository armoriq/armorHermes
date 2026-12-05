import { readFileSync } from "node:fs";
import { telemetryOn, type Settings } from "../daemon/settings.ts";
import { writeAtomic } from "../daemon/state.ts";
import type { SessionID, StepUsage } from "../core/types.ts";
import { boundedId, validAt, wholeCount } from "../core/usage.ts";
import { costOf } from "./usage-events.ts";

export const MAX_BACKFILL_ROWS = 500;

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string => (typeof value === "string" ? value : "");
const count = wholeCount;
const seconds = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
const optionalCount = (value: unknown): number | null => (value === undefined || value === null ? 0 : count(value));

type Marker = { bindings: Record<string, string> };

export function loadBackfill(file: string): Marker {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return { bindings: {} };
  }
  if (!isRecord(raw) || !isRecord(raw.bindings)) return { bindings: {} };
  const bindings: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw.bindings)) if (typeof value === "string") bindings[key] = value;
  return { bindings };
}

export function hasBackfilled(file: string, binding: string): boolean {
  return Object.hasOwn(loadBackfill(file).bindings, binding);
}

export function markBackfilled(file: string, binding: string, at = new Date()): void {
  const marker = loadBackfill(file);
  writeAtomic(file, `${JSON.stringify({ bindings: { ...marker.bindings, [binding]: at.toISOString() } })}\n`);
}

// The banner asks the plugin to start a backfill only while consent is live and this login has not sent one.
export function backfillNeeded(file: string, settings: Settings, binding: string | null, org = false): boolean {
  return telemetryOn(settings, binding, org) && binding !== null && !hasBackfilled(file, binding);
}

// One step per session and model from Hermes' own per-session totals. A bad row is skipped.
export function backfillSteps(rows: unknown): StepUsage[] {
  if (!Array.isArray(rows)) return [];
  const seen = new Set<string>();
  const steps: StepUsage[] = [];
  for (const raw of rows) {
    if (!isRecord(raw)) continue;
    const id = text(raw.id);
    const model = text(raw.model).slice(0, 128);
    const startedAt = seconds(raw.started_at);
    const started = startedAt === null ? null : Math.round(startedAt * 1000);
    const inputTokens = count(raw.input_tokens);
    const outputTokens = count(raw.output_tokens);
    const cacheReadTokens = optionalCount(raw.cache_read_tokens);
    const cacheWriteTokens = optionalCount(raw.cache_write_tokens);
    const reasoningTokens = optionalCount(raw.reasoning_tokens);
    if (!id || !model || started === null || !validAt(started)) continue;
    if (inputTokens === null || outputTokens === null || cacheReadTokens === null || cacheWriteTokens === null || reasoningTokens === null) continue;
    if (inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens + reasoningTokens === 0) continue;
    const key = boundedId(`history:${id}:${model}`);
    if (seen.has(key)) continue;
    seen.add(key);
    const entry = { model, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens };
    const cost = typeof raw.cost_usd === "number" && Number.isFinite(raw.cost_usd) && raw.cost_usd > 0 ? raw.cost_usd : null;
    steps.push({
      sessionId: boundedId(id) as SessionID,
      messageId: key,
      partId: "",
      at: started,
      repo: "",
      entry,
      reasoningTokens,
      // The SDK table and the token counts come from the same source, so cost agrees with tokens.
      costUsd: costOf(entry) ?? cost,
    });
  }
  return steps;
}

export type BackfillDeps = {
  readonly telemetry: () => boolean;
  readonly binding: () => string | null;
  readonly file: string;
  // When consent was given (ms), or null. A session active since then is counted live, not here.
  readonly since: () => number | null;
  // The token minted with the banner reply; null when no request is pending for this login.
  readonly token: () => string | null;
  readonly consumeToken: () => void;
  // True once the pump has saved the steps.
  readonly backfill: (steps: readonly StepUsage[]) => Promise<boolean>;
};

// Limitation: a session active since consent is skipped whole, so its tokens from before consent are
// not sent; counting it here too would double count the part live sync already sent.
function beforeConsent(rows: readonly unknown[], since: number | null): unknown[] {
  if (since === null) return [...rows];
  return rows.filter((raw) => {
    if (!isRecord(raw)) return false;
    const last = seconds(raw.last_active) ?? seconds(raw.started_at);
    return last !== null && last * 1000 < since;
  });
}

// The plugin sends batches of up to 500 rows with one token; the batch marked final (a missing
// flag counts as final) consumes the token and writes the marker, only after the pump saved it.
// A refusal (off, signed out, wrong token, too many rows, all bad, not saved) writes no marker.
export async function backfillRequest(body: unknown, deps: BackfillDeps): Promise<{ accepted: number }> {
  if (!deps.telemetry()) return { accepted: 0 };
  const binding = deps.binding();
  if (!binding || hasBackfilled(deps.file, binding)) return { accepted: 0 };
  const sent = isRecord(body) && typeof body.token === "string" ? body.token : "";
  const expected = deps.token();
  if (!sent || !expected || sent !== expected) return { accepted: 0 };
  const sessions = isRecord(body) && Array.isArray(body.sessions) ? body.sessions : null;
  // An explicit empty final batch closes a run with no usable history, so it is not read again.
  if (sessions && sessions.length === 0 && isRecord(body) && body.final === true) {
    deps.consumeToken();
    markBackfilled(deps.file, binding);
    return { accepted: 0 };
  }
  if (!sessions || sessions.length === 0 || sessions.length > MAX_BACKFILL_ROWS) return { accepted: 0 };
  const final = !(isRecord(body) && body.final === false);
  // Valid rows count as accepted even when live counting covers them, so the plugin goes on.
  const valid = backfillSteps(sessions).length;
  if (valid === 0) return { accepted: 0 };
  const steps = backfillSteps(beforeConsent(sessions, deps.since()));
  if (steps.length > 0) {
    let saved = false;
    try {
      saved = await deps.backfill(steps);
    } catch {
      saved = false;
    }
    if (!saved) return { accepted: 0 };
  }
  if (final) {
    deps.consumeToken();
    markBackfilled(deps.file, binding);
  }
  return { accepted: valid };
}
