import { normalizePolicyIr } from "../core/policy.ts";
import type { PolicyState } from "../core/policy-state.ts";
import type { ToolVocabulary } from "../core/product.ts";
import { PROFILE_NAME, deleteProfile, listProfiles, loadProfile, profileFile, saveProfile } from "../daemon/profile-file.ts";

export type ProfileCommandDeps = {
  readonly stateFile: string;
  readonly tools: ToolVocabulary;
  readonly now: () => Date;
  readonly state: () => PolicyState;
  readonly stage: (state: PolicyState, proposed: unknown, reason: string, title: string) => string;
};

const USAGE = "Use /armor profile list, save <name>, switch <name>, delete <name>, push <name> or pull.";

// Local profile commands. Push and pull need the backend and are handled by the service.
export function profileCommand(text: string, deps: ProfileCommandDeps): string | null {
  if (!/^profile\b/i.test(text.trim())) return null;
  const rest = text.trim().replace(/^profile\b\s*/i, "").trim();
  const lower = rest.toLowerCase();
  const file = profileFile(deps.stateFile);

  if (!rest || lower === "list") {
    const profiles = listProfiles(file, deps.now());
    if (!profiles.length) return "No profiles found.";
    const lines = profiles.map((entry) => `  ${entry.profile.name} — ${entry.profile.description || "(no description)"} (v${entry.version}, ${entry.profile.createdBy})`);
    return `Saved profiles (${profiles.length}):\n${lines.join("\n")}`;
  }

  const save = rest.match(/^save\s+(\S+)$/i);
  if (save) {
    const name = save[1] ?? "";
    if (!PROFILE_NAME.test(name)) return "Profile names are lowercase letters, digits and dashes, and start with a letter or digit.";
    const state = deps.state();
    const count = normalizePolicyIr(state.policy, deps.tools.native).statements.length;
    if (!count) return "Cannot save an empty policy as a profile. Add rules first.";
    const saved = saveProfile(file, name, "", state.policy, deps.now());
    return `Profile "${name}" saved (v${saved.version}, ${count} statements).`;
  }

  const switchTo = rest.match(/^switch\s+(\S+)$/i);
  if (switchTo) {
    const name = switchTo[1] ?? "";
    const profile = loadProfile(file, name, deps.now());
    if (!profile) return `Profile not found: ${name}\nAvailable: ${listProfiles(file, deps.now()).map((entry) => entry.profile.name).join(", ") || "(none)"}`;
    return deps.stage(deps.state(), profile.policy, `switch to profile "${name}"`, `Proposed: switch to profile "${profile.profile.name}" — ${profile.profile.description || "(no description)"}`);
  }

  const remove = rest.match(/^delete\s+(\S+)$/i);
  if (remove) {
    const name = remove[1] ?? "";
    const existing = loadProfile(file, name, deps.now());
    if (!existing) return `Profile not found: ${name}`;
    if (existing.profile.createdBy === "builtin") return `Profile "${name}" is built in and cannot be deleted.`;
    return deleteProfile(file, name, deps.now()) ? `Profile "${name}" deleted.` : `Profile "${name}" could not be deleted.`;
  }

  if (/^push\b/i.test(rest) || lower === "pull") return null;
  return USAGE;
}
