import { compilePolicy, normalizePolicyIr, type PolicyIr, type Statement } from "./policy.ts";
import type { ToolVocabulary } from "./product.ts";
import type { CompiledPolicy, SessionID } from "./types.ts";

// Merging always keeps the stricter choice, so combining bundles can never make
// the result more permissive than any input.
const DEFAULT_RANK: Readonly<Record<string, number>> = { allow: 0, hold: 1, deny: 2 };
const EFFECT_RANK: Readonly<Record<string, number>> = { permit: 0, require_approval: 1, forbid: 2 };

function ruleKey(statement: Statement): string {
  return JSON.stringify([statement.principal, statement.action, statement.resource, statement.conditions]);
}

type Bundle = { readonly ir: PolicyIr; readonly compiled: CompiledPolicy };

// A bundle's default lets a statement's effect through: allow for a permit, allow or hold for a hold.
function defaultLets(bundle: Bundle, effect: Statement["effect"]): boolean {
  const decision = bundle.ir.defaults.decision;
  return decision === "allow" || (effect === "require_approval" && decision === "hold");
}

// True only when the bundle lets the tool through at least as far as the
// statement does, wherever the statement applies: by a statement with no
// conditions or the same conditions, or by a default that no rule turns down.
function letsThrough(bundle: Bundle, statement: Statement, tool: string, tools: ToolVocabulary): boolean {
  const hold = statement.effect === "require_approval";
  const verdict = bundle.compiled.evaluate({ sessionId: "merge" as SessionID, callId: "merge", tool, args: {} }).effect;
  if (defaultLets(bundle, statement.effect) && (hold ? verdict !== "forbid" : verdict === "permit")) return true;
  const target = tools.canonical(tool);
  const wanted = JSON.stringify(statement.conditions);
  return bundle.ir.statements.some(
    ({ effect, conditions, action }) =>
      (effect === "permit" || (hold && effect === "require_approval")) &&
      (conditions.length === 0 || JSON.stringify(conditions) === wanted) &&
      action.type === "tool" &&
      (action.eq === "*" || (action.eq !== undefined && tools.canonical(action.eq) === target) || (action.in ?? []).some((name) => tools.canonical(name) === target)),
  );
}

// A permit or hold keeps only the tools every other bundle lets through as
// far, so one bundle cannot open or soften what another denies. `*` stays `*`
// only when every other default lets unknown tools through; otherwise it
// becomes the list of native tools kept. A statement this cannot check (not a
// tool selector) is kept only when every other default lets it through.
function narrowStatement(statement: Statement, others: readonly Bundle[], decision: string, tools: ToolVocabulary): Statement | null {
  if (statement.effect === "forbid") return statement;
  // A hold dropped for a tool falls to the merged default, so only a deny default may replace it.
  if (statement.effect === "require_approval" && decision !== "deny") return statement;
  const { type, eq, in: list } = statement.action;
  const openDefaults = others.every((other) => defaultLets(other, statement.effect));
  if (type !== "tool" || (!list && !eq)) return openDefaults ? statement : null;
  const wildcard = !list && eq === "*";
  const targets = list ?? (wildcard ? [...tools.native] : [eq ?? ""]);
  const kept = targets.filter((tool) => others.every((other) => letsThrough(other, statement, tool, tools)));
  if (kept.length === targets.length && (!wildcard || openDefaults)) return statement;
  const [only] = kept;
  if (only === undefined) return null;
  return { ...statement, action: kept.length === 1 ? { type, eq: only } : { type, in: kept } };
}

// ArmorClaude scripts/lib/policy-merge.mjs at ede564e, plus narrowStatement.
export function mergePolicies(policies: readonly unknown[], options: { readonly name?: string; readonly description?: string }, tools: ToolVocabulary): unknown {
  if (policies.length === 0) throw new Error("mergePolicies requires at least one policy");
  const normalized = policies.map((policy) => normalizePolicyIr(policy, tools.native));

  let decision = "allow";
  for (const policy of normalized) {
    if ((DEFAULT_RANK[policy.defaults.decision] ?? 0) > (DEFAULT_RANK[decision] ?? 0)) decision = policy.defaults.decision;
  }

  const bundles: Bundle[] = normalized.map((ir) => {
    const result = compilePolicy(ir, tools);
    if (!result.ok) throw new Error(`Policy to merge is invalid: ${result.error}`);
    return { ir, compiled: result.policy };
  });
  const byKey = new Map<string, Statement>();
  for (const [index, policy] of normalized.entries()) {
    const others = bundles.filter((_, other) => other !== index);
    for (const original of policy.statements) {
      const statement = narrowStatement(original, others, decision, tools);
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
