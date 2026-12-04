import type { Decision, TokenUsageEntry } from "../core/types.ts";
import { callKey, validAt } from "../core/usage.ts";
import { HERMES_VOCABULARY } from "./tools.ts";
import { toStepUsage } from "./usage-events.ts";

export type ModelCall = TokenUsageEntry & { readonly key: string; readonly at: number; readonly costUsd: number | null };

export type ToolSpan = {
  readonly sessionId: string;
  readonly callId: string;
  readonly tool: string;
  readonly args: unknown;
  readonly mcpServer: string | null;
};

export type TraceEvent =
  | { readonly kind: "turn_start"; readonly sessionId: string; readonly at: number }
  | { readonly kind: "decision"; readonly call: ToolSpan; readonly decision: Decision; readonly at: number }
  | { readonly kind: "tool"; readonly call: ToolSpan; readonly ok: boolean; readonly outputBytes: number; readonly durationMs: number | null; readonly at: number }
  | { readonly kind: "model"; readonly sessionId: string; readonly calls: readonly ModelCall[] }
  | { readonly kind: "model_error"; readonly sessionId: string; readonly model: string; readonly reason: string; readonly at: number }
  | { readonly kind: "subagent"; readonly parentSessionId: string; readonly childSessionId: string; readonly status: string; readonly durationMs: number | null; readonly at: number }
  | { readonly kind: "turn_end"; readonly sessionId: string; readonly at: number };

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string => (typeof value === "string" ? value : "");
const count = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;

function serverOf(tool: string): string | null {
  return HERMES_VOCABULARY.mcpServerCandidates(tool)[0] || null;
}

// Maps one observed Hermes hook onto trace events. Metadata only: message and tool output text are
// never carried. Times come from the event's own `at`, so a replayed spool keeps real timings.
export function toTraceEvents(event: unknown, conversationOf: (session: string) => string, clock = () => Date.now()): TraceEvent[] {
  if (!isRecord(event)) return [];
  const happened = typeof event.at === "number" ? Math.round(event.at * 1000) : Number.NaN;
  const now = () => (validAt(happened) ? happened : clock());
  const kind = text(event.event);
  const data = event.data;
  if (!isRecord(data)) return [];
  const session = text(data.session_id) || text(data.conversation_id);
  const sessionId = session ? conversationOf(session) : "";

  if (kind === "pre_llm_call") return sessionId ? [{ kind: "turn_start", sessionId, at: now() }] : [];
  if (kind === "post_llm_call" || kind === "on_session_end") return sessionId ? [{ kind: "turn_end", sessionId, at: now() }] : [];

  if (kind === "post_tool_call") {
    const tool = text(data.tool_name);
    if (!sessionId || !tool || text(data.status) === "blocked") return [];
    return [
      {
        kind: "tool",
        call: { sessionId, callId: text(data.tool_call_id), tool, args: isRecord(data.args) ? data.args : {}, mcpServer: serverOf(tool) },
        ok: text(data.status) === "ok",
        outputBytes: Buffer.byteLength(text(data.result)),
        durationMs: count(data.duration_ms),
        at: now(),
      },
    ];
  }

  if (kind === "post_api_request") {
    const step = toStepUsage(event, conversationOf);
    if (!step) return [];
    return [{ kind: "model", sessionId: step.sessionId, calls: [{ ...step.entry, key: callKey(step), at: step.at, costUsd: step.costUsd }] }];
  }

  if (kind === "api_request_error") {
    if (!sessionId) return [];
    const endedAt = count(data.ended_at);
    const endedMs = endedAt === null ? Number.NaN : Math.round(endedAt * 1000);
    const status = count(data.status_code);
    return [
      {
        kind: "model_error",
        sessionId,
        model: (text(data.model) || "unknown").slice(0, 128),
        reason: text(data.reason) || (status === null ? "error" : `http_${status}`),
        at: validAt(endedMs) ? endedMs : now(),
      },
    ];
  }

  if (kind === "subagent_start" || kind === "subagent_stop") {
    const parent = text(data.parent_session_id);
    const child = text(data.child_session_id);
    if (!parent || !child) return [];
    return [
      {
        kind: "subagent",
        parentSessionId: conversationOf(parent),
        childSessionId: conversationOf(child),
        status: kind === "subagent_start" ? "started" : text(data.child_status) || "stopped",
        durationMs: kind === "subagent_start" ? null : count(data.duration_ms),
        at: now(),
      },
    ];
  }

  return [];
}
