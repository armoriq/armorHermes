import { delegate, messageTrigger, planFromStated, postureFrom, reanchor, revoke, ROUTES, type BuiltPlan, type StatedPlan, type Trigger } from "@armoriq/sdk/plugin";
import { randomBytes } from "node:crypto";
import { backendRequest, type BackendFailure } from "../adapter/backend-http.ts";
import type { EdgeFor, ReadyEdge } from "../adapter/edge.ts";
import { AGENT_ID, type CallResult, type DelegateRequest, type Delegation, type Draft, type IntentBackend, type Login, type Minted } from "./types.ts";

type TrustContext = Parameters<typeof revoke>[0];
type IntentToken = Parameters<typeof revoke>[1];
// The SDK gives a trust call 10 s, as long as the plugin waits for the reply; the edge's "command" budget
// cuts it to 8 s, so the plugin hears the outcome.
function trustContext(edge: ReadyEdge): TrustContext {
  const transport: Pick<TrustContext["transport"], "request"> = { request: (route, opts) => edge.request(route, "command", opts) };
  return { transport: transport as TrustContext["transport"] };
}

type Kept = { readonly login: Login; readonly token: IntentToken };

export const TOKEN_VALIDITY_SECONDS = 3600;
const TIMEOUT_MS = 4000;
const ATTEMPTS = 2;
const KEPT_TOKENS = 512;
// What the SDK sends as the user when a login carries none.
const MULTIUSER_ID = "__sdk_multiuser__";
const LOGIN_CHANGED = "armorhermes:login-changed";
const RE_REGISTER = "the token for this plan is no longer held (the service restarted or dropped it); register the plan again";

export interface SdkBackendOptions {
  readonly edge: EdgeFor;
}

// The version 2 plan the SDK signs, or the problems the agent must fix. The server refuses unknown keys, so
// nothing but the goal and the steps goes in.
export function toSdkPlan(plan: Draft): StatedPlan {
  return planFromStated(
    plan.goal,
    plan.steps.map((s) => ({ ...(s.pair ?? { mcp: AGENT_ID, tool: s.tool }), ...(s.params === undefined ? {} : { arguments: { ...s.params } }) })),
  );
}

// What prompted the plan; with no turn noted, the SDK's own fallback: turn 0, the hash of the goal.
const triggerOf = (plan: Draft): Trigger => plan.trigger ?? messageTrigger({ userMessage: plan.goal })!;

const stringList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const refused = (code: "account_revoked" | "billing_blocked"): CallResult<Minted> => ({ ok: true, value: { planId: "", token: { status: "refused", code } } });

// The outcome of one failed mint attempt. A 401 that is not the key check says nothing about the key, so
// it is retried like an outage; only the backend's own key_rejected refuses the plan.
function mintFailure(failure: BackendFailure): CallResult<Minted> {
  if (failure.keyRejected) return refused("account_revoked");
  if (failure.status === 402) return refused("billing_blocked");
  if (postureFrom({ status: failure.status ?? 0, data: failure.body }, Date.now())?.kind === "relogin_required") {
    return { ok: false, retryable: false, relogin: true, reason: "relogin_required" };
  }
  if (failure.status === 400 && isRecord(failure.body) && failure.body.error === "plan_format") {
    const at = typeof failure.body.path === "string" && failure.body.path ? ` at ${failure.body.path}` : "";
    return { ok: false, retryable: false, reason: `ArmorIQ refused the plan${at}: ${bodyMessage(failure.body) || "plan_format"}` };
  }
  if (failure.status === 413) return { ok: false, retryable: false, reason: "HTTP 413: the plan is too large for ArmorIQ to sign; register a shorter plan" };
  if (failure.status === null) return { ok: false, retryable: true, reason: failure.reason || "network error" };
  const detail = bodyMessage(failure.body);
  const inProgress = isRecord(failure.body) && failure.body.error === "request_in_progress";
  const retryable = failure.status >= 500 || failure.status === 429 || failure.status === 401 || (failure.status === 409 && inProgress);
  return { ok: false, retryable, reason: detail && !failure.reason.includes(detail) ? `${failure.reason}: ${detail}` : failure.reason };
}

// What a 2xx mint answer must carry. expires_at is an ISO time; one that cannot be read is an error, so
// a token is never kept with a made-up expiry.
function readMint(data: unknown, sdkPlan: BuiltPlan, trigger: Trigger): CallResult<{ minted: Minted; token: IntentToken }> {
  const bad = (reason: string): CallResult<never> => ({ ok: false, retryable: false, reason });
  if (!isRecord(data) || data.success !== true || typeof data.jwt_token !== "string" || !data.jwt_token) return bad(`token response is not a success: ${bodyMessage(data) || "no jwt_token"}`);
  if (typeof data.plan_id !== "string" || !data.plan_id) return bad("token response has no plan_id");
  const expiresAtSec = typeof data.expires_at === "string" ? Date.parse(data.expires_at) / 1000 : Number.NaN;
  if (!Number.isFinite(expiresAtSec)) return bad(`token response has an invalid expires_at: ${String(data.expires_at)}`);
  const validation = isRecord(data.policy_validation) ? data.policy_validation : {};
  // validated:false means the org has no agent or active policy, and the backend then lists every
  // requested tool as denied. That is "no opinion", not a deny.
  const backendChecked = validation.validated !== false;
  const token: IntentToken = {
    jwtToken: data.jwt_token,
    planId: data.plan_id,
    planHash: typeof data.plan_hash === "string" ? data.plan_hash : "",
    expiresAt: expiresAtSec,
    plan: sdkPlan,
    trigger,
  };
  return {
    ok: true,
    value: {
      token,
      minted: {
        planId: data.plan_id,
        token: {
          status: "active",
          jwt: data.jwt_token,
          expiresAt: Math.round(expiresAtSec * 1000),
          deniedTools: new Set(backendChecked ? stringList(validation.denied_tools) : []),
          heldTools: new Set(backendChecked ? stringList(validation.held_tools) : []),
        },
      },
    },
  };
}

const sameLogin = (a: Login, b: Login | null): boolean => b !== null && a.backend === b.backend && a.apiKey === b.apiKey;

export function createSdkBackend(options: SdkBackendOptions): IntentBackend {
  // Revoke, reanchor and delegate present the parent's token, which only the mint response carries. Each
  // is kept with the login that minted it and is only ever presented with that login's key.
  const tokens = new Map<string, Kept>();

  const keep = (planId: string, login: Login, token: IntentToken) => {
    tokens.set(planId, { login, token });
    if (tokens.size > KEPT_TOKENS) tokens.delete(tokens.keys().next().value ?? planId);
  };

  // One attempt, never retried: CSRG takes no idempotency key on a trust write, so a resend after a lost
  // answer could apply twice.
  async function trust<T>(login: Login, planId: string, run: (ctx: TrustContext, token: IntentToken) => Promise<T>): Promise<CallResult<T>> {
    const kept = tokens.get(planId);
    if (!kept || !sameLogin(kept.login, login)) return { ok: false, retryable: false, reason: RE_REGISTER };
    try {
      return { ok: true, value: await run(trustContext(options.edge(login)), kept.token) };
    } catch (error) {
      const message = messageOf(error);
      if (postureFrom(error, Date.now())?.kind === "key_rejected") return { ok: false, retryable: false, reason: "the ArmorIQ API key was rejected" };
      return { ok: false, retryable: false, ...(message.includes("relogin_required") ? { relogin: true as const } : {}), reason: message };
    }
  }

  return {
    async mint(login, plan, contextId) {
      const edge = options.edge(login);
      const stated = toSdkPlan(plan);
      if (!stated.ok) return { ok: false, retryable: false, reason: stated.problems.join(" ") };
      const sdkPlan = stated.plan;
      const trigger = triggerOf(plan);
      const body = {
        user_id: login.userId || MULTIUSER_ID,
        agent_id: AGENT_ID,
        context_id: contextId,
        plan: sdkPlan,
        trigger,
        expires_in: TOKEN_VALIDITY_SECONDS,
      };
      // Both attempts carry this key, so a mint the backend already committed is replayed, not repeated.
      const idempotencyKey = randomBytes(16).toString("hex");
      let last: CallResult<Minted> = { ok: false, retryable: true, reason: "no attempt" };
      for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
        const res = await backendRequest({ edge }, { route: ROUTES.mint, body, idempotencyKey, timeoutMs: TIMEOUT_MS });
        if (res.ok) {
          const read = readMint(res.data, sdkPlan, trigger);
          if (!read.ok) return read;
          keep(read.value.minted.planId, login, read.value.token);
          return { ok: true, value: read.value.minted };
        }
        last = mintFailure(res);
        if (last.ok || !last.retryable) return last;
      }
      return last;
    },

    async reanchor(login, planId, plan, reason) {
      const stated = toSdkPlan(plan);
      if (!stated.ok) return { ok: false, retryable: false, reason: stated.problems.join(" ") };
      return trust(login, planId, async (ctx, token) => {
        const result = await reanchor(ctx, token, { ...stated.plan }, reason, triggerOf(plan));
        return { trustId: typeof result.trustId === "string" ? result.trustId : null };
      });
    },

    async revoke(login, planId, reason) {
      const r = await trust(login, planId, async (ctx, token) => {
        await revoke(ctx, token, reason, { cascade: true });
      });
      if (r.ok) tokens.delete(planId);
      return r;
    },

    delegate(login, planId, request: DelegateRequest) {
      return trust<Delegation>(login, planId, async (ctx, token) => {
        const result = await delegate(ctx, token, {
          subtreePath: request.subtreePath,
          ...(request.validitySeconds === undefined ? {} : { validitySeconds: request.validitySeconds }),
          ...(request.delegateAgentId ? { delegateAgentId: request.delegateAgentId } : {}),
          ...(request.delegateApiKeyId ? { delegateApiKeyId: request.delegateApiKeyId } : {}),
        });
        return { trustId: typeof result.trustId === "string" ? result.trustId : null, delegatedToken: result.delegatedToken?.jwtToken ?? null };
      });
    },

    // A token must not outlive the login that minted it: the new login cannot revoke it, and the old
    // key may be gone soon. Each is taken off the map before it is sent, so it goes out once. Best
    // effort: a failure is dropped, since an unrevoked token expires on its own.
    async revokeOtherLogins(current) {
      const now = Date.now() / 1000;
      const other = [...tokens].filter(([, kept]) => !sameLogin(kept.login, current));
      for (const [planId] of other) tokens.delete(planId);
      for (const [, kept] of other) {
        if (kept.token.expiresAt <= now) continue;
        try {
          await revoke(trustContext(options.edge(kept.login)), kept.token, LOGIN_CHANGED, { cascade: true });
        } catch {
          // Dropped on purpose; nothing here may carry the key or the token into a log.
        }
      }
    },
  };
}

function bodyMessage(body: unknown): string {
  if (typeof body === "string") return body.slice(0, 200);
  if (typeof body === "object" && body !== null && "message" in body) {
    const m = body.message;
    if (typeof m === "string") return m.slice(0, 200);
    if (Array.isArray(m)) return m.join("; ").slice(0, 200);
  }
  return "";
}
