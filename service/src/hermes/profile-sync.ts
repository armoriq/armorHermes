import { backendRequest, type BackendAccess, type Fetch } from "../adapter/backend-http.ts";
import { compilePolicy } from "../core/policy.ts";
import type { SavedProfile } from "../daemon/profile-file.ts";
import { HERMES_VOCABULARY } from "./tools.ts";

const LOGIN = "`armoriq login --product armorhermes`";

export type ProfileSyncResult = { readonly ok: boolean; readonly text: string; readonly policy?: unknown };

export async function pushProfileToBackend(access: BackendAccess | null, profile: SavedProfile, fetch?: Fetch): Promise<ProfileSyncResult> {
  if (!access) return { ok: false, text: `Profile push needs a sign-in. Run ${LOGIN}.` };
  const request = fetch ? { fetch } : {};
  const draft = await backendRequest(access, { method: "PUT", path: "/policies/profiles/draft", body: { policy: profile.policy }, ...request });
  if (!draft.ok) return { ok: false, text: `Failed to push profile "${profile.profile.name}": draft failed (${draft.reason}).` };
  const proposal = await backendRequest(access, { method: "POST", path: "/policies/profiles/propose", body: { reason: `Profile "${profile.profile.name}" proposed via /armor` }, ...request });
  if (!proposal.ok) return { ok: false, text: `Failed to push profile "${profile.profile.name}": propose failed (${proposal.reason}).` };
  return { ok: true, text: `Profile "${profile.profile.name}" staged as a proposal for your organization. Confirm it in the dashboard (Policies → Confirm) to activate.` };
}

export async function pullProfileFromBackend(access: BackendAccess | null, fetch?: Fetch): Promise<ProfileSyncResult> {
  if (!access) return { ok: false, text: `Profile pull needs a sign-in. Run ${LOGIN}.` };
  const res = await backendRequest(access, { method: "GET", path: "/policies/profiles/active", ...(fetch ? { fetch } : {}) });
  if (!res.ok) return { ok: false, text: `Failed to pull profiles: ${res.reason}.` };
  const policy = typeof res.data === "object" && res.data !== null && !Array.isArray(res.data) ? (res.data as { policy?: unknown }).policy : undefined;
  if (!policy) return { ok: true, text: "No org profiles found on backend." };
  const compiled = compilePolicy(policy, HERMES_VOCABULARY);
  if (!compiled.ok) return { ok: false, text: `The workspace policy is not valid (${compiled.error}), so it was not saved.` };
  return { ok: true, text: "Pulled 1 profile from the organization.", policy };
}
