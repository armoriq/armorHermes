import { expect, test } from "bun:test";
import type { Login } from "../../src/daemon/auth.ts";
import { createHoldResolver, type SignedPlan } from "../../src/daemon/hold.ts";
import type { HeldCall } from "../../src/hermes/decide.ts";

const quiet = { info() {}, warn() {}, error() {} };
const login: Login = { backend: "https://backend.test", apiKey: "ak_1", userId: "u", orgId: "o", email: "dev@acme.test", deviceId: "d", deviceName: "n" };
const PLAN: SignedPlan = { planId: "8f0b2a8e-8f0b-4a8e-8f0b-2a8e8f0b2a8e", jwt: "h.p.s" };
const writeArgs = { path: "/ws/notes.txt", content: "spike" };

function held(args: Record<string, unknown> = writeArgs, tool = "write_file", mcp: HeldCall["mcp"] = null): HeldCall {
  return {
    conversationId: "c1",
    tool,
    mcp,
    args,
    policyName: "no-file-writes",
    ruleId: "v2:p1:write_file#0",
    reason: 'ArmorIQ policy "no-file-writes" requires approval for this call (rule write_file#0)',
  };
}

type Call = { url: string; method: string; headers: Record<string, string>; body: Record<string, unknown> | null };

function setup(answers: Record<string, (body: Record<string, unknown> | null) => [number, unknown]>, plan: SignedPlan | null = PLAN) {
  const calls: Call[] = [];
  const resolve = createHoldResolver({
    access: () => ({ login, client: "armorhermes/test" }),
    plan: () => plan,
    agentId: "hermes",
    builtinServer: "hermes",
    log: quiet,
    fetch: async (url, init) => {
      const body = typeof init.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null;
      calls.push({ url, method: init.method ?? "GET", headers: init.headers as Record<string, string>, body });
      const path = new URL(url).pathname;
      const answer = answers[path];
      if (!answer) throw new Error(`unexpected request ${path}`);
      const [status, data] = answer(body);
      return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
    },
  });
  return { resolve, calls, paths: () => calls.map((c) => `${c.method} ${new URL(c.url).pathname}`) };
}

const stillHeld = (): [number, unknown] => [200, { allowed: false, enforcementAction: "hold", reason: "approval_required", message: "needs approval" }];
const role = (): [number, unknown] => [200, { role: "org_member", limit: 0 }];

test("a held call is checked with the token's agent and plan, then files one approval request named in the reason", async () => {
  let filed = 0;
  const { resolve, calls, paths } = setup({
    "/iap/sdk/enforce": stillHeld,
    "/delegation/my-role": role,
    "/delegation/request": () => [201, { delegationId: `req-${++filed}`, status: "pending" }],
  });
  expect(await resolve(held())).toEqual({
    kind: "hold",
    ruleId: "v2:p1:write_file#0",
    reason: 'ArmorIQ policy "no-file-writes" holds write_file for approval (approval_required). Approval request req-1 is waiting for another member; retry after it is approved.',
  });
  expect(paths()).toEqual(["POST /iap/sdk/enforce", "GET /delegation/my-role", "POST /delegation/request"]);
  expect(calls[0]?.body).toEqual({ tool: "write_file", mcp: "hermes", arguments: writeArgs, intent_token: { jwt_token: "h.p.s", plan_id: PLAN.planId }, agent_id: "hermes", user_email: "dev@acme.test" });
  expect(calls[2]?.body).toEqual({ tool: "write_file", action: "execute", arguments: writeArgs, requesterEmail: "dev@acme.test", requesterRole: "org_member", requesterLimit: 0, domain: "hermes", planId: PLAN.planId, reason: "approval_required" });
  expect(calls[2]?.headers["X-User-Email"]).toBe("dev@acme.test");
  expect(await resolve(held())).toMatchObject({ kind: "hold", reason: expect.stringContaining("Approval request req-1 is waiting") });
  expect(filed).toBe(1);
});

test("the retry after approval is allowed, and the same call held later files a new request", async () => {
  let approved = false;
  let filed = 0;
  const { resolve } = setup({
    "/iap/sdk/enforce": () => (approved ? [200, { allowed: true, enforcementAction: "allow", reason: "approved_delegation" }] : stillHeld()),
    "/delegation/my-role": role,
    "/delegation/request": () => [201, { delegationId: `req-${++filed}` }],
  });
  expect(await resolve(held())).toMatchObject({ kind: "hold", reason: expect.stringContaining("req-1") });
  approved = true;
  expect(await resolve(held())).toEqual({ kind: "allow", stepIndex: null, paramMismatch: false });
  approved = false;
  expect(await resolve(held())).toMatchObject({ kind: "hold", reason: expect.stringContaining("req-2") });
});

test("a backend block denies with the backend's message", async () => {
  const { resolve, paths } = setup({
    "/iap/sdk/enforce": () => [200, { allowed: false, enforcementAction: "block", reason: "delegation_rejected", message: "Approval was rejected (delegation req-1)" }],
  });
  expect(await resolve(held())).toEqual({ kind: "deny", code: "policy_forbid", ruleId: "v2:p1:write_file#0", reason: 'ArmorIQ policy "no-file-writes" blocks write_file: Approval was rejected (delegation req-1)' });
  expect(paths()).toEqual(["POST /iap/sdk/enforce"]);
});

test("without a signed plan the call stays held and asks for the Hermes plan tool, with no backend call", async () => {
  const { resolve, calls } = setup({}, null);
  expect(await resolve(held())).toMatchObject({ kind: "hold", reason: expect.stringContaining("Call armoriq_register_intent_plan") });
  expect(calls).toEqual([]);
});

test("a failed check or filing keeps the call held", async () => {
  const down = setup({ "/iap/sdk/enforce": () => [503, { message: "down" }] });
  expect(await down.resolve(held())).toMatchObject({ kind: "hold", reason: expect.stringContaining("did not answer the approval check (HTTP 503)") });
  const refused = setup({ "/iap/sdk/enforce": stillHeld, "/delegation/my-role": role, "/delegation/request": () => [400, { message: "bad" }] });
  expect(await refused.resolve(held())).toMatchObject({ kind: "hold", reason: expect.stringContaining("could not be filed (HTTP 400)") });
});

test("an MCP call is scoped to its server and tool", async () => {
  const { resolve, calls } = setup({ "/iap/sdk/enforce": stillHeld, "/delegation/my-role": role, "/delegation/request": () => [201, { delegationId: "req-9" }] });
  await resolve(held({ title: "x" }, "mcp__github__create_issue", { server: "github", tool: "create_issue" }));
  expect(calls[0]?.body).toMatchObject({ tool: "create_issue", mcp: "github", arguments: { title: "x" } });
  expect(calls[2]?.body).toMatchObject({ tool: "create_issue", domain: "github", arguments: { title: "x" } });
});

test("MCP server review keeps holding until the backend confirms a workspace approval", async () => {
  let reason = "allowed";
  const { resolve } = setup({ "/iap/sdk/enforce": () => [200, { allowed: true, enforcementAction: "allow", reason }] });
  const target = { ...held({}, "mcp__team_notes__read_note", { server: "team_notes", tool: "read_note" }), ruleId: "v2:mcp_server.review_required", policyName: "MCP server review" };
  expect(await resolve(target)).toMatchObject({ kind: "hold" });
  reason = "approved_delegation";
  expect(await resolve(target)).toMatchObject({ kind: "allow" });
});

test("a policy hold is released only by an approved delegation (phase 2 review)", async () => {
  let reason = "allowed";
  const { resolve } = setup({ "/iap/sdk/enforce": () => [200, { allowed: true, enforcementAction: "allow", reason }] });
  expect(await resolve(held())).toMatchObject({ kind: "hold" });
  reason = "approved_delegation_conversation";
  expect(await resolve(held())).toMatchObject({ kind: "allow" });
});

test("two identical held calls at once file one request (phase 2 review)", async () => {
  let filed = 0;
  const { resolve } = setup({
    "/iap/sdk/enforce": stillHeld,
    "/delegation/my-role": role,
    "/delegation/request": () => [201, { delegationId: `req-${++filed}` }],
  });
  const [a, b] = await Promise.all([resolve(held()), resolve(held())]);
  expect(filed).toBe(1);
  expect([a, b].every((d) => d.kind === "hold" && d.reason.includes("req-1"))).toBe(true);
});

test("two identical held calls at once share one approval check (phase 2 review, round 2)", async () => {
  let checks = 0;
  const { resolve } = setup({ "/iap/sdk/enforce": () => (checks++, [200, { allowed: true, enforcementAction: "allow", reason: "approved_delegation" }]) });
  const [a, b] = await Promise.all([resolve(held()), resolve(held())]);
  expect(checks).toBe(1);
  expect(a.kind).toBe("allow");
  expect(b).toMatchObject({ kind: "hold", reason: expect.stringContaining("used by a parallel call") });
});
