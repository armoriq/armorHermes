import { expect, test } from "bun:test";
import type { Plan, SessionID, Token } from "../../src/core/types.ts";
import { createSessionStore } from "../../src/hermes/sessions.ts";

const plan = (id: string): Plan => ({ id, hash: "h", goal: "g", steps: [], revision: 1, registeredInMessage: "m" });
const active: Token = { status: "active", jwt: "a.b.c", expiresAt: Date.now() + 60_000, deniedTools: new Set(), heldTools: new Set() };
const a = "a" as SessionID;
const b = "b" as SessionID;
const c = "c" as SessionID;

test("clearSigned drops the plan, token and step cursor of every session with a signed plan", () => {
  const sessions = createSessionStore();
  sessions.setPlan(a, plan("plan-a"), active);
  sessions.advance(a, 2);
  sessions.setPlan(b, plan("plan-b"), active);
  sessions.clearSigned();
  for (const id of [a, b]) expect(sessions.pair(id).root).toMatchObject({ plan: null, token: null, stepCursor: 0 });
});

test("a plan recorded locally while signed out goes too, since no sign-in may inherit it", () => {
  const sessions = createSessionStore();
  sessions.setPlan(a, plan(""), null);
  sessions.clearSigned();
  expect(sessions.pair(a).root).toMatchObject({ plan: null, token: null });
});

test("a refused token goes with the login that was refused", () => {
  const sessions = createSessionStore();
  sessions.setToken(a, { status: "refused", code: "account_revoked" });
  sessions.clearSigned();
  expect(sessions.pair(a).root.token).toBeNull();
});

test("a session with no plan or token keeps its other state, and the links stay", () => {
  const sessions = createSessionStore();
  sessions.noteRevision(c, "turn-1");
  sessions.link("sess-1", c);
  sessions.clearSigned();
  expect(sessions.revisionsIn(c, "turn-1")).toBe(1);
  expect(sessions.conversationOf("sess-1")).toBe(c);
});
