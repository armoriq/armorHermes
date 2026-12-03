import path from "node:path";
import type { PolicyDraft } from "../core/policy-draft.ts";
import { PolicyFileError, readJsonFile } from "./policy-state-file.ts";
import { writeAtomic } from "./state.ts";

export function draftFile(stateFile: string): string {
  return path.join(path.dirname(stateFile), "policy-drafts.json");
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === "object" && value !== null && !Array.isArray(value);

function readDrafts(file: string): Record<string, PolicyDraft> {
  const raw = readJsonFile(file);
  if (raw === undefined) return {};
  if (!isRecord(raw) || !isRecord(raw.drafts)) throw new PolicyFileError(file, "does not hold a drafts object", "Nothing was changed. Fix or remove it.");
  return { ...raw.drafts } as Record<string, PolicyDraft>;
}

export function loadDraft(file: string, id: string): PolicyDraft | null {
  const drafts = readDrafts(file);
  return Object.hasOwn(drafts, id) ? (drafts[id] ?? null) : null;
}

export function saveDraft(file: string, draft: PolicyDraft): void {
  const drafts = readDrafts(file);
  drafts[draft.draftId] = draft;
  writeAtomic(file, `${JSON.stringify({ drafts }, null, 2)}\n`);
}
