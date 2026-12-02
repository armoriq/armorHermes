import { compilePolicy, normalizePolicyIr, type Statement } from "./policy.ts";
import type { ToolVocabulary } from "./product.ts";

// Merging always keeps the stricter choice, so combining bundles can never make
// the result more permissive than any input.
const DEFAULT_RANK: Readonly<Record<string, number>> = { allow: 0, hold: 1, deny: 2 };
const EFFECT_RANK: Readonly<Record<string, number>> = { permit: 0, require_approval: 1, forbid: 2 };

function ruleKey(statement: Statement): string {
  return JSON.stringify([statement.principal, statement.action, statement.resource, statement.conditions]);
}

// ArmorClaude scripts/lib/policy-merge.mjs at ede564e.
export function mergePolicies(policies: readonly unknown[], options: { readonly name?: string; readonly description?: string }, tools: ToolVocabulary): unknown {
  if (policies.length === 0) throw new Error("mergePolicies requires at least one policy");
  const normalized = policies.map((policy) => normalizePolicyIr(policy, tools.native));

  let decision = "allow";
  for (const policy of normalized) {
    if ((DEFAULT_RANK[policy.defaults.decision] ?? 0) > (DEFAULT_RANK[decision] ?? 0)) decision = policy.defaults.decision;
  }

  const byKey = new Map<string, Statement>();
  for (const policy of normalized) {
    for (const statement of policy.statements) {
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
