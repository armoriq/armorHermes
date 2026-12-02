import { readFileSync } from "node:fs";
import path from "node:path";
import type { PolicyDraft } from "../core/policy-draft.ts";
import { writeAtomic } from "./state.ts";

export function draftFile(stateFile: string): string {
  return path.join(path.dirname(stateFile), "policy-drafts.json");
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === "object" && value !== null && !Array.isArray(value);

function readDrafts(file: string): Record<string, PolicyDraft> {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return {};
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return {};
  }
  if (!isRecord(raw) || !isRecord(raw.drafts)) return {};
  return raw.drafts as Record<string, PolicyDraft>;
}

export function loadDraft(file: string, id: string): PolicyDraft | null {
  return readDrafts(file)[id] ?? null;
}

export function saveDraft(file: string, draft: PolicyDraft): void {
  const drafts = readDrafts(file);
  drafts[draft.draftId] = draft;
  writeAtomic(file, `${JSON.stringify({ drafts }, null, 2)}\n`);
}
