import path from "node:path";
import { getTemplateNames, getTemplate } from "../core/policy-templates.ts";
import { PolicyFileError, readJsonFile } from "./policy-state-file.ts";
import { writeAtomic } from "./state.ts";

export type SavedProfile = {
  readonly profile: { readonly name: string; readonly description: string; readonly createdAt: string; readonly updatedAt: string; readonly createdBy: "user" | "builtin" };
  readonly version: number;
  readonly policy: unknown;
};

export const PROFILE_NAME = /^[a-z0-9][a-z0-9-]*$/;

export function profileFile(stateFile: string): string {
  return path.join(path.dirname(stateFile), "profiles.json");
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === "object" && value !== null && !Array.isArray(value);

function readAll(file: string): Record<string, SavedProfile> {
  const raw = readJsonFile(file);
  if (raw === undefined) return {};
  if (!isRecord(raw) || !isRecord(raw.profiles)) throw new PolicyFileError(file, "does not hold a profiles object", "Nothing was changed. Fix or remove it.");
  return { ...raw.profiles } as Record<string, SavedProfile>;
}

// The eight templates are also profiles, so `profile list` shows them from day one.
function seeded(file: string, now: Date): Record<string, SavedProfile> {
  const profiles = readAll(file);
  let changed = false;
  for (const name of getTemplateNames()) {
    if (Object.hasOwn(profiles, name)) continue;
    const template = getTemplate(name)!;
    profiles[name] = {
      profile: { name, description: template.description, createdAt: now.toISOString(), updatedAt: now.toISOString(), createdBy: "builtin" },
      version: 1,
      policy: template.policy,
    };
    changed = true;
  }
  if (changed) writeAll(file, profiles);
  return profiles;
}

function writeAll(file: string, profiles: Record<string, SavedProfile>): void {
  writeAtomic(file, `${JSON.stringify({ profiles }, null, 2)}\n`);
}

export function listProfiles(file: string, now: Date = new Date()): SavedProfile[] {
  return Object.values(seeded(file, now)).sort((a, b) => a.profile.name.localeCompare(b.profile.name));
}

export function loadProfile(file: string, name: string, now: Date = new Date()): SavedProfile | null {
  const profiles = seeded(file, now);
  return Object.hasOwn(profiles, name) ? (profiles[name] ?? null) : null;
}

export function saveProfile(file: string, name: string, description: string, policy: unknown, now: Date = new Date()): SavedProfile {
  const profiles = seeded(file, now);
  const existing = Object.hasOwn(profiles, name) ? profiles[name] : undefined;
  const at = now.toISOString();
  const saved: SavedProfile = {
    profile: {
      name,
      description,
      createdAt: existing?.profile.createdAt ?? at,
      updatedAt: at,
      createdBy: "user",
    },
    version: (existing?.version ?? 0) + 1,
    policy,
  };
  profiles[name] = saved;
  writeAll(file, profiles);
  return saved;
}

export function deleteProfile(file: string, name: string, now: Date = new Date()): boolean {
  const profiles = seeded(file, now);
  if (!Object.hasOwn(profiles, name) || profiles[name]?.profile.createdBy === "builtin") return false;
  delete profiles[name];
  writeAll(file, profiles);
  return true;
}
