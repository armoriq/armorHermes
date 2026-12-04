import type { HermesAudit } from "./audit.ts";

export type EventSink = (event: Readonly<Record<string, unknown>>) => void;

export interface ObserverDeps {
  readonly audit: HermesAudit;
  readonly sinks: readonly EventSink[];
  readonly telemetry: () => boolean;
  // When consent was granted. A spooled event from before it is audited but never exported.
  readonly telemetrySince?: () => string | null;
}

export interface Observer {
  onEvent(event: unknown): void;
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// Audit is the product and always runs. Telemetry sinks are extra, so a failing
// audit or sink never stops the others and never reaches the tool call.
export function createObserver(deps: ObserverDeps): Observer {
  return {
    onEvent(event) {
      try {
        deps.audit.onEvent(event);
      } catch {
        // The audit row is best-effort here; telemetry still runs.
      }
      if (!deps.telemetry() || !isRecord(event)) return;
      // An event with no time cannot be placed after consent, so it is not exported.
      const since = deps.telemetrySince?.();
      const at = typeof event.at === "number" ? event.at : null;
      if (since) {
        const sinceMs = Date.parse(since);
        if (Number.isFinite(sinceMs) && (at === null || at * 1000 < sinceMs)) return;
      }
      for (const sink of deps.sinks) {
        try {
          sink(event);
        } catch {
          // Fail open on telemetry: never block or delay a tool call.
        }
      }
    },
  };
}
