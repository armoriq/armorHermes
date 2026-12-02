import { readFileSync } from "node:fs";
import { defaultPolicyState, readPolicyState, type PolicyState } from "../core/policy-state.ts";
import { writeAtomic } from "./state.ts";

export class PolicyFileError extends Error {
  override name = "PolicyFileError";
  constructor(file: string, problem: string) {
    super(`Your ArmorIQ policy file ${file} ${problem}. Every tool call is blocked until it is fixed or removed.`);
  }
}

// Missing is the fresh-install default. A file that cannot be read or parsed is
// an error, never a silent reset to allow-all.
export function loadPolicyStateFile(file: string, now: Date = new Date()): PolicyState {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return defaultPolicyState(now);
    throw new PolicyFileError(file, `could not be read (${(error as { code?: string }).code ?? String(error)})`);
  }
  const parsed = readPolicyState(text);
  if (!parsed.ok) throw new PolicyFileError(file, parsed.error.replace(/^policy /, ""));
  return parsed.state;
}

export function writePolicyStateFile(file: string, state: PolicyState): void {
  writeAtomic(file, `${JSON.stringify(state, null, 2)}\n`);
}
