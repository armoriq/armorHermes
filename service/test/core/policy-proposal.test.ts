import { describe, expect, test } from "bun:test";
import { canonicalPolicyHash, normalizePolicyIr } from "../../src/core/policy.ts";
import { buildProposal, emptyPolicy, jsonPatchForPolicy, proposalProblem, withDefaultDecision, PROPOSAL_TTL_MS } from "../../src/core/policy-proposal.ts";
import { defaultPolicyState } from "../../src/core/policy-state.ts";
import { HERMES_VOCABULARY } from "../../src/hermes/tools.ts";

const at = new Date("2026-12-02T10:00:00.000Z");
const state = defaultPolicyState(at);
const tools = HERMES_VOCABULARY;
const normalize = (policy: unknown) => normalizePolicyIr(policy, tools.native);

const ir = (statements: unknown[], decision = "deny") => ({
  schemaVersion: "armor.policy.v1",
  kind: "PolicyProfile",
  metadata: { name: "current", description: "" },
  defaults: { decision, conflictResolution: "deny_overrides" },
  statements,
});

const statement = (id: string, effect: string, tool: string) => ({
  id,
  effect,
  principal: { type: "agent", id: "hermes" },
  action: { type: "tool", eq: tool },
  resource: { type: "workspace", scope: "current" },
  conditions: [],
});

describe("buildProposal", () => {
  test("records the base, the proposal hash and a 30 minute expiry", () => {
    const proposed = ir([statement("no-shell", "forbid", "terminal")]);
    const proposal = buildProposal(state, proposed, { reason: "default deny", source: "deterministic", now: at }, tools);
    expect(proposal.proposalId).toMatch(/^pol_[a-f0-9]{8}$/);
    expect(proposal.stagedAt).toBe(at.toISOString());
    expect(proposal.expiresAt).toBe(new Date(at.getTime() + PROPOSAL_TTL_MS).toISOString());
    expect(proposal.baseVersion).toBe(0);
    expect(proposal.basePolicyHash).toBe(canonicalPolicyHash(normalize(state.policy)));
    expect(proposal.proposedPolicy).toEqual(normalize(proposed));
    expect(proposal.proposalHash).toHaveLength(64);
    expect(proposal.reason).toBe("default deny");
    expect(proposal.source).toEqual({ type: "deterministic" });
  });

  test("a patch replaces the default and swaps the statements", () => {
    const proposal = buildProposal(state, ir([statement("no-shell", "forbid", "terminal")]), { reason: "r", source: "deterministic", now: at }, tools);
    expect(proposal.patch).toEqual([
      { op: "replace", path: "/defaults", value: expect.objectContaining({ decision: "deny" }) },
      { op: "remove", path: "/statements/allow-all" },
      { op: "add", path: "/statements/-", value: expect.objectContaining({ id: "no-shell" }) },
    ]);
  });

  test("a removed statement is a remove patch and an unchanged policy has none", () => {
    const withRule = normalize(ir([statement("no-shell", "forbid", "terminal")]));
    const stateWithRule = { ...state, policy: withRule, version: 1 };
    expect(jsonPatchForPolicy(withRule, ir([]), tools)).toEqual([{ op: "remove", path: "/statements/no-shell" }]);
    expect(jsonPatchForPolicy(withRule, withRule, tools)).toEqual([]);
    expect(buildProposal(stateWithRule, withRule, { reason: "r", source: "deterministic", now: at }, tools).patch).toEqual([]);
  });
});

describe("proposalProblem", () => {
  const proposed = ir([statement("no-shell", "forbid", "terminal")]);
  test("accepts a fresh proposal against the same base", () => {
    const proposal = buildProposal(state, proposed, { reason: "r", source: "deterministic", now: at }, tools);
    expect(proposalProblem(proposal, state, tools, at)).toBeNull();
  });

  test("refuses a proposal with no base hash", () => {
    const proposal = { ...buildProposal(state, proposed, { reason: "r", source: "deterministic", now: at }, tools), basePolicyHash: "" };
    expect(proposalProblem(proposal, state, tools, at)?.code).toBe("base_hash");
  });

  test("refuses an expired proposal", () => {
    const proposal = buildProposal(state, proposed, { reason: "r", source: "deterministic", now: at }, tools);
    expect(proposalProblem(proposal, state, tools, new Date(at.getTime() + PROPOSAL_TTL_MS + 1))?.error).toContain("expired");
  });

  test("refuses a changed base version or hash", () => {
    const proposal = buildProposal(state, proposed, { reason: "r", source: "deterministic", now: at }, tools);
    expect(proposalProblem(proposal, { ...state, version: 2 }, tools, at)?.error).toContain("base v0");
    expect(proposalProblem(proposal, { ...state, policy: ir([], "deny") }, tools, at)?.error).toContain("Policy changed");
  });

  test("refuses a tampered proposal", () => {
    const proposal = buildProposal(state, proposed, { reason: "r", source: "deterministic", now: at }, tools);
    expect(proposalProblem({ ...proposal, proposalHash: "0".repeat(64) }, state, tools, at)?.error).toContain("hash mismatch");
    expect(proposalProblem({ ...proposal, proposedPolicy: null }, state, tools, at)?.error).toContain("hash mismatch");
  });
});

describe("policy transforms", () => {
  test("default decision accepts aliases", () => {
    expect(normalize(withDefaultDecision(state.policy, "deny", tools)).defaults.decision).toBe("deny");
    expect(normalize(withDefaultDecision(state.policy, "hold", tools)).defaults.decision).toBe("hold");
  });

  test("reset is empty and default-deny", () => {
    const policy = normalize(emptyPolicy("current", tools));
    expect(policy.defaults.decision).toBe("deny");
    expect(policy.statements).toEqual([]);
  });
});
