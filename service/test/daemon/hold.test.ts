import { afterEach, expect, test } from "bun:test";
import { createHoldResolver, type SignedPlan } from "../../src/daemon/hold.ts";
import type { HeldCall } from "../../src/hermes/decide.ts";
import { accessOver } from "../support/access.ts";
import type { EdgeCall, EdgeReply } from "../support/edge.ts";

const quiet = { info() {}, warn() {}, error() {} };
const PLAN: SignedPlan = { planId: "8f0b2a8e-8f0b-4a8e-8f0b-2a8e8f0b2a8e", jwt: "h.p.s", expiresAt: Date.now() + 600_000 };
const writeArgs = { path: "/ws/notes.txt", content: "note" };
const stops: (() => void)[] = [];
afterEach(() => stops.splice(0).forEach((stop) => stop()));

function held(args: Record<string, unknown> = writeArgs, tool = "write_file", mcp: HeldCall["mcp"] = null, conversationId = "c1"): HeldCall {
  return {
    conversationId,
    tool,
    mcp,
    args,
    policyName: "no-file-writes",
    ruleId: "v2:p1:write_file#0",
    reason: 'ArmorIQ policy "no-file-writes" requires approval for this call (rule write_file#0)',
  };
}

type Answer = (body: Record<string, unknown>, call: EdgeCall) => EdgeReply;

function setup(answer: Answer, plan: () => SignedPlan | null = () => PLAN, now?: () => number) {
  const backend = accessOver((call) => (call.path === "/v1/check" ? answer(call.body as Record<string, unknown>, call) : { status: 404, body: { message: `unexpected ${call.path}` } }));
  stops.push(backend.stop);
  const resolve = createHoldResolver({ access: backend.access, plan, agentId: "hermes", builtinServer: "hermes", log: quiet, ...(now ? { now } : {}) });
  const bodies = () => backend.calls.map((c) => c.body as Record<string, unknown>);
  return { resolve, calls: backend.calls, bodies };
}

const stillHeld = (id: string | null = "req-1"): EdgeReply => ({
  body: { allowed: false, enforcementAction: "hold", reason: "approval_required", message: "needs approval", ...(id ? { approval: { delegationId: id } } : {}) },
});
const REJECTED: EdgeReply = { body: { allowed: false, enforcementAction: "block", reason: "delegation_rejected", message: "Approval was rejected (delegation req-1)" } };
const approved = (reason = "approved_delegation"): EdgeReply => ({ body: { allowed: true, enforcementAction: "allow", reason } });

// A backend that files a request on first sight of a call and recognises the id on the retry.
function filing(): { answer: Answer; filed: () => number } {
  let filed = 0;
  return { filed: () => filed, answer: (body) => stillHeld(typeof body.delegation_id === "string" ? body.delegation_id : `req-${++filed}`) };
}

test("a held call is checked once with the token, agent and session, and the backend's request id is named in the reason", async () => {
  const desk = filing();
  const { resolve, calls, bodies } = setup(desk.answer);
  expect(await resolve(held())).toEqual({
    kind: "hold",
    ruleId: "v2:p1:write_file#0",
    reason: 'ArmorIQ policy "no-file-writes" holds write_file for approval (approval_required). Approval request req-1 is waiting for another member; retry after it is approved.',
  });
  expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["POST /v1/check"]);
  expect(bodies()[0]).toEqual({ token: "h.p.s", mcp: "hermes", tool: "write_file", arguments: writeArgs, session_id: "c1", agent_id: "hermes", user_email: "dev@acme.test" });
  expect(calls[0]?.headers.get("x-armoriq-transport")).toStartWith("sdk/");
});

test("the retry names the request it was filed under and files no second", async () => {
  const desk = filing();
  const { resolve, bodies } = setup(desk.answer);
  await resolve(held());
  expect(await resolve(held())).toMatchObject({ kind: "hold", reason: expect.stringContaining("Approval request req-1 is waiting") });
  expect(desk.filed()).toBe(1);
  expect(bodies()[0]).not.toHaveProperty("delegation_id");
  expect(bodies()[1]).toMatchObject({ delegation_id: "req-1", token: "h.p.s" });
});

test("the retry after approval is allowed, and the same call held later files a new request", async () => {
  let approvedNow = false;
  const desk = filing();
  const { resolve, bodies } = setup((body, call) => (approvedNow ? approved() : desk.answer(body, call)));
  expect(await resolve(held())).toMatchObject({ kind: "hold", reason: expect.stringContaining("req-1") });
  approvedNow = true;
  expect(await resolve(held())).toEqual({ kind: "allow", stepIndex: null, paramMismatch: false });
  approvedNow = false;
  expect(await resolve(held())).toMatchObject({ kind: "hold", reason: expect.stringContaining("req-2") });
  expect(bodies()[1]).toMatchObject({ delegation_id: "req-1" });
  expect(bodies()[2]).not.toHaveProperty("delegation_id");
});

test("a refused request does not stick: the next call is filed afresh", async () => {
  let refused = false;
  const desk = filing();
  const { resolve, bodies } = setup((body, call) => (refused ? REJECTED : desk.answer(body, call)));
  await resolve(held());
  refused = true;
  expect(await resolve(held())).toEqual({ kind: "deny", code: "policy_forbid", ruleId: "v2:p1:write_file#0", reason: 'ArmorIQ policy "no-file-writes" blocks write_file: Approval was rejected (delegation req-1)' });
  refused = false;
  expect(await resolve(held())).toMatchObject({ kind: "hold", reason: expect.stringContaining("req-2") });
  expect(bodies()[1]).toMatchObject({ delegation_id: "req-1" });
  expect(bodies()[2]).not.toHaveProperty("delegation_id");
});

test("a plan registered again between filing and retry does not lose the request or its token", async () => {
  const desk = filing();
  let plan: SignedPlan = PLAN;
  const { resolve, bodies } = setup(desk.answer, () => plan);
  await resolve(held());
  plan = { planId: "another-plan", jwt: "n.e.w", expiresAt: Date.now() + 600_000 };
  await resolve(held());
  expect(desk.filed()).toBe(1);
  expect(bodies()[1]).toMatchObject({ token: "h.p.s", delegation_id: "req-1" });
});

const block = (reason: string): EdgeReply => ({ body: { allowed: false, enforcementAction: "block", reason } });
test.each<[string, EdgeReply, boolean]>([
  ["a 401", { status: 401, body: {} }, true],
  ["a 403", { status: 403, body: {} }, true],
  ["token_revoked", block("token_revoked"), true],
  ["token_expired", block("token_expired"), true],
  ["a rejected key", { status: 401, body: { code: "key_rejected" } }, false],
])("%s for the token of a replaced plan is checked again at most once", async (_label, reply, again) => {
  let gone = false;
  let plan = PLAN;
  const desk = filing();
  const { resolve, bodies } = setup((body, call) => (gone ? reply : desk.answer(body, call)), () => plan);
  await resolve(held());
  gone = true;
  plan = { ...PLAN, jwt: "n.e.w" };
  await resolve(held());
  expect(bodies().slice(1).map((b) => b.token)).toEqual(again ? ["h.p.s", "n.e.w"] : ["h.p.s"]);
  if (again) expect(bodies()[2]).not.toHaveProperty("delegation_id");
});

test("once the token it was filed under has expired, the retry sends the current token with the request id", async () => {
  const desk = filing();
  let clock = 1_000;
  let plan: SignedPlan = { ...PLAN, expiresAt: 2_000 };
  const { resolve, bodies } = setup(desk.answer, () => plan, () => clock);
  await resolve(held());
  clock = 2_000;
  plan = { planId: "another-plan", jwt: "n.e.w", expiresAt: 900_000 };
  await resolve(held());
  expect(bodies()[1]).toMatchObject({ token: "n.e.w", delegation_id: "req-1" });
});

test("a call is remembered by conversation, server, tool and arguments, not shared across them", async () => {
  const desk = filing();
  const { resolve, bodies } = setup(desk.answer);
  await resolve(held());
  await resolve(held({ ...writeArgs, content: "other" }));
  await resolve(held(writeArgs, "write_file", null, "c2"));
  expect(desk.filed()).toBe(3);
  expect(bodies().every((b) => b.delegation_id === undefined)).toBe(true);
});

test("the memory is bounded: the oldest filed call is forgotten", async () => {
  const desk = filing();
  const { resolve, bodies } = setup(desk.answer);
  for (let i = 0; i < 1025; i++) await resolve(held({ n: i }));
  await resolve(held({ n: 0 }));
  await resolve(held({ n: 1024 }));
  expect(bodies()[1025]).not.toHaveProperty("delegation_id");
  expect(bodies()[1026]).toHaveProperty("delegation_id");
});

test("a backend block denies with the backend's message", async () => {
  const { resolve, calls } = setup(() => REJECTED);
  expect(await resolve(held())).toEqual({ kind: "deny", code: "policy_forbid", ruleId: "v2:p1:write_file#0", reason: 'ArmorIQ policy "no-file-writes" blocks write_file: Approval was rejected (delegation req-1)' });
  expect(calls).toHaveLength(1);
});

test("without a signed plan the call stays held and asks for the Hermes plan tool, with no backend call", async () => {
  const { resolve, calls } = setup(() => stillHeld(), () => null);
  expect(await resolve(held())).toMatchObject({ kind: "hold", reason: expect.stringContaining("Call armoriq_register_intent_plan") });
  expect(calls).toEqual([]);
});

test("a failed check keeps the call held", async () => {
  const down = setup(() => ({ status: 503, body: { message: "down" } }));
  expect(await down.resolve(held())).toMatchObject({ kind: "hold", reason: expect.stringContaining("did not answer the approval check (HTTP 503)") });
  const refused = setup(() => ({ status: 403, body: { error: "relogin_required", reason: "key replaced" } }));
  expect(await refused.resolve(held())).toMatchObject({ kind: "hold", reason: expect.stringContaining("did not answer the approval check (HTTP 403)") });
});

test("a failed check keeps the request it was filed under", async () => {
  let down = false;
  const desk = filing();
  const { resolve, bodies } = setup((body, call) => (down ? { status: 503, body: {} } : desk.answer(body, call)));
  await resolve(held());
  down = true;
  await resolve(held());
  down = false;
  await resolve(held());
  expect(desk.filed()).toBe(1);
  expect(bodies()[2]).toMatchObject({ delegation_id: "req-1" });
});

test.each<[string, EdgeReply, string]>([
  ["a 429 says to retry later", { status: 429, body: {}, headers: { "Retry-After": "5" } }, "rate limiting approval checks; retry later"],
  ["a hold with no request id says it could not be filed", stillHeld(null), "could not be filed (the backend returned no request id); retry later"],
  ["no enforcementAction is not recognised", { body: { allowed: false, reason: "mystery" } }, "not recognised; retry later"],
  ["an unknown enforcementAction is not recognised", { body: { allowed: false, enforcementAction: "shrug", reason: "mystery" } }, "not recognised; retry later"],
  ["an empty answer is not recognised", { body: {} }, "not recognised; retry later"],
])("the call stays held: %s", async (_label, reply, reason) => {
  expect(await setup(() => reply).resolve(held())).toMatchObject({ kind: "hold", reason: expect.stringContaining(reason) });
});

test("an allow action without allowed:true denies", async () => {
  expect(await setup(() => ({ body: { allowed: false, enforcementAction: "allow", reason: "x" } })).resolve(held())).toMatchObject({ kind: "deny" });
});

test("an MCP call is scoped to its server and tool", async () => {
  const { resolve, bodies } = setup(() => stillHeld("req-9"));
  await resolve(held({ title: "x" }, "mcp__github__create_issue", { server: "github", tool: "create_issue" }));
  expect(bodies()[0]).toMatchObject({ tool: "create_issue", mcp: "github", arguments: { title: "x" } });
});

test("MCP server review keeps holding until the backend confirms a workspace approval", async () => {
  let reason = "allowed";
  const { resolve } = setup(() => approved(reason));
  const target = { ...held({}, "mcp__team_notes__read_note", { server: "team_notes", tool: "read_note" }), ruleId: "v2:mcp_server.review_required", policyName: "MCP server review" };
  expect(await resolve(target)).toMatchObject({ kind: "hold" });
  reason = "approved_delegation";
  expect(await resolve(target)).toMatchObject({ kind: "allow" });
});

test("a policy hold is released only by an approved delegation", async () => {
  let reason = "allowed";
  const { resolve } = setup(() => approved(reason));
  expect(await resolve(held())).toMatchObject({ kind: "hold" });
  reason = "approved_delegation_conversation";
  expect(await resolve(held())).toMatchObject({ kind: "allow" });
});

test("two identical held calls at once send one check and file one request", async () => {
  const desk = filing();
  const { resolve, calls } = setup(desk.answer);
  const [a, b] = await Promise.all([resolve(held()), resolve(held())]);
  expect(calls).toHaveLength(1);
  expect(desk.filed()).toBe(1);
  expect([a, b].every((d) => d.kind === "hold" && d.reason.includes("req-1"))).toBe(true);
});

test("two identical held calls at once share one approval check", async () => {
  const { resolve, calls } = setup(() => approved());
  const [a, b] = await Promise.all([resolve(held()), resolve(held())]);
  expect(calls).toHaveLength(1);
  expect(a.kind).toBe("allow");
  expect(b).toMatchObject({ kind: "hold", reason: expect.stringContaining("used by a parallel call") });
});

test("a request filed under one login is never sent with another login's key", async () => {
  const desk = filing();
  const a = accessOver((call) => (call.path === "/v1/check" ? desk.answer(call.body as Record<string, unknown>, call) : { status: 404, body: {} }), "ak_A");
  stops.push(a.stop);
  let key = "ak_A";
  const b = accessOver((call) => (call.path === "/v1/check" ? desk.answer(call.body as Record<string, unknown>, call) : { status: 404, body: {} }), "ak_B");
  stops.push(b.stop);
  let plan: SignedPlan = PLAN;
  const resolve = createHoldResolver({ access: () => (key === "ak_A" ? a.access() : b.access()), plan: () => plan, agentId: "hermes", builtinServer: "hermes", log: quiet });
  await resolve(held());
  key = "ak_B";
  plan = { planId: "plan-b", jwt: "b.b.b", expiresAt: Date.now() + 600_000 };
  await resolve(held());
  const onB = b.calls.map((c) => c.body as Record<string, unknown>);
  expect(onB).toHaveLength(1);
  expect(onB[0]).toMatchObject({ token: "b.b.b" });
  expect(onB[0]).not.toHaveProperty("delegation_id");
});

// The plan check at /v1/check is not a policy: a held call it blocks for the plan is drift the model can fix.
test.each([
  ["tool_not_in_plan", "terminal is not in the plan"],
  ["argument_mismatch", "command differs from the plan"],
  ["argument_missing", "command is not in the call"],
  ["argument_not_in_plan", "workdir is not in the plan"],
])("a block for %s is intent drift, with the server's message and the way to fix it", async (reason, message) => {
  let blocked = true;
  const desk = filing();
  const { resolve } = setup((body, call) => (blocked ? { body: { allowed: false, enforcementAction: "block", reason, message } } : desk.answer(body, call)));
  expect(await resolve(held())).toEqual({
    kind: "deny",
    code: "intent_drift",
    ruleId: "v2:p1:write_file#0",
    reason: `the held call write_file does not match the registered plan (${message}). Call armoriq_register_intent_plan with this call's exact arguments and a reason, then retry.`,
  });
  // The answer is final: a later hold of the same call files a new request, not the old one.
  blocked = false;
  expect(await resolve(held())).toMatchObject({ kind: "hold", reason: expect.stringContaining("req-1") });
});

test("a block with a reason that is not about the plan stays a policy block", async () => {
  const { resolve } = setup(() => ({ body: { allowed: false, enforcementAction: "block", reason: "policy_blocked", message: "no" } }));
  expect(await resolve(held())).toMatchObject({ kind: "deny", code: "policy_forbid" });
});
