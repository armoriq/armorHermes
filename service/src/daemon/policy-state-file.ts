import { readFileSync } from "node:fs";
import { defaultPolicyState, readPolicyState, type PolicyState } from "../core/policy-state.ts";
import { writeAtomic } from "./state.ts";

export class PolicyFileError extends Error {
  override name = "PolicyFileError";
  constructor(file: string, problem: string, effect = "Nothing was changed. The service keeps enforcing the last good policy, and blocks every tool call if it restarts before the file is fixed or removed.") {
    super(`Your ArmorIQ file ${file} ${problem}. ${effect}`);
  }
}

// Missing is the fresh-install default. A file that cannot be read or parsed is
// an error, never a silent reset to allow-all.
export function readJsonFile(file: string): unknown {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return undefined;
    throw new PolicyFileError(file, `could not be read (${(error as { code?: string }).code ?? String(error)})`, "Nothing was changed. Fix or remove it.");
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new PolicyFileError(file, "is not valid JSON", "Nothing was changed. Fix or remove it.");
  }
}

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
