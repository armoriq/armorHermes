import type { SessionID, StepUsage, TokenUsageEntry } from "../core/types.ts";
import { boundedId, validAt, wholeCount } from "../core/usage.ts";

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const text = (value: unknown): string => (typeof value === "string" ? value : "");

// A token count: a finite, non-negative number, rounded. Anything else makes the whole event unusable.
const count = wholeCount;
const seconds = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;

// Absent cache and reasoning buckets are 0; a present but malformed one invalidates the event.
const optionalCount = (value: unknown): number | null => (value === undefined || value === null ? 0 : count(value));

type Prices = Pick<typeof import("@armoriq/sdk"), "computeCostUsd" | "MODEL_PRICES">;
let prices: Prices | undefined;

// The price table is exported only from the SDK root, which takes about 64 ms to load and pulls in
// OpenTelemetry. It is read on the first priced event, not at service start. A synchronous require keeps
// toStepUsage synchronous; the bundler wraps it so the root is not run until this line.
const loadPrices = (): Prices => (prices ??= require("@armoriq/sdk") as Prices);

export function costOf(entry: TokenUsageEntry): number | null {
  const { computeCostUsd, MODEL_PRICES } = loadPrices();
  if (!Object.hasOwn(MODEL_PRICES, entry.model)) return null;
  return computeCostUsd(entry.model, entry.inputTokens, entry.outputTokens, entry.cacheReadTokens, entry.cacheWriteTokens);
}

// Maps the two token-carrying Hermes hooks onto one usage step. Metadata only: no message text.
export function toStepUsage(event: unknown, conversationOf: (session: string) => string): StepUsage | null {
  if (!isRecord(event)) return null;
  const kind = text(event.event);
  if (kind !== "post_api_request" && kind !== "post_auxiliary_call") return null;
  const data = event.data;
  if (!isRecord(data)) return null;

  const session = text(data.session_id) || text(data.conversation_id);
  if (!session) return null;
  const usage = data.usage;
  if (!isRecord(usage)) return null;

  const inputTokens = count(usage.input_tokens);
  const outputTokens = count(usage.output_tokens);
  const cacheReadTokens = optionalCount(usage.cache_read_tokens);
  const cacheWriteTokens = optionalCount(usage.cache_write_tokens);
  const reasoningTokens = optionalCount(usage.reasoning_tokens);
  if (inputTokens === null || outputTokens === null || cacheReadTokens === null || cacheWriteTokens === null || reasoningTokens === null) return null;
  if (inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens === 0) return null;

  const requestId = text(data.api_request_id);
  const callCount = count(data.api_call_count);
  const key = requestId || (text(data.turn_id) && callCount !== null ? `${text(data.turn_id)}:${callCount}` : "");
  if (!key) return null;

  const endedAt = seconds(data.ended_at);
  const endedMs = endedAt === null ? Number.NaN : Math.round(endedAt * 1000);
  const at = validAt(endedMs) ? endedMs : Date.now();
  const entry: TokenUsageEntry = {
    model: (text(data.model) || "unknown").slice(0, 128),
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
  };
  const auxTask = kind === "post_auxiliary_call" ? text(data.aux_task) : "";
  return {
    sessionId: boundedId(conversationOf(session)) as SessionID,
    messageId: boundedId(key),
    partId: "",
    at,
    repo: "",
    entry,
    reasoningTokens,
    costUsd: costOf(entry),
    ...(auxTask ? { auxTask } : {}),
  };
}
