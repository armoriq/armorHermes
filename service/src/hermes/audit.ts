import { toAuditRow } from "../core/audit.ts";
import type { AuditRow, AuditStatus, Capability, Decision, DenyCode, Log, SessionID, ToolCall } from "../core/types.ts";
import type { DecisionRecord, HermesDecision } from "./decide.ts";
import type { SessionStore } from "./sessions.ts";
import { capabilityOf, HERMES } from "./tools.ts";

const DELEGATE_TOOL = "armoriq_trust_delegate";

const REMEMBERED_CALLS = 2048;

export interface AuditDeps {
  readonly enqueue: (row: AuditRow) => void;
  readonly sessions: SessionStore;
  readonly identity: () => { readonly userId: string; readonly email: string } | null;
  readonly log: Log;
  readonly now: () => number;
}

export interface HermesAudit {
  onDecision(record: DecisionRecord): void;
  onEvent(event: unknown): void;
}

type Remembered = { readonly decision: Decision; readonly orgMonitor: boolean; readonly denied: boolean };

const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

export function coreDecision(d: HermesDecision): Decision {
  if (d.kind === "ask") return { kind: "hold", ruleId: null, reason: d.reason };
  if (d.kind === "deny") return { kind: "deny", code: d.code as DenyCode, reason: d.reason, ruleId: d.ruleId };
  return d;
}

export function createHermesAudit(deps: AuditDeps): HermesAudit {
  const calls = new Map<string, Remembered>();
  const remember = (key: string, value: Remembered) => {
    calls.delete(key);
    calls.set(key, value);
    if (calls.size > REMEMBERED_CALLS) calls.delete(calls.keys().next().value!);
  };
  const callKey = (conversation: string, callId: string) => `${conversation}\n${callId}`;

  function row(input: { conversation: SessionID; callId: string; tool: string; args: Readonly<Record<string, unknown>>; status: AuditStatus; decision: Decision | null; output: string | null; error: string | null; durationMs: number | null; capability: Capability; orgMonitor: boolean }): void {
    const who = deps.identity();
    if (!who) return;
    const { session, root } = deps.sessions.pair(input.conversation);
    const call: ToolCall = { sessionId: input.conversation, callId: input.callId, tool: input.tool, args: input.args };
    try {
      deps.enqueue(
        toAuditRow(
          { call, session, root, status: input.status, decision: input.decision, output: input.output, error: input.error, durationMs: input.durationMs, at: deps.now(), userId: who.userId || undefined, userEmail: who.email || undefined, capability: input.capability, orgMonitor: input.orgMonitor },
          HERMES,
        ),
      );
    } catch (error) {
      deps.log.error("audit enqueue failed", { error: String(error) });
    }
  }

  return {
    onDecision(record) {
      const conversation = (record.ids.conversation_id || record.ids.session_id) as SessionID;
      const decision = coreDecision(record.decision);
      const denied = record.status !== "allowed";
      if (record.ids.tool_call_id) remember(callKey(conversation, record.ids.tool_call_id), { decision, orgMonitor: record.orgMonitor, denied });
      if (!denied) return;
      row({ conversation, callId: record.ids.tool_call_id, tool: record.tool, args: record.args, status: record.status === "held" ? "held" : "blocked", decision, output: null, error: null, durationMs: null, capability: record.capability, orgMonitor: false });
    },

    onEvent(event) {
      if (!isRecord(event) || event.event !== "post_tool_call" || !isRecord(event.data)) return;
      const data = event.data;
      const tool = str(data.tool_name);
      const status = str(data.status);
      if (!tool || status === "blocked") return;
      const conversation = (str(data.conversation_id) || str(data.session_id)) as SessionID;
      if (!conversation) return;
      const callId = str(data.tool_call_id);
      const known = callId ? calls.get(callKey(conversation, callId)) : undefined;
      if (known?.denied) return;
      const ok = status === "ok";
      const duration = typeof data.duration_ms === "number" && Number.isFinite(data.duration_ms) ? data.duration_ms : null;
      row({
        conversation,
        callId,
        tool,
        args: isRecord(data.args) ? data.args : {},
        status: ok ? "success" : "failed",
        decision: known?.decision ?? null,
        // A delegation's reply is the sub-agent's token.
        output: ok && tool !== DELEGATE_TOOL ? str(data.result) : null,
        error: ok ? null : str(data.error_message) || str(data.error_type) || status || "failed",
        durationMs: duration,
        capability: capabilityOf(tool, ""),
        orgMonitor: known?.orgMonitor ?? false,
      });
    },
  };
}
