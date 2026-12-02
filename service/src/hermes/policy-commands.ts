import { normalizePolicyIr, type PolicyIr, type Statement } from "../core/policy.ts";
import {
  buildProposal,
  emptyPolicy,
  normalizeDefaultDecision,
  proposalProblem,
  withDefaultDecision,
  type PolicyProposal,
} from "../core/policy-proposal.ts";
import type { ToolVocabulary } from "../core/product.ts";
import { changePolicy, type PolicyState } from "../core/policy-state.ts";
import { clearProposal, loadProposal, proposalFile, writeProposal } from "../daemon/policy-proposal-file.ts";
import { loadPolicyStateFile, PolicyFileError, writePolicyStateFile } from "../daemon/policy-state-file.ts";

export type PolicyCommandDeps = {
  readonly stateFile: string;
  readonly tools: ToolVocabulary;
  readonly now?: () => Date;
};

const YES: ReadonlySet<string> = new Set(["yes", "y", "approve", "ok"]);
const NO: ReadonlySet<string> = new Set(["no", "n", "reject", "deny"]);
const READ: ReadonlySet<string> = new Set(["list", "view", "export"]);
const SHELL_TOOL = "terminal";
const WRITE_TOOLS: ReadonlySet<string> = new Set(["write_file", "patch"]);
const ADMIN_PROGRAMS: ReadonlySet<string> = new Set(["psql", "gcloud", "kubectl", "aws", "az"]);
const NETWORK_PROGRAMS: ReadonlySet<string> = new Set(["curl", "nc", "nmap"]);

const DEFAULT_ERROR = [
  "Unknown default decision. No policy was staged.",
  "Use: /armor default allow",
  "Use: /armor default deny",
  "Use: /armor default hold",
].join("\n");

const nowOf = (deps: PolicyCommandDeps): Date => deps.now?.() ?? new Date();

// /armor policy commands. Returns null for a command a later part owns.
export function handlePolicyCommand(text: string, deps: PolicyCommandDeps): string | null {
  const rest = text.trim().replace(/^policy\s+/i, "");
  if (!rest) return null;
  const lower = rest.toLowerCase();
  try {
    if (READ.has(lower)) return readCommand(lower, deps);
    if (YES.has(lower)) return confirm(deps, "");
    if (NO.has(lower)) return cancel(deps, "");

    const defaultMatch = rest.match(/^default\s+(\S+)$/i);
    if (defaultMatch || lower.startsWith("default ")) {
      const decision = normalizeDefaultDecision(defaultMatch?.[1] ?? rest.slice(8).trim());
      if (!decision) return DEFAULT_ERROR;
      const state = loadState(deps);
      const behavior = { allow: "unmatched tools will be allowed", deny: "unmatched tools will be blocked", hold: "unmatched tools will ask for approval" }[decision];
      return stageProposal(deps, state, withDefaultDecision(state.policy, decision, deps.tools), `default ${decision}`, `Proposed: set default policy decision to ${decision} (${behavior}).`);
    }

    if (lower === "reset") {
      const state = loadState(deps);
      const name = typeof state.policy === "object" && state.policy !== null && "metadata" in state.policy ? String((state.policy as { metadata?: { name?: string } }).metadata?.name || "current") : "current";
      const proposal = stage(deps, state, emptyPolicy(name, deps.tools), "reset policy statements");
      return [
        "Proposed: reset active policy to an empty default-deny policy.",
        `Proposal: ${proposal.proposalId}`,
        formatPolicyReviewDiff(state.policy, proposal.proposedPolicy, deps.tools),
        "",
        "Next:",
        `  /armor yes                         apply ${proposal.proposalId}`,
        `  /armor no                          discard ${proposal.proposalId}`,
        `  /armor confirm ${proposal.proposalId}`,
        `  /armor cancel ${proposal.proposalId}`,
      ].join("\n");
    }

    const confirmMatch = rest.match(/^confirm(?:\s+(\S+))?$/i);
    if (confirmMatch) return confirm(deps, confirmMatch[1] ?? "");
    const cancelMatch = rest.match(/^cancel(?:\s+(\S+))?$/i);
    if (cancelMatch) return cancel(deps, cancelMatch[1] ?? "");
    return null;
  } catch (error) {
    if (error instanceof PolicyFileError) return error.message;
    throw error;
  }
}

function loadState(deps: PolicyCommandDeps): PolicyState {
  return loadPolicyStateFile(deps.stateFile, nowOf(deps));
}

function readCommand(word: string, deps: PolicyCommandDeps): string {
  const state = loadState(deps);
  if (word === "view") return JSON.stringify(state.policy, null, 2);
  if (word === "export") return JSON.stringify(state, null, 2);
  return listText(state.version, state.policy, deps.tools);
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
  return [`Policy v${version}:`, `  ${defaultDecisionText(policy, tools)}`, review.split("\n").map((line, index) => `  ${index + 1}. ${line}`).join("\n")].join("\n");
}

function stage(deps: PolicyCommandDeps, state: PolicyState, proposed: unknown, reason: string): PolicyProposal {
  const proposal = buildProposal(state, proposed, { reason, source: "deterministic", now: nowOf(deps) }, deps.tools);
  writeProposal(proposalFile(deps.stateFile), proposal);
  return proposal;
}

function stageProposal(deps: PolicyCommandDeps, state: PolicyState, proposed: unknown, reason: string, title: string): string {
  return formatProposal(stage(deps, state, proposed, reason), state.policy, deps.tools, title);
}

function confirm(deps: PolicyCommandDeps, idArg: string): string {
  const file = proposalFile(deps.stateFile);
  const pending = loadProposal(file);
  if (!pending) return "Nothing staged. Use /armor reset, default or template first.";
  if (idArg && idArg !== pending.proposalId) return `Proposal not found: ${idArg}. Current staged proposal is ${pending.proposalId}.`;
  const state = loadState(deps);
  const now = nowOf(deps);
  const problem = proposalProblem(pending, state, deps.tools, now);
  if (problem) {
    if (problem.code === "expired") clearProposal(file);
    return problem.error;
  }
  const policy = normalizePolicyIr(pending.proposedPolicy, deps.tools.native);
  const next = changePolicy(state, policy, { updatedBy: "user", reason: pending.reason, proposalId: pending.proposalId, now });
  writePolicyStateFile(deps.stateFile, next);
  clearProposal(file);
  return `Policy updated to v${next.version}. ${pending.reason} This applies on this device until /armor sync.`;
}

function cancel(deps: PolicyCommandDeps, idArg: string): string {
  const file = proposalFile(deps.stateFile);
  const pending = loadProposal(file);
  if (!pending) return "Nothing staged to cancel.";
  if (idArg && idArg !== pending.proposalId) return `Proposal not found: ${idArg}. Current staged proposal is ${pending.proposalId}.`;
  clearProposal(file);
  return `Staged policy change ${pending.proposalId} discarded.`;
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

function formatOptionalList(items: readonly string[], empty = "(none)"): string {
  const values = uniqueLines(items);
  return values.length ? values.map((entry) => `- ${entry}`).join("\n") : empty;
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
    const paired = exceptPrograms.length ? guardrails.get(programSetKey(exceptPrograms)) : blockedPrograms.length ? permits.get(programSetKey(blockedPrograms)) : undefined;
    return statementReviewLine(statement, paired ?? null, tools);
  });
  return lines.length ? lines.join("\n") : "(no statements)";
}

function policyReviewLines(policy: unknown, tools: ToolVocabulary): string[] {
  const summary = summarizePolicyReview(policy, tools);
  return summary === "(no statements)" ? [] : summary.split("\n");
}

export function formatPolicyReviewDiff(currentPolicy: unknown, proposedPolicy: unknown, tools: ToolVocabulary): string {
  const current = policyReviewLines(currentPolicy, tools);
  const proposed = policyReviewLines(proposedPolicy, tools);
  const currentSet = new Set(current);
  const proposedSet = new Set(proposed);
  const lines = [
    ...(defaultDecisionText(currentPolicy, tools) === defaultDecisionText(proposedPolicy, tools) ? [] : [`- ${defaultDecisionText(currentPolicy, tools)}`, `+ ${defaultDecisionText(proposedPolicy, tools)}`]),
    ...current.filter((line) => !proposedSet.has(line)).map((line) => `- ${line}`),
    ...proposed.filter((line) => !currentSet.has(line)).map((line) => `+ ${line}`),
  ];
  return lines.length ? lines.join("\n") : "(no changes)";
}

export function riskWarningsForPolicy(policy: unknown, tools: ToolVocabulary): string[] {
  const normalized = normalizePolicyIr(policy, tools.native);
  const warnings: string[] = [];
  const guardrails = matchingBashForbidByProgramSet(normalized.statements, tools);
  const guardrailIds = new Set(
    normalized.statements
      .filter((statement) => statement.effect === "permit" && isBashToolStatement(statement, tools))
      .map((statement) => guardrails.get(programSetKey(conditionValues(statement, "bash.program", "not_in")))?.id)
      .filter((id): id is string => Boolean(id)),
  );
  if (normalized.defaults.decision === "allow") warnings.push("RISK Default allow permits unmatched tools.");
  else if (normalized.defaults.decision === "hold") warnings.push("ASK Default hold asks for approval when no statement matches.");

  for (const statement of normalized.statements) {
    const toolsNamed = actionValues(statement).map((value) => tools.canonical(value));
    const isPermit = statement.effect === "permit";
    const isForbid = statement.effect === "forbid";
    const permitsBash = isPermit && toolsNamed.includes(SHELL_TOOL);
    const permitsWrite = isPermit && toolsNamed.some((tool) => WRITE_TOOLS.has(tool));
    if (permitsWrite) warnings.push("RISK write_file and patch can change workspace files.");
    if (permitsBash && !statement.conditions.length) warnings.push("RISK Terminal is broadly allowed with no program restrictions.");
    if (permitsBash && conditionValues(statement, "bash.program", "not_in").length) {
      const exceptPrograms = conditionValues(statement, "bash.program", "not_in");
      const guardrail = guardrails.get(programSetKey(exceptPrograms));
      warnings.push(
        guardrail
          ? `RISK Terminal is broadly allowed except: ${exceptPrograms.join(", ")}. Exceptions are explicitly blocked by guardrail ${guardrail.id}.`
          : `RISK Terminal is broadly allowed except: ${exceptPrograms.join(", ")}.`,
      );
    }
    const allowedPrograms = conditionValues(statement, "bash.program", "in");
    if (isPermit && allowedPrograms.some((program) => NETWORK_PROGRAMS.has(program))) {
      warnings.push(`RISK Network-capable terminal programs allowed: ${allowedPrograms.filter((program) => NETWORK_PROGRAMS.has(program)).join(", ")}.`);
    }
    if (isPermit && allowedPrograms.some((program) => ADMIN_PROGRAMS.has(program))) {
      warnings.push(`RISK Cloud/db/admin terminal programs allowed: ${allowedPrograms.filter((program) => ADMIN_PROGRAMS.has(program)).join(", ")}.`);
    }
    if (isForbid && !guardrailIds.has(statement.id) && allowedPrograms.some((program) => ADMIN_PROGRAMS.has(program))) {
      warnings.push(`BLOCK Cloud/db/admin terminal programs explicitly denied: ${allowedPrograms.filter((program) => ADMIN_PROGRAMS.has(program)).join(", ")}.`);
    }
  }
  return uniqueLines(warnings);
}

function formatProposal(pending: PolicyProposal, currentPolicy: unknown, tools: ToolVocabulary, title = "Proposed policy change:"): string {
  return [
    title,
    `Source: ${pending.source.type}`,
    `Proposal: ${pending.proposalId}`,
    `Base policy: v${pending.baseVersion}`,
    "",
    "Review:",
    defaultDecisionText(pending.proposedPolicy, tools),
    summarizePolicyReview(pending.proposedPolicy, tools),
    "",
    "Risk warnings:",
    formatOptionalList(riskWarningsForPolicy(pending.proposedPolicy, tools)),
    "",
    "Patch:",
    JSON.stringify(pending.patch, null, 2),
    "",
    "Diff:",
    formatPolicyReviewDiff(currentPolicy, pending.proposedPolicy, tools),
    "",
    "JSON proposal:",
    JSON.stringify(
      {
        proposalId: pending.proposalId,
        baseVersion: pending.baseVersion,
        basePolicyHash: pending.basePolicyHash,
        proposalHash: pending.proposalHash,
        expiresAt: pending.expiresAt,
        policy: pending.proposedPolicy,
      },
      null,
      2,
    ),
    "",
    "Next:",
    `  /armor yes                         apply ${pending.proposalId}`,
    `  /armor no                          discard ${pending.proposalId}`,
    `  /armor confirm ${pending.proposalId}`,
    `  /armor cancel ${pending.proposalId}`,
  ].join("\n");
}
