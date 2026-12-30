import { ROUTES } from "@armoriq/sdk/plugin";
import { backendRequest, type BackendAccess } from "../adapter/backend-http.ts";
import type { Log } from "../core/types.ts";
import type { HeldCall, HermesDecision, HoldResolver } from "../hermes/decide.ts";
import { createHash } from "node:crypto";

const MAX_FILED = 1024;

export interface SignedPlan {
  readonly planId: string;
  readonly jwt: string;
  // When the token stops being valid, in ms.
  readonly expiresAt: number;
}

export interface HoldResolverOptions {
  access(): BackendAccess | null;
  // The signed plan of the conversation's root, or null while none is registered or its token has expired.
  plan(conversationId: string): SignedPlan | null;
  // The agent the intent token was minted for; the backend refuses a token used by another agent.
  readonly agentId: string;
  // The `mcp` plan steps name for built-in tools, so the approval scope matches the check call.
  readonly builtinServer: string;
  readonly log: Log;
  readonly now?: () => number;
}

// A block for one of these is about the token sent, not the call.
const TOKEN_GONE: ReadonlySet<unknown> = new Set(["token_revoked", "token_expired"]);

type Scope = { tool: string; mcp: string; args: Record<string, unknown> };
type Filed = { readonly delegationId: string; readonly jwt: string; readonly expiresAt: number };

function scopeOf(held: HeldCall, builtinServer: string): Scope {
  return held.mcp ? { tool: held.mcp.tool, mcp: held.mcp.server, args: { ...held.args } } : { tool: held.tool, mcp: builtinServer, args: { ...held.args } };
}

const record = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const text = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
const ACTIONS: ReadonlySet<unknown> = new Set(["allow", "block", "hold"]);
// A block for one of these says the call is not what the plan states, which is drift and not a policy block.
const PLAN_MISMATCH: ReadonlySet<unknown> = new Set(["tool_not_in_plan", "argument_mismatch", "argument_missing", "argument_not_in_plan"]);

// One /v1/check per held call. The backend files the approval request itself and spends an approved
// one for this exact call; a call still held keeps the request it was filed under, so a retry files no second.
export function createHoldResolver(opts: HoldResolverOptions): HoldResolver {
  const { log } = opts;
  const now = opts.now ?? Date.now;
  // What each call was filed under, by login, conversation, server, tool and arguments, not by plan: a plan
  // registered again in between must not lose the request.
  const filed = new Map<string, Filed>();

  const hold = (held: HeldCall, reason: string, next: string): HermesDecision => ({
    kind: "hold",
    ruleId: held.ruleId,
    reason: `ArmorIQ policy "${held.policyName}" holds ${held.tool} for approval (${reason}). ${next}.`,
  });

  const remember = (key: string, entry: Filed): void => {
    filed.delete(key);
    filed.set(key, entry);
    if (filed.size > MAX_FILED) filed.delete(filed.keys().next().value ?? key);
  };

  const resolving = new Map<string, Promise<HermesDecision>>();

  return (held) => {
    const key = JSON.stringify([held.conversationId, held.tool, held.mcp, held.args, held.ruleId]);
    const pending = resolving.get(key);
    if (pending) {
      return pending.then((decision): HermesDecision =>
        decision.kind === "allow"
          ? { kind: "hold", ruleId: held.ruleId, reason: `${held.reason}; the approval was used by a parallel call, so this one needs its own approval` }
          : decision,
      );
    }
    const work = resolveOnce(held).finally(() => resolving.delete(key));
    resolving.set(key, work);
    return work;
  };

  async function resolveOnce(held: HeldCall): Promise<HermesDecision> {
    const access = opts.access();
    if (!access) return hold(held, "signed out", "Sign in to ArmorIQ to request an approval");
    const plan = opts.plan(held.conversationId);
    if (!plan) return hold(held, "no signed intent plan", "Call armoriq_register_intent_plan so the approval request can name the plan, then retry");
    const scope = scopeOf(held, opts.builtinServer);
    // The login is part of the key: a token filed under one key is never sent with another.
    const shape = createHash("sha256").update(JSON.stringify([access.login.backend, access.login.apiKey, held.conversationId, scope.mcp, scope.tool, scope.args])).digest("hex");
    const memo = filed.get(shape);
    // The request is bound to the token it was filed under, so a retry sends that token while it lives.
    const token = memo && memo.expiresAt > now() ? memo.jwt : plan.jwt;
    const checked = await backendRequest(access, {
      route: ROUTES.check,
      budget: "hook",
      body: {
        token,
        mcp: scope.mcp,
        tool: scope.tool,
        arguments: scope.args,
        session_id: held.conversationId,
        agent_id: opts.agentId,
        ...(access.login.email ? { user_email: access.login.email } : {}),
        ...(memo ? { delegation_id: memo.delegationId } : {}),
      },
    });
    const verdict = record(checked.ok ? checked.data : null);
    const tokenRefused = checked.ok
      ? verdict.enforcementAction === "block" && TOKEN_GONE.has(verdict.reason)
      : !checked.keyRejected && (checked.status === 401 || checked.status === 403);
    // A replaced plan's token can be revoked while its request is remembered. Forgetting the request
    // makes the second check send the current token, so it cannot repeat.
    if (tokenRefused && token !== plan.jwt) {
      filed.delete(shape);
      return resolveOnce(held);
    }
    if (!checked.ok) {
      const next = checked.status === 429 ? "The ArmorIQ backend is rate limiting approval checks; retry later" : `The ArmorIQ backend did not answer the approval check (${checked.reason}); retry later`;
      return hold(held, checked.status === 429 ? "approval check rate limited" : "approval check failed", next);
    }
    const reason = text(verdict.reason) ?? "held";
    if (verdict.allowed === true) {
      // The answer is final, so a later hold of the same call is a new request.
      filed.delete(shape);
      if (verdict.reason !== "approved_delegation" && verdict.reason !== "approved_delegation_conversation") {
        return hold(held, "approval not confirmed", "The backend did not confirm workspace approval; retry later");
      }
      log.info("held call allowed by the backend", { tool: held.tool, reason: text(verdict.reason) ?? "allowed" });
      return { kind: "allow", stepIndex: null, paramMismatch: false };
    }
    if (!ACTIONS.has(verdict.enforcementAction)) return hold(held, reason, "The backend answer was not recognised; retry later");
    if (verdict.enforcementAction === "block" && PLAN_MISMATCH.has(verdict.reason)) {
      filed.delete(shape);
      const said = text(verdict.message) ?? reason;
      return { kind: "deny", code: "intent_drift", ruleId: held.ruleId, reason: `the held call ${held.tool} does not match the registered plan (${said}). Call armoriq_register_intent_plan with this call's exact arguments and a reason, then retry.` };
    }
    if (verdict.enforcementAction !== "hold") {
      filed.delete(shape);
      return { kind: "deny", code: "policy_forbid", ruleId: held.ruleId, reason: `ArmorIQ policy "${held.policyName}" blocks ${held.tool}: ${text(verdict.message) ?? reason}` };
    }
    const delegationId = text(record(verdict.approval).delegationId) ?? memo?.delegationId;
    if (!delegationId) return hold(held, reason, "The approval request could not be filed (the backend returned no request id); retry later");
    if (delegationId !== memo?.delegationId) remember(shape, { delegationId, jwt: token, expiresAt: memo && token === memo.jwt ? memo.expiresAt : plan.expiresAt });
    log.info("approval requested for a held call", { tool: held.tool, delegationId });
    return hold(held, reason, `Approval request ${delegationId} is waiting for another member; retry after it is approved`);
  }
}
