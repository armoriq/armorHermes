import { readFileSync } from "node:fs";
import { telemetryOn, type Settings } from "../daemon/settings.ts";
import { writeAtomic } from "../daemon/state.ts";
import type { SessionID, StepUsage } from "../core/types.ts";
import { costOf } from "./usage-events.ts";

export const MAX_BACKFILL_ROWS = 500;

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string => (typeof value === "string" ? value : "");
const count = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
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
export function backfillNeeded(file: string, settings: Settings, binding: string | null): boolean {
  return telemetryOn(settings, binding) && binding !== null && !hasBackfilled(file, binding);
}

// One step per session and model from Hermes' own per-session totals. A bad row is skipped.
export function backfillSteps(rows: unknown): StepUsage[] {
  if (!Array.isArray(rows)) return [];
  const seen = new Set<string>();
  const steps: StepUsage[] = [];
  for (const raw of rows) {
    if (!isRecord(raw)) continue;
    const id = text(raw.id);
    const model = text(raw.model);
    const started = count(raw.started_at);
    const inputTokens = count(raw.input_tokens);
    const outputTokens = count(raw.output_tokens);
    const cacheReadTokens = optionalCount(raw.cache_read_tokens);
    const cacheWriteTokens = optionalCount(raw.cache_write_tokens);
    const reasoningTokens = optionalCount(raw.reasoning_tokens);
    if (!id || !model || started === null || started <= 0) continue;
    if (inputTokens === null || outputTokens === null || cacheReadTokens === null || cacheWriteTokens === null || reasoningTokens === null) continue;
    if (inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens === 0) continue;
    const key = `history:${id}:${model}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const entry = { model, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens };
    const cost = count(raw.cost_usd);
    steps.push({
      sessionId: id as SessionID,
      messageId: key,
      partId: "",
      at: Math.round(started * 1000),
      repo: "",
      entry,
      reasoningTokens,
      // The SDK table and the token counts come from the same source, so cost agrees with tokens.
      costUsd: costOf(entry) ?? (cost !== null && cost > 0 ? cost : null),
    });
  }
  return steps;
}

export type BackfillDeps = {
  readonly telemetry: () => boolean;
  readonly binding: () => string | null;
  readonly file: string;
  // The token minted with the banner reply; null when no request is pending for this login.
  readonly token: () => string | null;
  readonly consumeToken: () => void;
  readonly backfill: (steps: readonly StepUsage[]) => void | Promise<void>;
};

// The plugin sends once per login. A refusal (off, signed out, wrong token, too many rows, all bad)
// writes no marker. The marker is written only after the pump has persisted the rows.
export async function backfillRequest(body: unknown, deps: BackfillDeps): Promise<{ accepted: number }> {
  if (!deps.telemetry()) return { accepted: 0 };
  const binding = deps.binding();
  if (!binding || hasBackfilled(deps.file, binding)) return { accepted: 0 };
  const sent = isRecord(body) && typeof body.token === "string" ? body.token : "";
  const expected = deps.token();
  if (!sent || !expected || sent !== expected) return { accepted: 0 };
  const sessions = isRecord(body) && Array.isArray(body.sessions) ? body.sessions : null;
  if (!sessions || sessions.length === 0 || sessions.length > MAX_BACKFILL_ROWS) return { accepted: 0 };
  const steps = backfillSteps(sessions);
  if (steps.length === 0) return { accepted: 0 };
  try {
    await deps.backfill(steps);
  } catch {
    return { accepted: 0 };
  }
  deps.consumeToken();
  markBackfilled(deps.file, binding);
  return { accepted: steps.length };
}
