import type { Plan, Session, SessionID, Token } from "../core/types.ts";
import type { SessionPair } from "./decide.ts";

const MAX_SESSIONS = 4096;

export interface SessionStore {
  pair(id: SessionID): SessionPair;
  setPlan(id: SessionID, plan: Plan, token: Token | null): void;
  setToken(id: SessionID, token: Token): void;
  clearPlan(id: SessionID): void;
  // Drops every plan and token, the ones signed under a login that is gone and the ones recorded
  // locally while signed out, which no sign-in may inherit.
  clearSigned(): void;
  revisionsIn(id: SessionID, turn: string): number;
  noteRevision(id: SessionID, turn: string): void;
  advance(id: SessionID, stepIndex: number): void;
  link(sessionId: string, conversationId: SessionID): void;
  conversationOf(id: string): string;
  // The user turn Hermes reported for a session (pre_llm_call), numbered from 1; the trigger needs the request hash.
  noteTurn(sessionId: string, turnId: string, requestSha256: string | null): void;
  turnOf(sessionId: string): { id: string; trigger: { turn: number; request_sha256: string } | null } | null;
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

const fresh = (id: SessionID): Session => ({ id, parentId: null, mode: "enforce", plan: null, token: null, stepCursor: 0, revisionsThisMessage: 0, currentMessageId: null });

export function createSessionStore(): SessionStore {
  const sessions = new Map<SessionID, Session>();
  // By conversation and turn: a sub-agent has its own turn id, and alternating must not restart a count.
  const revisions = new Map<string, number>();
  const conversations = new Map<string, SessionID>();
  const turns = new Map<string, { id: string; turn: number; hash: string | null }>();
  const get = (id: SessionID): Session => sessions.get(id) ?? fresh(id);
  const put = (session: Session): void => {
    sessions.delete(session.id);
    sessions.set(session.id, session);
    if (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value!);
  };
  return {
    pair(id) {
      const session = get(id);
      return { session, root: session };
    },
    setPlan: (id, plan, token) => put({ ...get(id), plan, token, stepCursor: 0 }),
    setToken: (id, token) => put({ ...get(id), token }),
    clearPlan: (id) => put({ ...get(id), plan: null, token: null, stepCursor: 0 }),
    clearSigned() {
      for (const [id, session] of sessions) if (session.plan !== null || session.token !== null) sessions.set(id, { ...session, plan: null, token: null, stepCursor: 0 });
    },
    revisionsIn: (id, turn) => revisions.get(JSON.stringify([id, turn])) ?? 0,
    link(sessionId, conversationId) {
      if (!sessionId || sessionId === conversationId) return;
      conversations.delete(sessionId);
      conversations.set(sessionId, conversationId);
      if (conversations.size > MAX_SESSIONS) conversations.delete(conversations.keys().next().value!);
    },
    conversationOf: (id) => conversations.get(id) ?? id,
    noteTurn(sessionId, turnId, requestSha256) {
      const prev = turns.get(sessionId);
      const same = prev?.id === turnId;
      const hash = requestSha256 !== null && SHA256_HEX.test(requestSha256) ? requestSha256 : same ? prev.hash : null;
      turns.delete(sessionId);
      turns.set(sessionId, { id: turnId, turn: prev === undefined ? 1 : same ? prev.turn : prev.turn + 1, hash });
      if (turns.size > MAX_SESSIONS) turns.delete(turns.keys().next().value!);
    },
    turnOf(sessionId) {
      const t = turns.get(sessionId);
      return t ? { id: t.id, trigger: t.hash === null ? null : { turn: t.turn, request_sha256: t.hash } } : null;
    },
    advance(id, stepIndex) {
      const session = get(id);
      if (session.plan && stepIndex + 1 > session.stepCursor) put({ ...session, stepCursor: stepIndex + 1 });
    },
    noteRevision(id, turn) {
      const key = JSON.stringify([id, turn]);
      const count = (revisions.get(key) ?? 0) + 1;
      revisions.delete(key);
      revisions.set(key, count);
      if (revisions.size > MAX_SESSIONS) revisions.delete(revisions.keys().next().value!);
    },
  };
}
