import { readFileSync, unlinkSync } from "node:fs";
import path from "node:path";
import type { PolicyProposal } from "../core/policy-proposal.ts";
import { writeAtomic } from "./state.ts";

export const PROPOSAL_FILE = "policy-pending.json";

export function proposalFile(stateFile: string): string {
  return path.join(path.dirname(stateFile), PROPOSAL_FILE);
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === "object" && value !== null && !Array.isArray(value);

function isProposal(value: unknown): value is PolicyProposal {
  if (!isRecord(value)) return false;
  return (
    typeof value.proposalId === "string" &&
    typeof value.stagedAt === "string" &&
    typeof value.expiresAt === "string" &&
    typeof value.baseVersion === "number" &&
    typeof value.basePolicyHash === "string" &&
    typeof value.reason === "string" &&
    isRecord(value.source) &&
    typeof value.source.type === "string" &&
    value.proposedPolicy !== undefined &&
    Array.isArray(value.patch) &&
    typeof value.proposalHash === "string"
  );
}

// A missing or unreadable proposal means nothing is staged.
export function loadProposal(file: string): PolicyProposal | null {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return null;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  return isProposal(raw) ? raw : null;
}

export function writeProposal(file: string, proposal: PolicyProposal): void {
  writeAtomic(file, `${JSON.stringify(proposal, null, 2)}\n`);
}

export function clearProposal(file: string): void {
  try {
    unlinkSync(file);
  } catch {
    // already gone
  }
}
