import type { PolicyBundle } from "../adapter/policy-v2.ts";
import type { Log, Mode } from "../core/types.ts";
import type { Paths } from "../paths.ts";
import type { Auth, AuthState } from "./auth.ts";
import type { Reachability } from "./reachability.ts";
import { writePosture, type Posture } from "./state.ts";

export interface FailClosedDeps {
  readonly auth: Pick<Auth, "state" | "failClosed" | "orgMonitor">;
  readonly reachability: Reachability;
  readonly bundleUnusable: () => boolean;
}

export function createFailClosed(deps: FailClosedDeps): () => Promise<string | null> {
  return async () => {
    const { auth } = deps;
    const state = auth.state();
    if (state.kind === "logged_out") return null;
    const rule = auth.failClosed();
    if (rule) return rule.reason;
    if (state.kind === "refused") return "the ArmorIQ subscription is inactive or over quota; only read calls run until it is active again";
    if (state.kind !== "active" || auth.orgMonitor()) return null;
    const reach = await deps.reachability.check(state.login);
    if (reach.kind === "unreachable") return `the ArmorIQ backend is unreachable (${reach.reason}); only read calls run until it answers`;
    if (deps.bundleUnusable()) return "the workspace policy could not be loaded from ArmorIQ; only read calls run until it loads";
    return null;
  };
}

export function postureOf(state: AuthState, mode: Mode): Posture {
  return { mode, signed_in: state.kind !== "logged_out" };
}

export function publishPosture(paths: Paths, auth: Pick<Auth, "state" | "mode">, log?: Log): void {
  try {
    writePosture(paths, postureOf(auth.state(), auth.mode()));
  } catch (error) {
    log?.error("posture write failed", { error: String(error) });
  }
}

// In Block, a workspace bundle that never loaded, or that does not list this agent, is unusable.
export function bundleUnusable(bundle: Pick<PolicyBundle, "current" | "agentMissing">, mode: () => Mode): () => boolean {
  return () => mode() === "enforce" && (bundle.current() === null || bundle.agentMissing());
}
