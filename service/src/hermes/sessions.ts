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
}

const fresh = (id: SessionID): Session => ({ id, parentId: null, mode: "enforce", plan: null, token: null, stepCursor: 0, revisionsThisMessage: 0, currentMessageId: null });

export function createSessionStore(): SessionStore {
  const sessions = new Map<SessionID, Session>();
  const conversations = new Map<string, SessionID>();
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
    revisionsIn: (id, turn) => (get(id).currentMessageId === turn ? get(id).revisionsThisMessage : 0),
    link(sessionId, conversationId) {
      if (!sessionId || sessionId === conversationId) return;
      conversations.delete(sessionId);
      conversations.set(sessionId, conversationId);
      if (conversations.size > MAX_SESSIONS) conversations.delete(conversations.keys().next().value!);
    },
    conversationOf: (id) => conversations.get(id) ?? id,
    advance(id, stepIndex) {
      const session = get(id);
      if (session.plan && stepIndex + 1 > session.stepCursor) put({ ...session, stepCursor: stepIndex + 1 });
    },
    noteRevision(id, turn) {
      const session = get(id);
      put({ ...session, currentMessageId: turn, revisionsThisMessage: session.currentMessageId === turn ? session.revisionsThisMessage + 1 : 1 });
    },
  };
}
