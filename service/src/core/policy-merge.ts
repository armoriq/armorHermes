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

const covers = (action: Statement["action"], tool: string, tools: ToolVocabulary): boolean => {
  const target = tools.canonical(tool);
  return action.type === "tool" && (action.eq === "*" || (action.eq !== undefined && tools.canonical(action.eq) === target) || (action.in ?? []).some((name) => tools.canonical(name) === target));
};

// True only when the bundle permits the tool wherever the permit applies: by a
// permit with no conditions or the same conditions, or by an allow default
// that no rule turns down.
function permitsWherever(bundle: Bundle, permit: Statement, tool: string, tools: ToolVocabulary): boolean {
  if (bundle.ir.defaults.decision === "allow" && bundle.compiled.evaluate({ sessionId: "merge" as SessionID, callId: "merge", tool, args: {} }).effect === "permit") return true;
  const wanted = JSON.stringify(permit.conditions);
  return bundle.ir.statements.some(({ effect, conditions, action }) => effect === "permit" && (conditions.length === 0 || JSON.stringify(conditions) === wanted) && covers(action, tool, tools));
}

// True when the bundle blocks the tool for any arguments: a deny default and no permit or hold for it.
const deniesAlways = (bundle: Bundle, tool: string, tools: ToolVocabulary): boolean =>
  bundle.ir.defaults.decision === "deny" && !bundle.ir.statements.some(({ effect, action }) => effect !== "forbid" && covers(action, tool, tools));

const withTools = (statement: Statement, names: readonly string[]): Statement => {
  const [only] = names;
  return { ...statement, action: names.length === 1 && only !== undefined ? { type: statement.action.type, eq: only } : { type: statement.action.type, in: [...names] } };
};

// A hold is never dropped, since that could let another bundle's permit win;
// for the tools another bundle always blocks it becomes a forbid.
function hardenHold(statement: Statement, others: readonly Bundle[], tools: ToolVocabulary): Statement[] {
  const { type, eq, in: list } = statement.action;
  if (type !== "tool" || (!list && !eq)) return [statement];
  // `*` reaches unknown tools too; when another bundle always blocks those, the hold keeps to native tools.
  const wildcard = !list && eq === "*" && !others.some((other) => deniesAlways(other, "*", tools));
  const targets = list ?? (eq === "*" ? [...tools.native] : [eq ?? ""]);
  const blocked = targets.filter((tool) => others.some((other) => deniesAlways(other, tool, tools)));
  if (!wildcard && eq === "*" && blocked.length === 0) return [withTools(statement, targets)];
  if (blocked.length === 0) return [statement];
  const forbid = { ...withTools(statement, blocked), id: `${statement.id}-blocked`, effect: "forbid" as const };
  if (wildcard) return [statement, forbid];
  const held = targets.filter((tool) => !blocked.includes(tool));
  return held.length ? [withTools(statement, held), forbid] : [forbid];
}

// A permit keeps only the tools every other bundle permits wherever it does,
// so one bundle cannot open what another denies or holds. `*` stays `*` only
// when every other bundle allows by default; otherwise it becomes the list of
// native tools kept. A permit this cannot check (not a tool selector) is kept
// only when every other bundle allows by default.
function narrowPermit(statement: Statement, others: readonly Bundle[], tools: ToolVocabulary): Statement[] {
  const { type, eq, in: list } = statement.action;
  const openDefaults = others.every((other) => other.ir.defaults.decision === "allow");
  if (type !== "tool" || (!list && !eq)) return openDefaults ? [statement] : [];
  const wildcard = !list && eq === "*";
  const targets = list ?? (wildcard ? [...tools.native] : [eq ?? ""]);
  const kept = targets.filter((tool) => others.every((other) => permitsWherever(other, statement, tool, tools)));
  if (kept.length === targets.length && (!wildcard || openDefaults)) return [statement];
  return kept.length ? [withTools(statement, kept)] : [];
}

function narrowStatement(statement: Statement, others: readonly Bundle[], tools: ToolVocabulary): Statement[] {
  if (statement.effect === "permit") return narrowPermit(statement, others, tools);
  if (statement.effect === "require_approval") return hardenHold(statement, others, tools);
  return [statement];
}

// The policy merge shared with the other ArmorIQ plugins, plus narrowStatement.
// Only the built-in templates are merged; a test checks every set of them.
// ponytail: hand-written bundles with conditional permits can still merge a deny into a hold (never a permit); a per-call evaluator would close it.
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
    for (const statement of policy.statements.flatMap((original) => narrowStatement(original, others, tools))) {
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
