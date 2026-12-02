import { createHash, randomUUID } from "node:crypto";
import { canonicalPolicyHash, normalizePolicyIr } from "./policy.ts";
import type { PolicyState } from "./policy-state.ts";
import type { ToolVocabulary } from "./product.ts";

export const PROPOSAL_TTL_MS = 30 * 60 * 1000;

// A staged change. It is built from the state it was staged against, so a
// later local change makes it stale instead of silently overwriting it.
export type PolicyProposal = {
  readonly proposalId: string;
  readonly stagedAt: string;
  readonly expiresAt: string;
  readonly baseVersion: number;
  readonly basePolicyHash: string;
  readonly reason: string;
  readonly source: { readonly type: string };
  readonly proposedPolicy: unknown;
  readonly patch: readonly unknown[];
  readonly proposalHash: string;
};

export type ProposalProblem = { readonly code: "expired" | "base_version" | "base_hash" | "hash"; readonly error: string };

export function proposalId(): string {
  return `pol_${randomUUID().replace(/-/g, "").slice(0, 8)}`;
}

export function hashJson(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, stableValue((value as Record<string, unknown>)[key])]),
    );
  }
  return value;
}

function stableJson(value: unknown): string {
  return JSON.stringify(stableValue(value));
}

export function jsonPatchForPolicy(currentPolicy: unknown, proposedPolicy: unknown, tools: ToolVocabulary): unknown[] {
  const current = normalizePolicyIr(currentPolicy, tools.native);
  const proposed = normalizePolicyIr(proposedPolicy, tools.native);
  const patch: unknown[] = [];
  if (stableJson(current.defaults) !== stableJson(proposed.defaults)) patch.push({ op: "replace", path: "/defaults", value: proposed.defaults });
  if (stableJson(current.metadata) !== stableJson(proposed.metadata)) patch.push({ op: "replace", path: "/metadata", value: proposed.metadata });
  const currentById = new Map(current.statements.map((statement) => [statement.id, statement]));
  const proposedById = new Map(proposed.statements.map((statement) => [statement.id, statement]));
  for (const statement of current.statements) {
    if (!proposedById.has(statement.id)) patch.push({ op: "remove", path: `/statements/${statement.id}` });
  }
  for (const statement of proposed.statements) {
    const existing = currentById.get(statement.id);
    if (!existing) patch.push({ op: "add", path: "/statements/-", value: statement });
    else if (stableJson(existing) !== stableJson(statement)) patch.push({ op: "replace", path: `/statements/${statement.id}`, value: statement });
  }
  return patch;
}

export function buildProposal(
  state: PolicyState,
  proposedPolicy: unknown,
  options: { readonly reason: string; readonly source: string; readonly now?: Date },
  tools: ToolVocabulary,
): PolicyProposal {
  const at = (options.now ?? new Date()).toISOString();
  const proposed = normalizePolicyIr(proposedPolicy, tools.native);
  return {
    proposalId: proposalId(),
    stagedAt: at,
    expiresAt: new Date(Date.parse(at) + PROPOSAL_TTL_MS).toISOString(),
    baseVersion: state.version,
    basePolicyHash: canonicalPolicyHash(normalizePolicyIr(state.policy, tools.native)),
    reason: options.reason,
    source: { type: options.source },
    proposedPolicy: proposed,
    patch: jsonPatchForPolicy(state.policy, proposed, tools),
    proposalHash: hashJson(proposed),
  };
}

export function proposalProblem(proposal: PolicyProposal, state: PolicyState, tools: ToolVocabulary, now: Date): ProposalProblem | null {
  const expiresAt = Date.parse(proposal.expiresAt);
  if (!Number.isFinite(expiresAt) || now.getTime() > expiresAt) {
    return { code: "expired", error: "Staged policy proposal expired. Please stage it again." };
  }
  if (Number.isFinite(proposal.baseVersion) && proposal.baseVersion !== state.version) {
    return {
      code: "base_version",
      error: `Policy changed since proposal was staged (base v${proposal.baseVersion}, current v${state.version}). Please review and stage again.`,
    };
  }
  const currentHash = canonicalPolicyHash(normalizePolicyIr(state.policy, tools.native));
  if (proposal.basePolicyHash && proposal.basePolicyHash !== currentHash) {
    return { code: "base_hash", error: "Policy changed since proposal was staged. Please review and stage again." };
  }
  if (!proposal.proposedPolicy || proposal.proposalHash !== hashJson(proposal.proposedPolicy)) {
    return { code: "hash", error: "Staged policy proposal hash mismatch. Refusing to apply." };
  }
  return null;
}

export function normalizeDefaultDecision(raw: string): "allow" | "deny" | "hold" | "" {
  const value = raw.toLowerCase().replace(/[-\s]+/g, "_").trim();
  if (value === "allow" || value === "deny" || value === "hold") return value;
  if (["ask", "approval", "require_approval"].includes(value)) return "hold";
  return "";
}

export function withDefaultDecision(policy: unknown, decision: "allow" | "deny" | "hold", tools: ToolVocabulary): unknown {
  const current = normalizePolicyIr(policy, tools.native);
  return normalizePolicyIr({ ...current, defaults: { ...current.defaults, decision } }, tools.native);
}

export function emptyPolicy(name: string, tools: ToolVocabulary): unknown {
  return normalizePolicyIr(
    {
      schemaVersion: "armor.policy.v1",
      kind: "PolicyProfile",
      metadata: { name, description: "" },
      defaults: { decision: "deny", conflictResolution: "deny_overrides" },
      statements: [],
    },
    tools.native,
  );
}
