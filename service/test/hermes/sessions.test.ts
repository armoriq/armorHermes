import { describe, expect, test } from "bun:test";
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

test("each turn of a conversation keeps its own revision count", () => {
  const sessions = createSessionStore();
  for (const turn of ["root", "child", "root"]) sessions.noteRevision(a, turn);
  expect([sessions.revisionsIn(a, "root"), sessions.revisionsIn(a, "child"), sessions.revisionsIn(b, "root")]).toEqual([2, 1, 0]);
});

test("a session with no plan or token keeps its other state, and the links stay", () => {
  const sessions = createSessionStore();
  sessions.noteRevision(c, "turn-1");
  sessions.link("sess-1", c);
  sessions.clearSigned();
  expect(sessions.revisionsIn(c, "turn-1")).toBe(1);
  expect(sessions.conversationOf("sess-1")).toBe(c);
});

describe("noteTurn and turnOf", () => {
  const hash = "0f".repeat(32);
  test("the turn number starts at 1, rises when the turn id changes, and not on a repeat", () => {
    const store = createSessionStore();
    expect(store.turnOf("s")).toBeNull();
    store.noteTurn("s", "t1", hash);
    store.noteTurn("s", "t1", hash);
    expect(store.turnOf("s")).toEqual({ id: "t1", trigger: { turn: 1, request_sha256: hash } });
    store.noteTurn("s", "t2", "1a".repeat(32));
    expect(store.turnOf("s")).toEqual({ id: "t2", trigger: { turn: 2, request_sha256: "1a".repeat(32) } });
  });

  test.each([["short"], ["AB".repeat(32)], ["zz".repeat(32)], [null]])("a hash that is not 64 lowercase hex (%p) gives no trigger", (bad) => {
    const store = createSessionStore();
    store.noteTurn("s", "t1", bad);
    expect(store.turnOf("s")).toEqual({ id: "t1", trigger: null });
  });

  test("a repeat of the same turn without a hash keeps the hash, a new turn without one does not", () => {
    const store = createSessionStore();
    store.noteTurn("s", "t1", hash);
    store.noteTurn("s", "t1", null);
    expect(store.turnOf("s")?.trigger).toEqual({ turn: 1, request_sha256: hash });
    store.noteTurn("s", "t2", null);
    expect(store.turnOf("s")).toEqual({ id: "t2", trigger: null });
  });

  test("sessions are kept apart and bounded", () => {
    const store = createSessionStore();
    store.noteTurn("a", "t1", hash);
    store.noteTurn("b", "t9", hash);
    expect(store.turnOf("a")?.id).toBe("t1");
    for (let i = 0; i < 4100; i++) store.noteTurn(`x${i}`, "t", null);
    expect(store.turnOf("a")).toBeNull();
    expect(store.turnOf("x4099")).not.toBeNull();
  });
});
