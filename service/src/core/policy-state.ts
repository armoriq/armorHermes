import { DEFAULT_POLICY_SOURCE } from "./policy.ts";

export type PolicyHistoryEntry = {
  readonly version: number;
  readonly updatedAt: string;
  readonly updatedBy: string;
  readonly reason: string;
  readonly proposalId?: string;
  readonly policy: unknown;
};

// The file the service enforces. `history` records every change, so a policy
// written by a sync can be told apart from one the user set.
export type PolicyState = {
  readonly version: number;
  readonly updatedAt: string;
  readonly updatedBy: string | null;
  readonly policy: unknown;
  readonly history: readonly PolicyHistoryEntry[];
};

export type PolicyStateRead = { readonly ok: true; readonly state: PolicyState } | { readonly ok: false; readonly error: string };

// Changes the org pull may overwrite. Anything else is the user's own policy.
export const SERVER_WRITERS: ReadonlySet<string> = new Set(["dashboard-sync", "monitor-restore"]);

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === "object" && value !== null && !Array.isArray(value);

export function defaultPolicyState(now: Date = new Date()): PolicyState {
  return { version: 0, updatedAt: now.toISOString(), updatedBy: null, policy: DEFAULT_POLICY_SOURCE, history: [] };
}

// Accepts the state file and a bare policy file (the shape before phase 3).
export function readPolicyState(text: string): PolicyStateRead {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return { ok: false, error: `policy is not valid JSON: ${String(error)}` };
  }
  if (!isRecord(raw)) return { ok: false, error: "policy is not valid JSON: expected an object" };
  const wrapped = "policy" in raw;
  const version = wrapped && typeof raw.version === "number" && Number.isFinite(raw.version) ? raw.version : 0;
  const updatedAt = wrapped && typeof raw.updatedAt === "string" ? raw.updatedAt : "";
  const updatedBy = wrapped && typeof raw.updatedBy === "string" ? raw.updatedBy : null;
  return {
    ok: true,
    state: {
      version,
      updatedAt,
      updatedBy,
      policy: wrapped ? raw.policy : raw,
      history: wrapped ? readHistory(raw.history) : [],
    },
  };
}

function readHistory(value: unknown): PolicyHistoryEntry[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (!isRecord(entry) || !("policy" in entry)) return [];
    return [
      {
        version: typeof entry.version === "number" && Number.isFinite(entry.version) ? entry.version : 0,
        updatedAt: typeof entry.updatedAt === "string" ? entry.updatedAt : "",
        updatedBy: typeof entry.updatedBy === "string" ? entry.updatedBy : "",
        reason: typeof entry.reason === "string" ? entry.reason : "",
        ...(typeof entry.proposalId === "string" ? { proposalId: entry.proposalId } : {}),
        policy: entry.policy,
      },
    ];
  });
}

// True when the current policy may be replaced by the workspace policy: either
// no history entry produced it, or every such entry came from a sync.
export function serverOwned(history: readonly unknown[], currentHash: string, hashOf: (policy: unknown) => string | null): boolean {
  const matching = history.filter((entry) => isRecord(entry) && "policy" in entry && hashOf(entry.policy) === currentHash);
  if (matching.length === 0) return true;
  return matching.every((entry) => isRecord(entry) && typeof entry.updatedBy === "string" && SERVER_WRITERS.has(entry.updatedBy));
}

export function changePolicy(
  state: PolicyState,
  policy: unknown,
  options: { readonly updatedBy: string; readonly reason: string; readonly proposalId?: string; readonly now?: Date },
): PolicyState {
  const updatedAt = (options.now ?? new Date()).toISOString();
  const version = state.version + 1;
  const entry: PolicyHistoryEntry = {
    version,
    updatedAt,
    updatedBy: options.updatedBy,
    reason: options.reason,
    ...(options.proposalId ? { proposalId: options.proposalId } : {}),
    policy,
  };
  return { version, updatedAt, updatedBy: options.updatedBy, policy, history: [...state.history, entry] };
}
