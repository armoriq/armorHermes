import { normalizePolicyIr, type PolicyIr, type Statement } from "../core/policy.ts";
import type { ToolVocabulary } from "../core/product.ts";
import { loadPolicyStateFile, PolicyFileError } from "../daemon/policy-state-file.ts";

export type PolicyCommandDeps = {
  readonly stateFile: string;
  readonly tools: ToolVocabulary;
  readonly now?: () => Date;
};

const WRITE_COMMANDS: ReadonlySet<string> = new Set(["list", "view", "export"]);
const SHELL_TOOL = "terminal";

// Read-only policy commands. Later parts add the commands that stage a change.
export function handlePolicyCommand(text: string, deps: PolicyCommandDeps): string | null {
  const rest = text.trim().replace(/^policy\s+/i, "");
  const word = rest.split(/\s+/, 1)[0]?.toLowerCase() ?? "";
  if (!WRITE_COMMANDS.has(word)) return null;
  try {
    const state = loadPolicyStateFile(deps.stateFile, deps.now?.() ?? new Date());
    if (word === "view") return JSON.stringify(state.policy, null, 2);
    if (word === "export") return JSON.stringify(state, null, 2);
    return listText(state.version, state.policy, deps.tools);
  } catch (error) {
    if (error instanceof PolicyFileError) return error.message;
    throw error;
  }
}

function listText(version: number, policy: unknown, tools: ToolVocabulary): string {
  const review = summarizePolicyReview(policy, tools);
  if (review === "(no statements)") {
    return [
      `Policy v${version}: no rules configured.`,
      `  ${defaultDecisionText(policy, tools)}`,
      "Use /armor add, /armor default or /armor template to get started.",
    ].join("\n");
  }
  return [
    `Policy v${version}:`,
    `  ${defaultDecisionText(policy, tools)}`,
    review
      .split("\n")
      .map((line, index) => `  ${index + 1}. ${line}`)
      .join("\n"),
  ].join("\n");
}

export function defaultDecisionText(policy: unknown, tools: ToolVocabulary): string {
  const decision = normalizePolicyIr(policy, tools.native).defaults.decision;
  if (decision === "allow") return "DEFAULT ALLOW unmatched tools";
  if (decision === "hold") return "DEFAULT ASK unmatched tools";
  return "DEFAULT BLOCK unmatched tools";
}

function conditionText(condition: { field: string; op: string; value: unknown }): string {
  const value = Array.isArray(condition.value) ? `[${condition.value.join(", ")}]` : JSON.stringify(condition.value);
  return `${condition.field} ${condition.op} ${value}`;
}

function uniqueLines(lines: readonly string[]): string[] {
  return [...new Set(lines.filter((line) => line.trim()))];
}

function programSetKey(programs: readonly string[]): string {
  return uniqueLines(programs).slice().sort().join("\u0000");
}

function conditionValues(statement: Statement, field: string, op = ""): string[] {
  return statement.conditions
    .filter((condition) => condition.field === field && (!op || condition.op === op))
    .flatMap((condition) => (Array.isArray(condition.value) ? condition.value : [condition.value]))
    .filter((value): value is string => typeof value === "string" && value.length > 0);
}

function actionValues(statement: Statement): string[] {
  if (typeof statement.action.eq === "string") return [statement.action.eq];
  if (Array.isArray(statement.action.in)) return statement.action.in.filter((entry): entry is string => typeof entry === "string");
  return [];
}

function isBashToolStatement(statement: Statement, tools: ToolVocabulary): boolean {
  return statement.action.type === "tool" && actionValues(statement).some((value) => tools.canonical(value) === SHELL_TOOL);
}

function matchingBashForbidByProgramSet(statements: readonly Statement[], tools: ToolVocabulary): Map<string, Statement> {
  const byKey = new Map<string, Statement>();
  for (const statement of statements) {
    if (statement.effect !== "forbid" || !isBashToolStatement(statement, tools)) continue;
    const blocked = conditionValues(statement, "bash.program", "in");
    if (blocked.length) byKey.set(programSetKey(blocked), statement);
  }
  return byKey;
}

function matchingBashPermitByProgramSet(statements: readonly Statement[], tools: ToolVocabulary): Map<string, Statement> {
  const byKey = new Map<string, Statement>();
  for (const statement of statements) {
    if (statement.effect !== "permit" || !isBashToolStatement(statement, tools)) continue;
    const exceptPrograms = conditionValues(statement, "bash.program", "not_in");
    if (exceptPrograms.length) byKey.set(programSetKey(exceptPrograms), statement);
  }
  return byKey;
}

function statementReviewLine(statement: Statement, paired: Statement | null, tools: ToolVocabulary): string {
  const action = statement.action.eq ?? (Array.isArray(statement.action.in) ? statement.action.in.join(", ") : "*");
  const effect = statement.effect === "forbid" ? "BLOCK" : statement.effect === "require_approval" ? "ASK" : "ALLOW";
  const exceptPrograms = statement.effect === "permit" && isBashToolStatement(statement, tools) ? conditionValues(statement, "bash.program", "not_in") : [];
  if (exceptPrograms.length && paired) {
    return `${effect.padEnd(5)} ${statement.id}: Bash when bash.program not_in [${exceptPrograms.join(", ")}] (paired BLOCK guardrail: ${paired.id})`;
  }
  const blockedPrograms = statement.effect === "forbid" && isBashToolStatement(statement, tools) ? conditionValues(statement, "bash.program", "in") : [];
  if (blockedPrograms.length && paired) {
    return `${effect.padEnd(5)} ${statement.id}: Bash when bash.program in [${blockedPrograms.join(", ")}] (guardrail for ${paired.id})`;
  }
  const conditions = statement.conditions.length ? ` when ${statement.conditions.map(conditionText).join(" and ")}` : "";
  return `${effect.padEnd(5)} ${statement.id}: ${action}${conditions}`;
}

export function summarizePolicyReview(policy: unknown, tools: ToolVocabulary): string {
  const normalized: PolicyIr = normalizePolicyIr(policy, tools.native);
  const guardrails = matchingBashForbidByProgramSet(normalized.statements, tools);
  const permits = matchingBashPermitByProgramSet(normalized.statements, tools);
  const lines = normalized.statements.map((statement) => {
    const exceptPrograms = statement.effect === "permit" && isBashToolStatement(statement, tools) ? conditionValues(statement, "bash.program", "not_in") : [];
    const blockedPrograms = statement.effect === "forbid" && isBashToolStatement(statement, tools) ? conditionValues(statement, "bash.program", "in") : [];
    const paired = exceptPrograms.length
      ? guardrails.get(programSetKey(exceptPrograms))
      : blockedPrograms.length
        ? permits.get(programSetKey(blockedPrograms))
        : undefined;
    return statementReviewLine(statement, paired ?? null, tools);
  });
  return lines.length ? lines.join("\n") : "(no statements)";
}
