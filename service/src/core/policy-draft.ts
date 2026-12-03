import { randomUUID } from "node:crypto";
import { compilePolicy, normalizePolicyIr, type PolicyIr, type Statement } from "./policy.ts";
import type { ToolVocabulary } from "./product.ts";

export type PolicyDraft = {
  readonly draftId: string;
  readonly createdAt: string;
  readonly source: { readonly type: string; readonly input: string };
  readonly policy: unknown;
};

export type DraftValidation = { readonly ok: true; readonly policy: PolicyIr } | { readonly ok: false; readonly errors: string[] };

export type DraftRevision = { readonly ok: true; readonly policy: unknown; readonly removedIds: string[] } | { readonly ok: false; readonly error: string };

export const KNOWN_BASH_PROGRAMS: ReadonlySet<string> = new Set([
  "awk", "cat", "curl", "find", "grep", "head", "jq", "less", "lf", "ls", "lsof", "nc", "netstat", "nmap", "sed",
  "ss", "tail", "tree", "psql", "gcloud", "kubectl", "aws", "az",
]);

// A draft cannot set the fields that only the staging step owns.
const LIFECYCLE_FIELDS: ReadonlySet<string> = new Set(["proposalId", "baseVersion", "proposalHash", "expiresAt", "proposedPolicy", "patch", "stagedAt"]);

export function draftId(): string {
  return `draft_${randomUUID().replace(/-/g, "").slice(0, 8)}`;
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === "object" && value !== null && !Array.isArray(value);

export function extractJson(text: string): unknown | null {
  const raw = text.trim();
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fenced?.[1]?.trim() ?? raw;
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

function lifecycleFields(value: unknown, pathName = "$"): string[] {
  if (Array.isArray(value)) return value.flatMap((entry, index) => lifecycleFields(entry, `${pathName}[${index}]`));
  if (!isRecord(value)) return [];
  const matches: string[] = [];
  for (const [key, child] of Object.entries(value)) {
    const childPath = `${pathName}.${key}`;
    if (LIFECYCLE_FIELDS.has(key)) matches.push(childPath);
    matches.push(...lifecycleFields(child, childPath));
  }
  return matches;
}

export function validateDraftJson(text: string, tools: ToolVocabulary): DraftValidation {
  const parsed = extractJson(text);
  if (parsed === null) return { ok: false, errors: ["input is not valid JSON"] };
  const lifecycle = lifecycleFields(parsed);
  if (lifecycle.length) return { ok: false, errors: [`Draft JSON cannot set lifecycle/staging fields: ${lifecycle.slice(0, 8).join(", ")}`] };
  const compiled = compilePolicy(parsed, tools);
  if (!compiled.ok) return { ok: false, errors: [compiled.error] };
  return { ok: true, policy: normalizePolicyIr(parsed, tools.native) };
}

// A tool name /armor add or revise may target: a Hermes tool or alias, an MCP tool, `*`, or a known shell program.
export function isKnownTool(tool: string, tools: ToolVocabulary): boolean {
  const value = tool.trim();
  return value === "*" || value.startsWith("mcp__") || tools.native.has(tools.canonical(value)) || KNOWN_BASH_PROGRAMS.has(value.toLowerCase());
}

function mentionedPrograms(text: string): string[] {
  const words = text.toLowerCase().match(/[a-z][a-z0-9_-]*/g) ?? [];
  return [...new Set(words.filter((word) => KNOWN_BASH_PROGRAMS.has(word)))];
}

function statement(id: string, effect: Statement["effect"], tool: string, conditions: Statement["conditions"] = []): Statement {
  return { id, effect, principal: { type: "agent", id: "hermes" }, action: { type: "tool", eq: tool }, resource: { type: "workspace", scope: "current" }, conditions };
}

// Deterministic revisions only. Anything else asks the user to paste JSON.
export function reviseDraft(policy: unknown, instruction: string, tools: ToolVocabulary): DraftRevision {
  const current = normalizePolicyIr(policy, tools.native);
  const raw = instruction.trim();
  const removedIds: string[] = [];
  let statements = current.statements;
  let decision = current.defaults.decision;

  const removeMatch = raw.match(/\b(?:remove|delete|drop)\b\s+(?:the\s+)?([a-z0-9_-]+)/i);
  const denyPrograms = /\b(?:deny|block|forbid|disallow|do\s+not\s+allow)\b/i.test(raw) && /\b(?:bash|shell|terminal|command|program)\b/i.test(raw) ? mentionedPrograms(raw) : [];
  const allowMatch = raw.match(/\ballow\s+([a-z0-9_-]+)\b/i);

  if (removeMatch) {
    const requested = (removeMatch[1] ?? "").toLowerCase();
    const before = statements.length;
    const exact = statements.some((entry) => entry.id.toLowerCase() === requested);
    statements = statements.filter((entry) => {
      const id = entry.id.toLowerCase();
      const matches = exact ? id === requested : id.includes(requested) || requested.includes(id);
      if (matches) removedIds.push(entry.id);
      return !matches;
    });
    if (before === statements.length) return { ok: false, error: `No draft statement matched "${removeMatch[1]}".` };
  } else if (denyPrograms.length) {
    const id = `deny-${denyPrograms.join("-")}`;
    statements = [...statements, statement(id, "forbid", "terminal", [{ field: "bash.program", op: "in", value: denyPrograms }])];
  } else if (/\bdefault\s+allow\b|\ballow\s+by\s+default\b/i.test(raw)) {
    decision = "allow";
  } else if (/\bdefault\s+deny\b|\bdeny\s+by\s+default\b/i.test(raw)) {
    decision = "deny";
  } else if (/\bdefault\s+hold\b|\bhold\s+by\s+default\b|\bdefault\s+ask\b|\brequire\s+approval\s+by\s+default\b/i.test(raw)) {
    decision = "hold";
  } else if (allowMatch) {
    const tool = allowMatch[1] ?? "";
    if (!isKnownTool(tool, tools)) return { ok: false, error: `Unknown tool: ${tool}. No revision was made.` };
    statements = [...statements, statement(`allow-${tool}`, "permit", tool)];
  } else {
    return {
      ok: false,
      error: [
        "Could not revise that draft deterministically.",
        "Supported revise examples:",
        `  /armor revise <draft-id> "block gcloud and psql in terminal"`,
        `  /armor revise <draft-id> "remove <statement-id>"`,
        `  /armor revise <draft-id> "allow web_search"`,
        `  /armor revise <draft-id> "default hold"`,
      ].join("\n"),
    };
  }

  const revised = normalizePolicyIr(
    {
      ...current,
      metadata: { ...current.metadata, description: `${current.metadata.description || ""}\nRevision: ${raw}`.trim() },
      defaults: { ...current.defaults, decision },
      statements,
    },
    tools.native,
  );
  const compiled = compilePolicy(revised, tools);
  if (!compiled.ok) return { ok: false, error: `Revised draft failed validation: ${compiled.error}` };
  return { ok: true, policy: revised, removedIds };
}
