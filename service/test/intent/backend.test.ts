import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createEdges } from "../../src/adapter/edge.ts";
import { createSdkBackend, toSdkPlan } from "../../src/intent/backend.ts";
import type { Draft, IntentBackend, Login } from "../../src/intent/types.ts";
import { edgeOver, TEST_CLIENT, type EdgeCall, type EdgeReply } from "../support/edge.ts";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const json = (value: unknown) => JSON.parse(JSON.stringify(value));
const jwtOf = (claims: unknown) => ["eyJhbGciOiJub25lIn0", Buffer.from(JSON.stringify(claims)).toString("base64url"), "sig"].join(".");

describe("the version 2 plan", () => {
  const draft = (steps: Draft["steps"]): Draft => ({ hash: "abc", goal: "g", revision: 1, registeredInMessage: "turn-1", steps });

  test("a built-in tool is named under hermes and an MCP tool under its pair; arguments are bound as stated", () => {
    const r = toSdkPlan(
      draft([
        { action: "Bash", tool: "terminal", params: { command: "ls", note: { free: null }, n: { deferred: "step 1" } } },
        { action: "mcp__my_svc__do_it", tool: "mcp__my_svc__do_it", pair: { mcp: "my.svc", tool: "do_it" }, params: { id: { lit: 7 } } },
      ]),
    );
    expect(json(r)).toEqual({
      ok: true,
      plan: {
        version: "2",
        goal: "g",
        steps: [
          { mcp: "hermes", tool: "terminal", arguments: { command: { lit: "ls" }, note: { free: null }, n: { deferred: "step 1" } } },
          { mcp: "my.svc", tool: "do_it", arguments: { id: { lit: 7 } } },
        ],
      },
    });
  });

  test("the plan carries no metadata and no source, which the server refuses as unknown keys", () => {
    const r = toSdkPlan(draft([{ action: "Bash", tool: "terminal", params: { command: "ls" } }]));
    expect(r.ok && Object.keys(r.plan).sort()).toEqual(["goal", "steps", "version"]);
  });

  test("a step with no arguments is refused with the SDK's problem text", () => {
    const r = toSdkPlan(draft([{ action: "Bash", tool: "terminal" }]));
    expect(r).toEqual({ ok: false, problems: [expect.stringContaining("Step 1 (terminal) states no arguments.")] });
  });
});

const DRAFT: Draft = { hash: "abc", goal: "g", revision: 1, registeredInMessage: "turn-1", steps: [{ action: "Bash", tool: "terminal", params: { command: "ls" } }] };
const inOneHour = () => new Date(Date.now() + 3_600_000).toISOString();

const mintBody = (over: Record<string, unknown> = {}) => ({
  success: true,
  jwt_token: "jwt-1",
  plan_id: "plan-A",
  plan_hash: "csrg-hash",
  expires_at: inOneHour(),
  policy_validation: { validated: true, denied_tools: ["web_extract"], held_tools: ["terminal"] },
  ...over,
});

const stops: (() => void)[] = [];
afterEach(() => stops.splice(0).forEach((stop) => stop()));

const keyOf = (call: EdgeCall) => call.headers.get("x-api-key");

// The intent backend over the SDK's real edge, with a local server standing for CSRG.
function over(answer: (call: EdgeCall) => EdgeReply | Promise<EdgeReply>) {
  const server = edgeOver(answer);
  stops.push(server.stop);
  const edge = createEdges(TEST_CLIENT, { proxyUrl: server.url, csrgUrl: server.url });
  const backend: IntentBackend = createSdkBackend({ edge });
  const login = (apiKey = "ak_test", userId = "user-1"): Login => ({ backend: server.url, apiKey, userId });
  const to = (path: string) => server.calls.filter((c) => c.path === path);
  return { backend, login, calls: server.calls, to, stop: server.stop };
}

describe("mint over the edge", () => {
  test("posts the plan the way the SDK does and reads the token, with held tools", async () => {
    const t = over(() => ({ body: mintBody() }));
    const r = await t.backend.mint(t.login(), DRAFT, "conv-1");
    expect(r).toEqual({
      ok: true,
      value: { planId: "plan-A", token: { status: "active", jwt: "jwt-1", expiresAt: expect.any(Number), deniedTools: new Set(["web_extract"]), heldTools: new Set(["terminal"]) } },
    });
    const [call] = t.to("/v1/tokens");
    expect(call?.method).toBe("POST");
    expect(call?.body).toEqual({
      user_id: "user-1",
      agent_id: "hermes",
      context_id: "conv-1",
      plan: { version: "2", goal: "g", steps: [{ mcp: "hermes", tool: "terminal", arguments: { command: { lit: "ls" } } }] },
      trigger: { turn: 0, request_sha256: sha256("g") },
      expires_in: 3600,
    });
    expect(keyOf(call!)).toBe("ak_test");
    expect(call?.headers.get("idempotency-key")).toMatch(/^[0-9a-f]{32}$/);
  });

  test("a login with no user id mints as the SDK's multi-user id, and no policy is sent", async () => {
    const t = over(() => ({ body: mintBody() }));
    await t.backend.mint(t.login("ak_test", ""), DRAFT, "conv-1");
    const body = t.to("/v1/tokens")[0]?.body as Record<string, unknown>;
    expect(body.user_id).toBe("__sdk_multiuser__");
    expect("policy" in body).toBe(false);
  });

  test("the draft's own trigger is sent, not the goal's", async () => {
    const trigger = { turn: 3, request_sha256: sha256("fix the bug") };
    const t = over(() => ({ body: mintBody() }));
    await t.backend.mint(t.login(), { ...DRAFT, trigger }, "conv-1");
    expect((t.to("/v1/tokens")[0]?.body as Record<string, unknown>).trigger).toEqual(trigger);
  });

  test("a plan the SDK refuses fails without a retry and sends nothing", async () => {
    const t = over(() => ({ body: mintBody() }));
    const r = await t.backend.mint(t.login(), { ...DRAFT, steps: [{ action: "Bash", tool: "terminal" }] }, "conv-1");
    expect(r).toEqual({ ok: false, retryable: false, reason: expect.stringContaining("Step 1 (terminal) states no arguments.") });
    expect(t.calls).toHaveLength(0);
  });

  test.each<[string, Record<string, unknown>, string]>([
    ["with a path", { error: "plan_format", path: "/steps/0/arguments/path", message: "must be lit" }, "ArmorIQ refused the plan at /steps/0/arguments/path: must be lit"],
    ["without a path", { error: "plan_format", path: "", message: "plan is empty" }, "ArmorIQ refused the plan: plan is empty"],
  ])("a 400 plan_format refusal %s is not retried and says where", async (_label, body, reason) => {
    const t = over(() => ({ status: 400, body }));
    expect(await t.backend.mint(t.login(), DRAFT, "c")).toEqual({ ok: false, retryable: false, reason });
    expect(t.to("/v1/tokens")).toHaveLength(1);
  });

  test("expires_at becomes milliseconds", async () => {
    const at = new Date(Date.now() + 1_800_000);
    const t = over(() => ({ body: mintBody({ expires_at: at.toISOString() }) }));
    const r = await t.backend.mint(t.login(), DRAFT, "c");
    expect(r.ok && r.value.token.status === "active" && r.value.token.expiresAt).toBe(at.getTime());
  });

  test("validated:false is no opinion: nothing is denied or held", async () => {
    const t = over(() => ({ body: mintBody({ policy_validation: { validated: false, denied_tools: ["terminal"], held_tools: ["read_file"] } }) }));
    const r = await t.backend.mint(t.login(), DRAFT, "c");
    expect(r.ok && r.value.token.status === "active" && [r.value.token.deniedTools.size, r.value.token.heldTools.size]).toEqual([0, 0]);
  });

  test("a 503 is retried once with the same idempotency key", async () => {
    let n = 0;
    const t = over(() => (++n === 1 ? { status: 503, body: { message: "down" } } : { body: mintBody() }));
    const r = await t.backend.mint(t.login(), DRAFT, "c");
    expect(r.ok).toBe(true);
    const keys = t.to("/v1/tokens").map((c) => c.headers.get("idempotency-key"));
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1] ?? "");
  });

  test("a network failure is retryable and tried twice", async () => {
    const t = over(() => ({ body: mintBody() }));
    t.stop();
    const r = await t.backend.mint(t.login(), DRAFT, "c");
    expect(r.ok === false && r.retryable).toBe(true);
    expect(t.calls).toHaveLength(0);
  });

  const refusedAs = (code: string) => ({ ok: true, value: { planId: "", token: { status: "refused", code } } });
  test.each<[string, EdgeReply, unknown, number]>([
    ["a 429 is retried, then a retryable failure", { status: 429, body: { message: "slow down" } }, { ok: false, retryable: true, reason: expect.stringContaining("429") }, 2],
    ["a 400 is not retried and carries the backend's message", { status: 400, body: { message: ["plan.steps is empty"] } }, { ok: false, retryable: false, reason: "HTTP 400: plan.steps is empty" }, 1],
    ["key_rejected refuses the plan as account_revoked", { status: 401, body: { code: "key_rejected" } }, refusedAs("account_revoked"), 1],
    ["any other 401 does not revoke the key and is retried", { status: 401, body: { message: "Unauthorized" } }, { ok: false, retryable: true, reason: expect.any(String) }, 2],
    ["a 402 refuses the plan as billing_blocked", { status: 402, body: {} }, refusedAs("billing_blocked"), 1],
    ["403 relogin_required asks for a new login", { status: 403, body: { error: "relogin_required", reason: "signed in elsewhere" } }, { ok: false, retryable: false, relogin: true, reason: "relogin_required" }, 1],
    ["403 client_outdated says how to update", { status: 403, body: { code: "client_outdated", update: "Upgrade armorhermes to 0.2" } }, { ok: false, retryable: false, reason: "Upgrade armorhermes to 0.2" }, 1],
    ["a 413 says the plan is too large", { status: 413, body: {} }, { ok: false, retryable: false, reason: expect.stringContaining("too large") }, 1],
  ])("%s", async (_label, reply, expected, attempts) => {
    const t = over(() => reply);
    expect(await t.backend.mint(t.login(), DRAFT, "c")).toEqual(expected as never);
    expect(t.to("/v1/tokens")).toHaveLength(attempts);
  });

  test("an answer that is not a clean success is an error and nothing is kept", async () => {
    const bad: Array<[string, Record<string, unknown>]> = [
      ["success false", mintBody({ success: false })],
      ["no jwt", mintBody({ jwt_token: undefined })],
      ["no plan id", mintBody({ plan_id: undefined })],
      ["unreadable expiry", mintBody({ expires_at: "soon" })],
      ["no expiry", mintBody({ expires_at: undefined })],
    ];
    for (const [name, body] of bad) {
      const t = over(() => ({ body }));
      const r = await t.backend.mint(t.login(), DRAFT, "c");
      expect([name, r]).toMatchObject([name, { ok: false, retryable: false }]);
      expect([name, (await t.backend.revoke(t.login(), "plan-A", "x")).ok]).toEqual([name, false]);
    }
  });
});

describe("trust calls over the edge", () => {
  const trustServer = (extra: (call: EdgeCall) => EdgeReply | undefined = () => undefined) =>
    over((call) => {
      const given = extra(call);
      if (given) return given;
      if (call.path === "/v1/tokens") return { body: mintBody() };
      // A re-anchor answers with an unsigned delta that holds the change and the trigger it was sent.
      const sent = (call.body as { trigger?: { turn: number; request_sha256: string } }).trigger;
      const delta = call.path === "/v1/trust/reanchor" && sent ? jwtOf({ change: { class: ["scope_grew"] }, trigger: { turn: sent.turn, req: sent.request_sha256 } }) : "d";
      return { body: { trustId: "trust-1", delta } };
    });

  test("revoke sends the minted token, the plan id, the reason and cascade, in one attempt", async () => {
    const t = trustServer();
    await t.backend.mint(t.login(), DRAFT, "c");
    expect(await t.backend.revoke(t.login(), "plan-A", "done")).toEqual({ ok: true, value: undefined });
    expect(t.to("/v1/trust/revoke").map((c) => c.body)).toEqual([{ token: "jwt-1", planId: "plan-A", reason: "done", cascade: true }]);
  });

  test("a revoke the backend refuses fails with its reason and is not resent", async () => {
    const t = trustServer((c) => (c.path === "/v1/trust/revoke" ? { status: 503, body: {} } : undefined));
    await t.backend.mint(t.login(), DRAFT, "c");
    expect(await t.backend.revoke(t.login(), "plan-A", "done")).toMatchObject({ ok: false, retryable: false });
    expect(t.to("/v1/trust/revoke")).toHaveLength(1);
  });

  test("a revoke the backend rejects names the reason", async () => {
    const t = trustServer((c) => (c.path === "/v1/trust/revoke" ? { status: 404, body: { reason: "plan_not_found" } } : undefined));
    await t.backend.mint(t.login(), DRAFT, "c");
    const r = await t.backend.revoke(t.login(), "plan-A", "done");
    expect(r).toEqual({ ok: false, retryable: false, reason: expect.stringContaining("plan_not_found") });
  });

  test("reanchor sends the token, the new plan, the trigger and the reason", async () => {
    const t = trustServer();
    await t.backend.mint(t.login(), DRAFT, "c");
    const trigger = { turn: 2, request_sha256: sha256("next") };
    const next: Draft = { ...DRAFT, hash: "def", revision: 2, trigger, steps: [{ action: "Write", tool: "write_file", params: { path: "a.ts" } }] };
    expect(await t.backend.reanchor(t.login(), "plan-A", next, "scope grew")).toEqual({ ok: true, value: { trustId: "trust-1" } });
    expect(t.to("/v1/trust/reanchor").map((c) => c.body)).toEqual([
      { token: "jwt-1", planId: "plan-A", newPlan: { version: "2", goal: "g", steps: [{ mcp: "hermes", tool: "write_file", arguments: { path: { lit: "a.ts" } } }] }, trigger, reason: "scope grew" },
    ]);
  });

  test("a reanchor with no trigger in the draft sends the goal's, and a delta without the trigger sent is a failure", async () => {
    const t = trustServer();
    await t.backend.mint(t.login(), DRAFT, "c");
    await t.backend.reanchor(t.login(), "plan-A", DRAFT, "again");
    expect((t.to("/v1/trust/reanchor")[0]?.body as Record<string, unknown>).trigger).toEqual({ turn: 0, request_sha256: sha256("g") });
    const wrong = trustServer((c) => (c.path === "/v1/trust/reanchor" ? { body: { trustId: "t", delta: jwtOf({ change: { class: ["x"] }, trigger: { turn: 9, req: "other" } }) } } : undefined));
    await wrong.backend.mint(wrong.login(), DRAFT, "c");
    expect(await wrong.backend.reanchor(wrong.login(), "plan-A", DRAFT, "again")).toMatchObject({ ok: false, reason: expect.stringContaining("trigger that was sent") });
  });

  test("a reanchor of a plan the SDK refuses sends nothing", async () => {
    const t = trustServer();
    await t.backend.mint(t.login(), DRAFT, "c");
    const r = await t.backend.reanchor(t.login(), "plan-A", { ...DRAFT, steps: [{ action: "Bash", tool: "terminal" }] }, "x");
    expect(r).toMatchObject({ ok: false, retryable: false, reason: expect.stringContaining("states no arguments") });
    expect(t.to("/v1/trust/reanchor")).toHaveLength(0);
  });

  test("delegate sends the token and the subtree, and returns the child token", async () => {
    const t = trustServer((c) => (c.path === "/v1/trust/delegate" ? { body: { trustId: "trust-9", delta: "d", jwt_token: "child-jwt" } } : undefined));
    await t.backend.mint(t.login(), DRAFT, "c");
    const r = await t.backend.delegate(t.login(), "plan-A", { subtreePath: "/steps/[0]", validitySeconds: 300, delegateAgentId: "child", delegateApiKeyId: "key-2" });
    expect(r).toEqual({ ok: true, value: { trustId: "trust-9", delegatedToken: "child-jwt" } });
    expect(t.to("/v1/trust/delegate").map((c) => c.body)).toEqual([
      { token: "jwt-1", planId: "plan-A", subtreePath: "/steps/[0]", validitySeconds: 300, delegateApiKeyId: "key-2", delegateAgentId: "child" },
    ]);
  });

  test("delegate without a child token in the answer returns null for it", async () => {
    const t = trustServer();
    await t.backend.mint(t.login(), DRAFT, "c");
    const r = await t.backend.delegate(t.login(), "plan-A", { subtreePath: "/0" });
    expect(r).toEqual({ ok: true, value: { trustId: "trust-1", delegatedToken: null } });
  });

  test("a plan whose token is not held fails and sends nothing", async () => {
    const t = trustServer();
    for (const r of [await t.backend.revoke(t.login(), "plan-X", "x"), await t.backend.reanchor(t.login(), "plan-X", DRAFT, "x"), await t.backend.delegate(t.login(), "plan-X", { subtreePath: "/0" })]) {
      expect(r).toMatchObject({ ok: false, reason: expect.stringContaining("register the plan again") });
    }
    expect(t.calls).toHaveLength(0);
  });
});

describe("tokens stay with the login that minted them", () => {
  const twoLogins = () =>
    over((call) => {
      if (call.path !== "/v1/tokens") return { body: { trustId: "t", delta: "d" } };
      const a = keyOf(call) === "ak_A";
      return { body: mintBody({ jwt_token: a ? "jwt-A" : "jwt-B", plan_id: a ? "plan-A" : "plan-B" }) };
    });

  test("each mint goes out with its own login's key", async () => {
    const t = twoLogins();
    await t.backend.mint(t.login("ak_A"), DRAFT, "c1");
    await t.backend.mint(t.login("ak_B"), DRAFT, "c2");
    expect(t.to("/v1/tokens").map(keyOf)).toEqual(["ak_A", "ak_B"]);
  });

  test("revoke, reanchor and delegate refuse a token another login minted, and send nothing", async () => {
    const t = twoLogins();
    await t.backend.mint(t.login("ak_A"), DRAFT, "c1");
    const before = t.calls.length;
    for (const r of [
      await t.backend.revoke(t.login("ak_B"), "plan-A", "x"),
      await t.backend.reanchor(t.login("ak_B"), "plan-A", DRAFT, "x"),
      await t.backend.delegate(t.login("ak_B"), "plan-A", { subtreePath: "/0" }),
    ]) {
      expect(r).toMatchObject({ ok: false, reason: expect.stringContaining("register the plan again") });
    }
    expect(t.calls).toHaveLength(before);
  });

  test("a login change revokes the old login's token with the old key, once, and keeps the current one", async () => {
    const t = twoLogins();
    await t.backend.mint(t.login("ak_A"), DRAFT, "c1");
    await t.backend.mint(t.login("ak_B"), DRAFT, "c2");
    await t.backend.revokeOtherLogins(t.login("ak_B"));
    await t.backend.revokeOtherLogins(t.login("ak_B"));
    const revokes = t.to("/v1/trust/revoke");
    expect(revokes.map((c) => [keyOf(c), c.body])).toEqual([["ak_A", { token: "jwt-A", planId: "plan-A", reason: "armorhermes:login-changed", cascade: true }]]);
    // The current login's token is still held and still works, and the old one is gone.
    expect((await t.backend.revoke(t.login("ak_B"), "plan-B", "done")).ok).toBe(true);
    expect((await t.backend.revoke(t.login("ak_A"), "plan-A", "late")).ok).toBe(false);
    expect(t.to("/v1/trust/revoke").map(keyOf)).toEqual(["ak_A", "ak_B"]);
  });

  test("with no current login every kept token is revoked", async () => {
    const t = twoLogins();
    await t.backend.mint(t.login("ak_A"), DRAFT, "c1");
    await t.backend.mint(t.login("ak_B"), DRAFT, "c2");
    await t.backend.revokeOtherLogins(null);
    expect(t.to("/v1/trust/revoke").map(keyOf).sort()).toEqual(["ak_A", "ak_B"]);
  });

  test("a token that has already expired is dropped without a request", async () => {
    const t = over((c) => (c.path === "/v1/tokens" ? { body: mintBody({ expires_at: new Date(Date.now() - 60_000).toISOString() }) } : { body: {} }));
    await t.backend.mint(t.login("ak_A"), DRAFT, "c1");
    await t.backend.revokeOtherLogins(t.login("ak_B"));
    expect(t.to("/v1/trust/revoke")).toHaveLength(0);
  });

  test("a revoke that fails never throws and the token is not sent again", async () => {
    const t = over((c) => (c.path === "/v1/tokens" ? { body: mintBody() } : { status: 500, body: { message: "boom ak_A jwt-1" } }));
    await t.backend.mint(t.login("ak_A"), DRAFT, "c1");
    await expect(t.backend.revokeOtherLogins(t.login("ak_B"))).resolves.toBeUndefined();
    await t.backend.revokeOtherLogins(t.login("ak_B"));
    expect(t.to("/v1/trust/revoke")).toHaveLength(1);
  });

  test("a server that cannot be reached does not make revokeOtherLogins throw", async () => {
    const t = over(() => ({ body: mintBody() }));
    await t.backend.mint(t.login("ak_A"), DRAFT, "c1");
    t.stop();
    await expect(t.backend.revokeOtherLogins(null)).resolves.toBeUndefined();
  });
});
