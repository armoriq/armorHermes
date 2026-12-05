import { describe, expect, test } from "bun:test";
import { bannerText, statusText, type StatusView } from "../../src/hermes/status.ts";

const base: StatusView = {
  version: "0.1.0",
  signedIn: { email: "dev@acme.test", orgId: "org-1", backend: "https://api.armoriq.ai" },
  mode: "enforce",
  orgMode: { mode: "enforce", notices: false },
  failClosed: null,
  policy: { origin: "backend", version: 7, hash: "abcdef0123456789" },
  v2: { active: 2, shadow: 1 },
  mcp: { approved: 3, pending: 1, denied: 0 },
  plan: { id: "plan-1", steps: 4, expiresAt: Date.UTC(2026, 11, 2, 12, 0) },
  telemetry: true,
  telemetrySource: "you",
  org: { locked: false, telemetry: false },
};

describe("banner", () => {
  test("signed out says monitor and how to sign in", () => {
    expect(bannerText({ ...base, signedIn: null, mode: "monitor", orgMode: null })).toBe("ArmorIQ is in monitor mode: nothing is blocked. Sign in with `armoriq login --product armorhermes`.");
  });

  test("Block names the plan tool", () => {
    expect(bannerText(base)).toContain("Block");
    expect(bannerText(base)).toContain("armoriq_register_intent_plan");
  });

  test("Quiet and Show in chat say nothing is blocked", () => {
    expect(bannerText({ ...base, mode: "monitor", orgMode: { mode: "shadow", notices: false } })).toContain("Quiet");
    expect(bannerText({ ...base, mode: "monitor", orgMode: { mode: "shadow", notices: true } })).toContain("Show in chat");
  });

  test("a fail-closed state is named", () => {
    expect(bannerText({ ...base, failClosed: "the ArmorIQ backend is unreachable (HTTP 503); only read calls run until it answers" })).toContain("unreachable");
  });

  test("is one short paragraph with no tables, for chat surfaces", () => {
    for (const view of [base, { ...base, signedIn: null }]) {
      const text = bannerText(view);
      expect(text).not.toContain("|");
      expect(text.length).toBeLessThan(400);
    }
  });
});

describe("status", () => {
  test("lists mode, sign-in, policy, MCP servers and the plan", () => {
    const text = statusText(base);
    expect(text).toContain("Mode: Block");
    expect(text).toContain("Signed in: dev@acme.test (workspace org-1)");
    expect(text).toContain("Policy: workspace profile v7 (abcdef012345)");
    expect(text).toContain("Workspace v2 policies: 2 active, 1 shadow");
    expect(text).toContain("MCP servers: 3 approved, 1 pending, 0 denied");
    expect(text).toContain("Plan: plan-1, 4 steps, token valid until 2026-12-02T12:00:00.000Z");
    expect(text).toContain("Telemetry: on (you)");
    expect(text).toContain("Org lock: off");
  });

  test("org consent is named and the lock is shown", () => {
    const text = statusText({ ...base, telemetrySource: "org", org: { locked: true, telemetry: true } });
    expect(text).toContain("Telemetry: on (org)");
    expect(text).toContain("Org lock: on");
  });

  test("signed out and no plan", () => {
    const text = statusText({ ...base, signedIn: null, mode: "monitor", orgMode: null, policy: { origin: "default", version: null, hash: "0123456789ab" }, plan: null, telemetry: false });
    expect(text).toContain("Mode: Monitor (signed out)");
    expect(text).toContain("Signed in: no");
    expect(text).toContain("Plan: none in this conversation");
    expect(text).toContain("Telemetry: off");
  });
});
