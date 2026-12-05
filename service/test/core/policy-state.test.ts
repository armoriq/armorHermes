import { describe, expect, test } from "bun:test";
import { changePolicy, defaultPolicyState, readPolicyState } from "../../src/core/policy-state.ts";

const now = () => new Date("2026-12-02T10:00:00.000Z");
const allowAll = defaultPolicyState(now()).policy;
const denyAll = { schemaVersion: "armor.policy.v1", defaults: { decision: "deny" }, statements: [] };
const hashOf = (policy: unknown) => JSON.stringify(policy);

describe("policy state", () => {
  test("a missing state is the all-allow default at version 0", () => {
    const state = defaultPolicyState(now());
    expect(state.version).toBe(0);
    expect(state.updatedAt).toBe("2026-12-02T10:00:00.000Z");
    expect(state.history).toEqual([]);
    expect(state.policy).toMatchObject({ defaults: { decision: "allow" }, statements: [{ id: "allow-all" }] });
  });

  test("reads a state file and a bare policy file", () => {
    const wrapped = readPolicyState(JSON.stringify({ version: 3, updatedAt: "x", updatedBy: "command", policy: denyAll, history: [] }));
    expect(wrapped.ok).toBe(true);
    if (!wrapped.ok) return;
    expect(wrapped.state.version).toBe(3);
    expect(wrapped.state.updatedBy).toBe("command");
    expect(wrapped.state.policy).toEqual(denyAll);

    const bare = readPolicyState(JSON.stringify(denyAll));
    expect(bare.ok).toBe(true);
    if (!bare.ok) return;
    expect(bare.state.version).toBe(0);
    expect(bare.state.updatedBy).toBeNull();
    expect(bare.state.history).toEqual([]);
    expect(bare.state.policy).toEqual(denyAll);
  });

  test("a malformed file is an error, not a silent allow-all reset", () => {
    expect(readPolicyState("{ nope").ok).toBe(false);
    expect(readPolicyState("[]").ok).toBe(false);
    expect(readPolicyState('"allow"').ok).toBe(false);
    const bad = readPolicyState("{ nope");
    expect(bad.ok ? "" : bad.error).toContain("is not valid JSON");
  });

  test("changePolicy bumps the version and records history without mutating the input", () => {
    const before = defaultPolicyState(now());
    const after = changePolicy(before, denyAll, { updatedBy: "command", reason: "add deny write_file", now: now() });
    expect(after.version).toBe(1);
    expect(after.updatedBy).toBe("command");
    expect(after.updatedAt).toBe("2026-12-02T10:00:00.000Z");
    expect(after.history).toHaveLength(1);
    expect(after.history[0]).toMatchObject({ version: 1, updatedBy: "command", reason: "add deny write_file", policy: denyAll });
    expect(after.policy).toEqual(denyAll);
    expect(before.version).toBe(0);
    expect(before.history).toEqual([]);
  });
});
