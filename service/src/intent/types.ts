import type { Plan, Token } from "../core/types.ts";

export type Draft = Omit<Plan, "id">;

export interface Login {
  readonly backend: string;
  readonly apiKey: string;
  readonly userId: string;
}

export type CallResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly retryable: boolean; readonly reason: string; readonly relogin?: true };

export interface Minted {
  readonly planId: string;
  readonly token: Token;
}

export interface DelegateRequest {
  readonly delegatePublicKey: string;
  readonly subtreePath: string;
  readonly validitySeconds?: number;
  readonly targetAgent?: string;
}

export interface Delegation {
  readonly trustId: string | null;
  readonly subtreeRoot: string;
  readonly inclusionProofLength: number;
}

export interface IntentBackend {
  mint(login: Login, plan: Draft, contextId: string): Promise<CallResult<Minted>>;
  reanchor(login: Login, planId: string, plan: Draft, reason: string): Promise<CallResult<{ readonly trustId: string | null }>>;
  revoke(login: Login, planId: string, reason: string): Promise<CallResult<void>>;
  delegate(login: Login, planId: string, request: DelegateRequest): Promise<CallResult<Delegation>>;
}

export type PolicyEffect = "permit" | "forbid" | "require_approval";

export const AGENT_ID = "hermes";
export const CLIENT_ID = "armorhermes";
