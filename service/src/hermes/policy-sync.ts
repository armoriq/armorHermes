import { canonicalPolicyHash, normalizePolicyIr } from "../core/policy.ts";
import type { ToolVocabulary } from "../core/product.ts";
import { changePolicy } from "../core/policy-state.ts";
import { loadPolicyStateFile, PolicyFileError, writePolicyStateFile } from "../daemon/policy-state-file.ts";
import type { RefreshOutcome } from "../adapter/policy-source.ts";

export type PolicySyncDeps = {
  readonly stateFile: string;
  readonly tools: ToolVocabulary;
  readonly refresh: () => Promise<RefreshOutcome>;
  readonly remote: () => { readonly policy: unknown; readonly version: number } | null;
  readonly now?: Date;
};

// /armor sync. Writes the confirmed workspace policy into the local state as a
// server-owned version, so later org pulls may replace it again.
export async function syncPolicyFromWorkspace(deps: PolicySyncDeps): Promise<{ readonly ok: boolean; readonly text: string }> {
  let outcome: RefreshOutcome;
  try {
    outcome = await deps.refresh();
  } catch (error) {
    return { ok: false, text: `Could not reach ArmorIQ to pull the workspace policy (${String(error)}). The local policy stays.` };
  }
  if (outcome.kind === "skipped") return { ok: false, text: "ArmorIQ is not signed in, so there is no workspace policy to sync." };
  if (outcome.kind === "failed") return { ok: false, text: `Could not pull the workspace policy (${outcome.reason}). The local policy stays.` };
  const remote = deps.remote();
  if (!remote) return { ok: false, text: "The workspace has no confirmed policy, so the local policy stays in place." };

  const now = deps.now ?? new Date();
  let state;
  try {
    state = loadPolicyStateFile(deps.stateFile, now);
  } catch (error) {
    if (error instanceof PolicyFileError) return { ok: false, text: error.message };
    throw error;
  }
  const localHash = canonicalPolicyHash(normalizePolicyIr(state.policy, deps.tools.native));
  const remoteHash = canonicalPolicyHash(normalizePolicyIr(remote.policy, deps.tools.native));
  if (localHash === remoteHash) return { ok: true, text: `The workspace policy v${remote.version} is already in place.` };

  const next = changePolicy(state, remote.policy, { updatedBy: "dashboard-sync", reason: "pulled the workspace policy", now });
  writePolicyStateFile(deps.stateFile, next);
  return { ok: true, text: `Workspace policy v${remote.version} applied as local policy v${next.version}.` };
}
