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
import { draftId, isKnownTool, KNOWN_BASH_PROGRAMS, reviseDraft, validateDraftJson, type PolicyDraft } from "../core/policy-draft.ts";
import { mergePolicies } from "../core/policy-merge.ts";
import { profileCommand } from "./profile-commands.ts";
import { settingsCommand } from "./settings-commands.ts";
import { getTemplate, getTemplateNames } from "../core/policy-templates.ts";
import { clearProposal, loadProposal, proposalFile, writeProposal } from "../daemon/policy-proposal-file.ts";
import { draftFile, loadDraft, saveDraft } from "../daemon/policy-draft-file.ts";
import { loadPolicyStateFile, PolicyFileError, writePolicyStateFile } from "../daemon/policy-state-file.ts";

export type PolicyCommandDeps = {
  readonly stateFile: string;
  readonly tools: ToolVocabulary;
  readonly now?: () => Date;
  readonly orgPolicyActive?: () => boolean;
  readonly binding?: () => string | null;
  readonly org?: () => { readonly locked: boolean; readonly telemetry: boolean };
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

const PARSE_ERROR = [
  "Could not parse that policy request, so no policy was staged.",
  "Try: /armor add allow read_file and search_files, deny terminal, hold write_file",
].join("\n");

type CommandRule = { readonly action: "allow" | "deny" | "require_approval"; readonly tool: string };

const nowOf = (deps: PolicyCommandDeps): Date => deps.now?.() ?? new Date();

type CommandHandler = (rest: string, lower: string, deps: PolicyCommandDeps) => string | null;

// /armor policy commands. Returns null for text that is not one of them.
export function handlePolicyCommand(text: string, deps: PolicyCommandDeps): string | null {
  const rest = text.trim().replace(/^policy\s+/i, "");
  if (!rest) return null;
  const lower = rest.toLowerCase();
  try {
    for (const handler of HANDLERS) {
      const reply = handler(rest, lower, deps);
      if (reply !== null) return reply;
    }
    return null;
  } catch (error) {
    if (error instanceof PolicyFileError) return error.message;
    throw error;
  }
}

const answerCommand: CommandHandler = (rest, lower, deps) => {
  if (READ.has(lower)) return readCommand(lower, deps);
  if (YES.has(lower)) return confirm(deps, "");
  if (NO.has(lower)) return cancel(deps, "");
  const confirmMatch = rest.match(/^confirm(?:\s+(\S+))?$/i);
  if (confirmMatch) return confirm(deps, confirmMatch[1] ?? "");
  const cancelMatch = rest.match(/^cancel(?:\s+(\S+))?$/i);
  if (cancelMatch) return cancel(deps, cancelMatch[1] ?? "");
  return null;
};

const defaultCommand: CommandHandler = (rest, lower, deps) => {
  if (!/^default(?:\s|$)/.test(lower)) return null;
  const decision = normalizeDefaultDecision(rest.slice(7).trim());
  if (!decision) return DEFAULT_ERROR;
  const state = loadState(deps);
  const behavior = { allow: "unmatched tools will be allowed", deny: "unmatched tools will be blocked", hold: "unmatched tools will ask for approval" }[decision];
  return stageProposal(deps, state, withDefaultDecision(state.policy, decision, deps.tools), `default ${decision}`, `Proposed: set default policy decision to ${decision} (${behavior}).`);
};

const resetCommand: CommandHandler = (_rest, lower, deps) => {
  if (lower !== "reset") return null;
  const state = loadState(deps);
  const proposal = stage(deps, state, emptyPolicy(normalizePolicyIr(state.policy, deps.tools.native).metadata.name || "current", deps.tools), "reset policy statements");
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
};

const ruleCommand: CommandHandler = (rest, lower, deps) => {
  if (/^add(?:\s|$)/.test(lower)) {
    const parsed = parseAdd(rest, deps.tools);
    if ("unknown" in parsed) return `Unknown tool: ${parsed.unknown}. No policy was staged.`;
    if ("error" in parsed) return PARSE_ERROR;
    const state = loadState(deps);
    let proposed = state.policy;
    for (const rule of parsed.rules) proposed = appendRuleToPolicy(proposed, { ...rule, id: nextPolicyId(proposed, deps.tools) }, deps.tools);
    return stageProposal(deps, state, proposed, rest, parsed.rules.length > 1 ? "Proposed policy changes:" : "Proposed policy change:");
  }
  const removeMatch = rest.match(/^remove\s+(\S+)$/i);
  if (!removeMatch) return null;
  const state = loadState(deps);
  const id = removeMatch[1] ?? "";
  const exists = normalizePolicyIr(state.policy, deps.tools.native).statements.some((statement) => statement.id === id);
  if (!exists) return `Rule not found: ${id}`;
  return stageProposal(deps, state, removeStatementFromPolicy(state.policy, id, deps.tools), `remove ${id}`);
};

const draftCommand: CommandHandler = (rest, lower, deps) => {
  if (lower === "draft") return "Use /armor draft validate <json> or /armor draft edit <draft-id> <json>.";
  const draftValidate = rest.match(/^draft\s+validate\s+([\s\S]+)$/i);
  if (draftValidate) return saveNewDraft(deps, draftValidate[1] ?? "", "pasted-json");
  const draftEdit = rest.match(/^draft\s+edit\s+(draft_[A-Za-z0-9_-]+)\s+([\s\S]+)$/i);
  if (draftEdit) {
    const id = draftEdit[1] ?? "";
    if (!loadDraft(draftFile(deps.stateFile), id)) return `Draft not found: ${id}`;
    return saveNewDraft(deps, draftEdit[2] ?? "", "manual_json_draft_edit", id);
  }
  const reviseMatch = rest.match(/^(?:draft\s+)?revise\s+(draft_[A-Za-z0-9_-]+)\s+([\s\S]+)$/i);
  if (reviseMatch) return reviseSavedDraft(deps, reviseMatch[1] ?? "", reviseMatch[2] ?? "");
  const stageMatch = rest.match(/^stage\s+([\s\S]+)$/i);
  if (stageMatch) return stageValue(deps, (stageMatch[1] ?? "").trim());
  return null;
};

const profileOrSettingsCommand: CommandHandler = (rest, _lower, deps) =>
  settingsCommand(rest, { stateFile: deps.stateFile, ...(deps.binding ? { binding: deps.binding } : {}), ...(deps.org ? { org: deps.org } : {}) }) ??
  profileCommand(rest, {
    stateFile: deps.stateFile,
    tools: deps.tools,
    now: () => nowOf(deps),
    state: () => loadState(deps),
    stage: (state, proposed, reason, title) => stageProposal(deps, state, proposed, reason, title),
  });

const templateCommand: CommandHandler = (rest, _lower, deps) => {
  const templateMatch = rest.match(/^template(?:\s+([\s\S]+))?$/i);
  if (!templateMatch) return null;
  const names = [...new Set((templateMatch[1] ?? "").split(/[\s,]+/).filter(Boolean))];
  if (!names.length) return `No template specified. Available: ${getTemplateNames().join(", ")}`;
  const unknown = names.filter((name) => !getTemplate(name));
  if (unknown.length) return `Unknown template${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")}\nAvailable: ${getTemplateNames().join(", ")}`;
  const resolved = names.map((name) => getTemplate(name)!);
  const state = loadState(deps);
  const [only] = resolved;
  if (resolved.length === 1 && only) return stageProposal(deps, state, only.policy, `template ${only.name}`, `Proposed: apply template "${only.name}" — ${only.description}`);
  const picked = resolved.map((template) => template.name).join(", ");
  const merged = mergePolicies(resolved.map((template) => template.policy), { name: "custom-merged", description: `Most-restrictive merge of: ${picked}` }, deps.tools);
  return stageProposal(deps, state, merged, `template merge ${resolved.map((template) => template.name).join("+")}`, `Proposed: merge ${resolved.length} bundles (most-restrictive) — ${picked}`);
};

const HANDLERS: readonly CommandHandler[] = [answerCommand, defaultCommand, resetCommand, ruleCommand, draftCommand, profileOrSettingsCommand, templateCommand];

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

function stageProposal(deps: PolicyCommandDeps, state: PolicyState, proposed: unknown, reason: string, title = "Proposed policy change:"): string {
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
  const enforced = deps.orgPolicyActive?.() ? " Your workspace policy is enforced instead while your org has a confirmed policy." : "";
  return `Policy updated to v${next.version}. ${pending.reason}${enforced}`;
}

function cancel(deps: PolicyCommandDeps, idArg: string): string {
  const file = proposalFile(deps.stateFile);
  const pending = loadProposal(file);
  if (!pending) return "Nothing staged to cancel.";
  if (idArg && idArg !== pending.proposalId) return `Proposal not found: ${idArg}. Current staged proposal is ${pending.proposalId}.`;
  clearProposal(file);
  return `Staged policy change ${pending.proposalId} discarded.`;
}

function normalizeCommandAction(raw: string): CommandRule["action"] {
  const value = raw.toLowerCase();
  if (value === "allow" || value === "permit") return "allow";
  if (value === "deny" || value === "block") return "deny";
  return "require_approval";
}

// `allow a, b and c, deny d`: a clause with no action word keeps the one before it.
function parseAdd(rest: string, tools: ToolVocabulary): { rules: CommandRule[] } | { error: string } | { unknown: string } {
  const body = rest.replace(/^add\s+/i, "").trim();
  if (!body) return { error: "no rules" };
  const rules: CommandRule[] = [];
  let action: CommandRule["action"] | null = null;
  for (const clause of body.split(",")) {
    const match = clause.trim().match(/^(allow|permit|deny|block|hold|ask|require_approval)\s+(.+)$/i);
    if (match) action = normalizeCommandAction(match[1] ?? "");
    if (action === null) return { error: clause.trim() };
    const named = (match ? (match[2] ?? "") : clause).split(/\s+and\s+/i).map((tool) => tool.trim()).filter(Boolean);
    if (!named.length) return { error: clause.trim() };
    for (const tool of named) {
      if (!/^[A-Za-z0-9_*.:-]+$/.test(tool)) return { error: tool };
      if (!isKnownTool(tool, tools)) return { unknown: tool };
      rules.push({ action, tool });
    }
  }
  return { rules };
}

function effectForCommandAction(action: CommandRule["action"]): Statement["effect"] {
  if (action === "deny") return "forbid";
  if (action === "require_approval") return "require_approval";
  return "permit";
}

// `curl` names a program, not a tool, when it is not one of the tools Hermes has.
function isBashProgramTool(tool: string, tools: ToolVocabulary): boolean {
  const value = tool.trim().toLowerCase();
  if (!KNOWN_BASH_PROGRAMS.has(value) || value.startsWith("mcp__")) return false;
  return !tools.native.has(tools.canonical(value));
}

function statementForCommandRule(rule: CommandRule & { readonly id: string }, tools: ToolVocabulary): Statement {
  const effect = effectForCommandAction(rule.action);
  if (isBashProgramTool(rule.tool, tools)) {
    return {
      id: rule.id,
      effect,
      principal: { type: "agent", id: "hermes" },
      action: { type: "tool", eq: SHELL_TOOL },
      resource: { type: "workspace", scope: "current" },
      conditions: [
        { field: "bash.program", op: "in", value: [rule.tool.toLowerCase()] },
        ...(effect === "permit" ? [{ field: "bash.hasWriteRedirection", op: "eq", value: false }] : []),
      ],
    };
  }
  return {
    id: rule.id,
    effect,
    principal: { type: "agent", id: "hermes" },
    action: { type: "tool", eq: rule.tool },
    resource: { type: "workspace", scope: "current" },
    conditions: [],
  };
}

function nextPolicyId(policy: unknown, tools: ToolVocabulary): string {
  const ids = normalizePolicyIr(policy, tools.native)
    .statements.map((statement) => statement.id.match(/^policy(\d+)$/i))
    .filter((match): match is RegExpMatchArray => Boolean(match))
    .map((match) => Number.parseInt(match[1] ?? "0", 10));
  return `policy${(ids.length ? Math.max(...ids) : 0) + 1}`;
}

function appendRuleToPolicy(policy: unknown, rule: CommandRule & { readonly id: string }, tools: ToolVocabulary): unknown {
  const current = normalizePolicyIr(policy, tools.native);
  return normalizePolicyIr({ ...current, statements: [...current.statements, statementForCommandRule(rule, tools)] }, tools.native);
}

function removeStatementFromPolicy(policy: unknown, id: string, tools: ToolVocabulary): unknown {
  const current = normalizePolicyIr(policy, tools.native);
  return normalizePolicyIr({ ...current, statements: current.statements.filter((statement) => statement.id !== id) }, tools.native);
}

function saveNewDraft(deps: PolicyCommandDeps, text: string, sourceType: string, previousId?: string): string {
  const result = validateDraftJson(text, deps.tools);
  if (!result.ok) return `Draft validation failed:\n${result.errors.map((error) => `- ${error}`).join("\n")}`;
  const draft: PolicyDraft = {
    draftId: draftId(),
    createdAt: nowOf(deps).toISOString(),
    source: { type: sourceType, input: "pasted-json" },
    policy: result.policy,
  };
  saveDraft(draftFile(deps.stateFile), draft);
  const note = previousId ? `Replaces ${previousId}. No active policy changed.` : "No active policy changed.";
  return `${formatDraft(draft, deps)}\n\n${note}`;
}

function reviseSavedDraft(deps: PolicyCommandDeps, id: string, instruction: string): string {
  const existing = loadDraft(draftFile(deps.stateFile), id);
  if (!existing) return `Draft not found: ${id}`;
  const revised = reviseDraft(existing.policy, instruction, deps.tools);
  if (!revised.ok) return revised.error;
  const draft: PolicyDraft = {
    draftId: draftId(),
    createdAt: nowOf(deps).toISOString(),
    source: { type: "deterministic_draft_revision", input: instruction },
    policy: revised.policy,
  };
  saveDraft(draftFile(deps.stateFile), draft);
  return [
    formatDraft(draft, deps),
    `Replaces ${id}. Removed: ${revised.removedIds.length ? revised.removedIds.join(", ") : "(none)"}. No active policy changed.`,
  ].join("\n\n");
}

function stageValue(deps: PolicyCommandDeps, value: string): string {
  const state = loadState(deps);
  if (/^draft_[A-Za-z0-9_-]+$/.test(value)) {
    const draft = loadDraft(draftFile(deps.stateFile), value);
    if (!draft) return `Draft not found: ${value}`;
    return stageProposal(deps, state, draft.policy, `stage ${value}`, "Staged validated policy draft:");
  }
  const result = validateDraftJson(value, deps.tools);
  if (!result.ok) return `Stage failed validation:\n${result.errors.map((error) => `- ${error}`).join("\n")}`;
  return stageProposal(deps, state, result.policy, "stage pasted policy", "Staged validated policy draft:");
}

function formatDraft(draft: PolicyDraft, deps: PolicyCommandDeps): string {
  return [
    `Draft ${draft.draftId}`,
    "",
    "Review:",
    defaultDecisionText(draft.policy, deps.tools),
    summarizePolicyReview(draft.policy, deps.tools),
    "",
    "Risk warnings:",
    formatOptionalList(riskWarningsForPolicy(draft.policy, deps.tools)),
    "",
    "JSON:",
    JSON.stringify(draft.policy, null, 2),
    "",
    "Next:",
    `  /armor stage ${draft.draftId}`,
    `  /armor revise ${draft.draftId} "remove <statement-id>"`,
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
