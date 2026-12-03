import { compilePolicy, normalizePolicyIr, type Statement } from "./policy.ts";
import type { ToolVocabulary } from "./product.ts";
import type { CompiledPolicy, SessionID } from "./types.ts";

// Merging always keeps the stricter choice, so combining bundles can never make
// the result more permissive than any input.
const DEFAULT_RANK: Readonly<Record<string, number>> = { allow: 0, hold: 1, deny: 2 };
const EFFECT_RANK: Readonly<Record<string, number>> = { permit: 0, require_approval: 1, forbid: 2 };

function ruleKey(statement: Statement): string {
  return JSON.stringify([statement.principal, statement.action, statement.resource, statement.conditions]);
}

// A permit keeps only the tools every other bundle also permits, so a broad
// permit in one bundle cannot open what another bundle's default denies.
function narrowPermit(statement: Statement, others: readonly CompiledPolicy[], tools: ToolVocabulary): Statement | null {
  if (statement.effect !== "permit") return statement;
  const { eq, in: list } = statement.action;
  const targets = list ?? (eq === "*" ? [...tools.native] : eq ? [eq] : []);
  const kept = targets.filter((tool) => others.every((policy) => policy.evaluate({ sessionId: "merge" as SessionID, callId: "merge", tool, args: {} }).effect === "permit"));
  if (kept.length === targets.length) return statement;
  if (kept.length === 0) return null;
  const [only] = kept;
  const action = kept.length === 1 && only !== undefined ? { type: statement.action.type, eq: only } : { type: statement.action.type, in: kept };
  return { ...statement, action };
}

// ArmorClaude scripts/lib/policy-merge.mjs at ede564e, plus narrowPermit.
export function mergePolicies(policies: readonly unknown[], options: { readonly name?: string; readonly description?: string }, tools: ToolVocabulary): unknown {
  if (policies.length === 0) throw new Error("mergePolicies requires at least one policy");
  const normalized = policies.map((policy) => normalizePolicyIr(policy, tools.native));

  let decision = "allow";
  for (const policy of normalized) {
    if ((DEFAULT_RANK[policy.defaults.decision] ?? 0) > (DEFAULT_RANK[decision] ?? 0)) decision = policy.defaults.decision;
  }

  const compiled = normalized.map((policy) => {
    const result = compilePolicy(policy, tools);
    if (!result.ok) throw new Error(`Policy to merge is invalid: ${result.error}`);
    return result.policy;
  });
  const byKey = new Map<string, Statement>();
  for (const [index, policy] of normalized.entries()) {
    const others = compiled.filter((_, other) => other !== index);
    for (const original of policy.statements) {
      const statement = narrowPermit(original, others, tools);
      if (!statement) continue;
      const key = ruleKey(statement);
      const existing = byKey.get(key);
      if (!existing || (EFFECT_RANK[statement.effect] ?? 0) > (EFFECT_RANK[existing.effect] ?? 0)) byKey.set(key, statement);
    }
  }

  const usedIds = new Set<string>();
  const statements: Statement[] = [];
  for (const statement of byKey.values()) {
    const base = statement.id || "stmt";
    let id = base;
    let n = 2;
    while (usedIds.has(id)) id = `${base}-${n++}`;
    usedIds.add(id);
    statements.push({ ...statement, id });
  }

  const merged = {
    schemaVersion: "armor.policy.v1",
    kind: "PolicyProfile",
    metadata: {
      name: options.name ?? "custom-merged",
      description: options.description ?? `Merged (most-restrictive) from: ${normalized.map((policy) => policy.metadata.name).join(", ")}`,
    },
    defaults: { decision, conflictResolution: "deny_overrides" },
    statements,
  };
  const result = compilePolicy(merged, tools);
  if (!result.ok) throw new Error(`Merged policy is invalid: ${result.error}`);
  return merged;
}
