import type { HermesAudit } from "./audit.ts";

export type EventSink = (event: Readonly<Record<string, unknown>>) => void;

export interface ObserverDeps {
  readonly audit: HermesAudit;
  readonly sinks: readonly EventSink[];
  readonly telemetry: () => boolean;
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
