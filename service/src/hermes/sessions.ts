import type { Plan, Session, SessionID, Token } from "../core/types.ts";
import type { SessionPair } from "./decide.ts";

const MAX_SESSIONS = 4096;

export interface SessionStore {
  pair(id: SessionID): SessionPair;
  setPlan(id: SessionID, plan: Plan, token: Token | null): void;
  setToken(id: SessionID, token: Token): void;
  clearPlan(id: SessionID): void;
  revisionsIn(id: SessionID, turn: string): number;
  noteRevision(id: SessionID, turn: string): void;
}

const fresh = (id: SessionID): Session => ({ id, parentId: null, mode: "enforce", plan: null, token: null, stepCursor: 0, revisionsThisMessage: 0, currentMessageId: null });

export function createSessionStore(): SessionStore {
  const sessions = new Map<SessionID, Session>();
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
    revisionsIn: (id, turn) => (get(id).currentMessageId === turn ? get(id).revisionsThisMessage : 0),
    noteRevision(id, turn) {
      const session = get(id);
      put({ ...session, currentMessageId: turn, revisionsThisMessage: session.currentMessageId === turn ? session.revisionsThisMessage + 1 : 1 });
    },
  };
}
