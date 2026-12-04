import { describe, expect, test } from "bun:test";
import { createObserver } from "../../src/hermes/observe.ts";

function recorder() {
  const calls: unknown[] = [];
  const audit = {
    onDecision: () => undefined,
    onEvent: (event: unknown) => calls.push(event),
  };
  return { calls, audit };
}

describe("observer", () => {
  test("audit always runs, and no sink runs while telemetry is off", () => {
    const { calls, audit } = recorder();
    let sinks = 0;
    const observer = createObserver({ audit, sinks: [() => sinks++], telemetry: () => false });
    observer.onEvent({ event: "post_tool_call", data: {} });
    expect(calls).toHaveLength(1);
    expect(sinks).toBe(0);
  });

  test("sinks run when telemetry is on", () => {
    const { audit } = recorder();
    const seen: unknown[] = [];
    const observer = createObserver({ audit, sinks: [(event) => seen.push(event)], telemetry: () => true });
    observer.onEvent({ event: "post_tool_call", data: {} });
    expect(seen).toHaveLength(1);
  });

  test("a throwing sink does not stop audit or the next sink", () => {
    const { calls, audit } = recorder();
    let reached = 0;
    const observer = createObserver({
      audit,
      sinks: [
        () => {
          throw new Error("boom");
        },
        () => reached++,
      ],
      telemetry: () => true,
    });
    observer.onEvent({ event: "post_tool_call", data: {} });
    expect(calls).toHaveLength(1);
    expect(reached).toBe(1);
  });

  test("a throwing audit does not stop the sinks", () => {
    let reached = 0;
    const audit = {
      onDecision: () => undefined,
      onEvent: () => {
        throw new Error("audit boom");
      },
    };
    const observer = createObserver({ audit, sinks: [() => reached++], telemetry: () => true });
    observer.onEvent({ event: "post_tool_call", data: {} });
    expect(reached).toBe(1);
  });
});
