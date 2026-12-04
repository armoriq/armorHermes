import { describe, expect, test } from "bun:test";
import { callKey } from "../../src/core/usage.ts";
import { toStepUsage } from "../../src/hermes/usage-events.ts";

const conversationOf = (session: string) => `c:${session}`;
const usage = { input_tokens: 100, output_tokens: 10, cache_read_tokens: 3, cache_write_tokens: 4, reasoning_tokens: 2 };

function event(name: string, data: Record<string, unknown>) {
  return {
    event: name,
    data: {
      session_id: "s1",
      conversation_id: "conv-1",
      turn_id: "t1",
      api_request_id: "req-1",
      api_call_count: 1,
      model: "claude-sonnet-5",
      provider: "anthropic",
      ended_at: 1796134074.31332,
      usage,
      ...data,
    },
  };
}

describe("toStepUsage", () => {
  test("maps a recorded post_api_request onto the Hermes session and the request id", () => {
    const step = toStepUsage(event("post_api_request", {}), conversationOf);
    expect(step).not.toBeNull();
    expect(String(step!.sessionId)).toBe("c:s1");
    expect(step!.entry).toEqual({ model: "claude-sonnet-5", inputTokens: 100, outputTokens: 10, cacheReadTokens: 3, cacheWriteTokens: 4 });
    expect(step!.reasoningTokens).toBe(2);
    expect(step!.at).toBe(1796134074313);
    expect(callKey(step!)).toBe("req-1");
    expect(step!.costUsd).not.toBeNull();
    expect(step!.costUsd).toBeGreaterThan(0);
  });

  test("the same event twice gives the same key", () => {
    const first = toStepUsage(event("post_api_request", {}), conversationOf);
    const second = toStepUsage(event("post_api_request", {}), conversationOf);
    expect(callKey(first!)).toBe(callKey(second!));
  });

  test("a missing request id falls back to turn_id and api_call_count", () => {
    const step = toStepUsage(event("post_api_request", { api_request_id: "" }), conversationOf);
    expect(callKey(step!)).toBe("t1:1");
  });

  test("time comes from ended_at in seconds, else now", () => {
    const step = toStepUsage(event("post_api_request", { ended_at: 1700000000 }), conversationOf);
    expect(step!.at).toBe(1700000000000);
    const before = Date.now();
    const now = toStepUsage(event("post_api_request", { ended_at: "later" }), conversationOf);
    expect(now!.at).toBeGreaterThanOrEqual(before);
  });

  test("missing or invalid token counts are skipped, never thrown", () => {
    const bad = [
      { usage: undefined },
      { usage: { input_tokens: -1, output_tokens: 1 } },
      { usage: { input_tokens: 1, output_tokens: Number.NaN } },
      { usage: { input_tokens: "100", output_tokens: 1 } },
      { usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: "x" } },
      { usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 } },
    ];
    for (const patch of bad) expect(toStepUsage(event("post_api_request", patch), conversationOf)).toBeNull();
  });

  test("an unknown model keeps the tokens and has no cost", () => {
    const step = toStepUsage(event("post_api_request", { model: "not-a-real-model" }), conversationOf);
    expect(step!.entry.inputTokens).toBe(100);
    expect(step!.costUsd).toBeNull();
  });

  test("post_auxiliary_call counts and keeps aux_task", () => {
    const step = toStepUsage(event("post_auxiliary_call", { aux_task: "memory_review" }), conversationOf);
    expect(step).not.toBeNull();
    expect(step!.auxTask).toBe("memory_review");
    expect(step!.entry.inputTokens).toBe(100);
  });

  test("an auxiliary call without a request id keys on turn and call count", () => {
    const step = toStepUsage(
      { event: "post_auxiliary_call", data: { session_id: "s1", turn_id: "t1", api_call_count: 2, aux_task: "review", model: "m", ended_at: 1700000000, usage } },
      conversationOf,
    );
    expect(callKey(step!)).toBe("t1:2");
    expect(step!.at).toBe(1700000000000);
    expect(step!.auxTask).toBe("review");
  });

  test("other events and malformed payloads are ignored", () => {
    expect(toStepUsage({ event: "post_tool_call", data: {} }, conversationOf)).toBeNull();
    expect(toStepUsage(null, conversationOf)).toBeNull();
    expect(toStepUsage("x", conversationOf)).toBeNull();
    expect(toStepUsage({ event: "post_api_request" }, conversationOf)).toBeNull();
    expect(toStepUsage(event("post_api_request", { session_id: "", conversation_id: "" }), conversationOf)).toBeNull();
  });

  test("an ended_at outside 2000 to 2100 falls back to now instead of breaking the hour", () => {
    const before = Date.now();
    for (const ended_at of [1e13, -5, 1e300, 1]) {
      const step = toStepUsage(event("post_api_request", { ended_at }), conversationOf);
      expect(step!.at).toBeGreaterThanOrEqual(before);
      expect(step!.at).toBeLessThanOrEqual(Date.now());
    }
  });

  test("a token count above the SDK's 32-bit limit makes the event unusable", () => {
    expect(toStepUsage(event("post_api_request", { usage: { ...usage, cache_read_tokens: 3e9 } }), conversationOf)).toBeNull();
  });

  test("fractional token counts are rounded to whole numbers", () => {
    const step = toStepUsage(event("post_api_request", { usage: { ...usage, input_tokens: 5.5, output_tokens: 2.4 } }), conversationOf);
    expect(step!.entry.inputTokens).toBe(6);
    expect(step!.entry.outputTokens).toBe(2);
    expect(Number.isInteger(step!.reasoningTokens)).toBe(true);
  });

  test("a key or session longer than 200 characters becomes a stable short hash", () => {
    const long = "x".repeat(300);
    const a = toStepUsage(event("post_api_request", { api_request_id: long }), () => long);
    const b = toStepUsage(event("post_api_request", { api_request_id: long }), () => long);
    expect(a!.messageId.length).toBeLessThanOrEqual(200);
    expect(String(a!.sessionId).length).toBeLessThanOrEqual(200);
    expect(a!.messageId).toBe(b!.messageId);
    expect(toStepUsage(event("post_api_request", { api_request_id: "short" }), conversationOf)!.messageId).toBe("short");
  });
});
