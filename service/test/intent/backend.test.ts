import { describe, expect, test } from "bun:test";
import { createEdges } from "../../src/adapter/edge.ts";
import { createSdkBackend, toSdkPlan } from "../../src/intent/backend.ts";
import { compileMintPolicy } from "../../src/intent/mint-policy.ts";
import type { Draft, IntentBackend, Login } from "../../src/intent/types.ts";
import { edgeOver, TEST_CLIENT, type EdgeCall, type EdgeReply } from "../support/edge.ts";

describe("mint payload pieces", () => {
  test("plan steps carry mcp hermes and the registered source", () => {
    expect(
      toSdkPlan({ hash: "abc", goal: "g", revision: 1, registeredInMessage: "turn-1", steps: [{ action: "Bash", tool: "terminal", params: { command: "ls" } }] }),
    ).toEqual({
      goal: "g",
      steps: [{ action: "terminal", tool: "terminal", mcp: "hermes", description: "Bash", metadata: { inputs: { command: "ls" } } }],
      metadata: { goal: "g", source: "hermes-registered", plan_hash: "abc" },
    });
  });

  test("the local policy compiles as the other ArmorIQ plugins send it", () => {
    const statements = [
      { id: "a", effect: "forbid" as const, action: { eq: "terminal" } },
      { id: "b", effect: "permit" as const, action: { in: ["read_file", "write_file"] } },
      { id: "c", effect: "require_approval" as const, action: {} },
    ];
    expect(compileMintPolicy({ schemaVersion: "armor.policy.v1", statements }, "ph")).toEqual({
      allow: ["*"],
      deny: [],
      allowed_tools: ["read_file", "write_file", "*"],
      denied_tools: ["terminal"],
      statements,
      metadata: { source: "armorhermes", schemaVersion: "armor.policy.v1", policyHash: "ph" },
    });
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

const keyOf = (call: EdgeCall) => call.headers.get("x-api-key");

// The intent backend over the SDK's real edge, with a local server standing for CSRG.
function over(answer: (call: EdgeCall) => EdgeReply | Promise<EdgeReply>, mintPolicy: () => Record<string, unknown> | undefined = () => undefined) {
  const server = edgeOver(answer);
  const edge = createEdges(TEST_CLIENT, { proxyUrl: server.url, csrgUrl: server.url });
  const backend: IntentBackend = createSdkBackend({ edge, mintPolicy });
  const login = (apiKey = "ak_test", userId = "user-1"): Login => ({ backend: server.url, apiKey, userId });
  const to = (path: string) => server.calls.filter((c) => c.path === path);
  return { backend, login, calls: server.calls, to, stop: server.stop };
}

describe("mint over the edge", () => {
  test("posts the plan the way the SDK does and reads the token, with held tools", async () => {
    const policy = { allow: ["*"] };
    const t = over(() => ({ body: mintBody() }), () => policy);
    const r = await t.backend.mint(t.login(), DRAFT, "conv-1");
    t.stop();
    expect(r).toEqual({
      ok: true,
      value: { planId: "plan-A", token: { status: "active", jwt: "jwt-1", expiresAt: expect.any(Number), deniedTools: new Set(["web_extract"]), heldTools: new Set(["terminal"]) } },
    });
    const [call] = t.to("/v1/tokens");
    expect(call?.method).toBe("POST");
    expect(call?.body).toEqual({ user_id: "user-1", agent_id: "hermes", context_id: "conv-1", plan: toSdkPlan(DRAFT), policy, expires_in: 3600 });
    expect(keyOf(call!)).toBe("ak_test");
    expect(call?.headers.get("idempotency-key")).toMatch(/^[0-9a-f]{32}$/);
  });

  test("a login with no user id mints as the SDK's multi-user id, and no policy leaves the field out", async () => {
    const t = over(() => ({ body: mintBody() }));
    await t.backend.mint(t.login("ak_test", ""), DRAFT, "conv-1");
    t.stop();
    const body = t.to("/v1/tokens")[0]?.body as Record<string, unknown>;
    expect(body.user_id).toBe("__sdk_multiuser__");
    expect("policy" in body).toBe(false);
  });

  test("expires_at becomes milliseconds", async () => {
    const at = new Date(Date.now() + 1_800_000);
    const t = over(() => ({ body: mintBody({ expires_at: at.toISOString() }) }));
    const r = await t.backend.mint(t.login(), DRAFT, "c");
    t.stop();
    expect(r.ok && r.value.token.status === "active" && r.value.token.expiresAt).toBe(at.getTime());
  });

  test("validated:false is no opinion: nothing is denied or held", async () => {
    const t = over(() => ({ body: mintBody({ policy_validation: { validated: false, denied_tools: ["terminal"], held_tools: ["read_file"] } }) }));
    const r = await t.backend.mint(t.login(), DRAFT, "c");
    t.stop();
    expect(r.ok && r.value.token.status === "active" && [r.value.token.deniedTools.size, r.value.token.heldTools.size]).toEqual([0, 0]);
  });

  test("a 503 is retried once with the same idempotency key", async () => {
    let n = 0;
    const t = over(() => (++n === 1 ? { status: 503, body: { message: "down" } } : { body: mintBody() }));
    const r = await t.backend.mint(t.login(), DRAFT, "c");
    t.stop();
    expect(r.ok).toBe(true);
    const keys = t.to("/v1/tokens").map((c) => c.headers.get("idempotency-key"));
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1] ?? "");
  });

  test("a 429 is retried and two failures end as a retryable failure", async () => {
    const t = over(() => ({ status: 429, body: { message: "slow down" } }));
    const r = await t.backend.mint(t.login(), DRAFT, "c");
    t.stop();
    expect(r).toEqual({ ok: false, retryable: true, reason: expect.stringContaining("429") });
    expect(t.to("/v1/tokens")).toHaveLength(2);
  });

  test("a network failure is retryable and tried twice", async () => {
    const t = over(() => ({ body: mintBody() }));
    t.stop();
    const r = await t.backend.mint(t.login(), DRAFT, "c");
    expect(r.ok === false && r.retryable).toBe(true);
    expect(t.calls).toHaveLength(0);
  });

  test("a 400 is not retried and carries the backend's message", async () => {
    const t = over(() => ({ status: 400, body: { message: ["plan.steps is empty"] } }));
    const r = await t.backend.mint(t.login(), DRAFT, "c");
    t.stop();
    expect(r).toEqual({ ok: false, retryable: false, reason: "HTTP 400: plan.steps is empty" });
    expect(t.to("/v1/tokens")).toHaveLength(1);
  });

  test("key_rejected refuses the plan as account_revoked, with one request", async () => {
    const t = over(() => ({ status: 401, body: { code: "key_rejected" } }));
    const r = await t.backend.mint(t.login(), DRAFT, "c");
    t.stop();
    expect(r).toEqual({ ok: true, value: { planId: "", token: { status: "refused", code: "account_revoked" } } });
    expect(t.to("/v1/tokens")).toHaveLength(1);
  });

  test("a 401 that is not key_rejected does not revoke the key; it is retried", async () => {
    const t = over(() => ({ status: 401, body: { message: "Unauthorized" } }));
    const r = await t.backend.mint(t.login(), DRAFT, "c");
    t.stop();
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.retryable).toBe(true);
    expect(t.to("/v1/tokens")).toHaveLength(2);
  });

  test("a 402 refuses the plan as billing_blocked", async () => {
    const t = over(() => ({ status: 402, body: {} }));
    const r = await t.backend.mint(t.login(), DRAFT, "c");
    t.stop();
    expect(r).toEqual({ ok: true, value: { planId: "", token: { status: "refused", code: "billing_blocked" } } });
  });

  test("403 relogin_required asks for a new login and is not retried", async () => {
    const t = over(() => ({ status: 403, body: { error: "relogin_required", reason: "signed in elsewhere" } }));
    const r = await t.backend.mint(t.login(), DRAFT, "c");
    t.stop();
    expect(r).toEqual({ ok: false, retryable: false, relogin: true, reason: "relogin_required" });
    expect(t.to("/v1/tokens")).toHaveLength(1);
  });

  test("403 client_outdated is not retried and says how to update", async () => {
    const t = over(() => ({ status: 403, body: { code: "client_outdated", update: "Upgrade armorhermes to 0.2" } }));
    const r = await t.backend.mint(t.login(), DRAFT, "c");
    t.stop();
    expect(r).toEqual({ ok: false, retryable: false, reason: "Upgrade armorhermes to 0.2" });
    expect(t.to("/v1/tokens")).toHaveLength(1);
  });

  test("a 413 is not retried and says the plan is too large", async () => {
    const t = over(() => ({ status: 413, body: {} }));
    const r = await t.backend.mint(t.login(), DRAFT, "c");
    t.stop();
    expect(r.ok === false && r.retryable).toBe(false);
    expect(r.ok === false && r.reason).toContain("too large");
    expect(t.to("/v1/tokens")).toHaveLength(1);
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
      expect([name, r.ok]).toEqual([name, false]);
      expect([name, r.ok === false && r.retryable]).toEqual([name, false]);
      expect([name, (await t.backend.revoke(t.login(), "plan-A", "x")).ok]).toEqual([name, false]);
      t.stop();
    }
  });
});

describe("trust calls over the edge", () => {
  const trustServer = (extra: (call: EdgeCall) => EdgeReply | undefined = () => undefined) =>
    over((call) => extra(call) ?? (call.path === "/v1/tokens" ? { body: mintBody() } : { body: { trustId: "trust-1", delta: "d" } }));

  test("revoke sends the minted token, the plan id, the reason and cascade, in one attempt", async () => {
    const t = trustServer();
    await t.backend.mint(t.login(), DRAFT, "c");
    expect(await t.backend.revoke(t.login(), "plan-A", "done")).toEqual({ ok: true, value: undefined });
    t.stop();
    expect(t.to("/v1/trust/revoke").map((c) => c.body)).toEqual([{ token: "jwt-1", planId: "plan-A", reason: "done", cascade: true }]);
  });

  test("a revoke the backend refuses fails with its reason and is not resent", async () => {
    const t = trustServer((c) => (c.path === "/v1/trust/revoke" ? { status: 503, body: {} } : undefined));
    await t.backend.mint(t.login(), DRAFT, "c");
    const r = await t.backend.revoke(t.login(), "plan-A", "done");
    t.stop();
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.retryable).toBe(false);
    expect(t.to("/v1/trust/revoke")).toHaveLength(1);
  });

  test("a revoke the backend rejects names the reason", async () => {
    const t = trustServer((c) => (c.path === "/v1/trust/revoke" ? { status: 404, body: { reason: "plan_not_found" } } : undefined));
    await t.backend.mint(t.login(), DRAFT, "c");
    const r = await t.backend.revoke(t.login(), "plan-A", "done");
    t.stop();
    expect(r).toEqual({ ok: false, retryable: false, reason: expect.stringContaining("plan_not_found") });
  });

  test("reanchor sends the token, the new plan and the reason", async () => {
    const t = trustServer();
    await t.backend.mint(t.login(), DRAFT, "c");
    const next: Draft = { ...DRAFT, hash: "def", revision: 2, steps: [{ action: "Write", tool: "write_file" }] };
    expect(await t.backend.reanchor(t.login(), "plan-A", next, "scope grew")).toEqual({ ok: true, value: { trustId: "trust-1" } });
    t.stop();
    expect(t.to("/v1/trust/reanchor").map((c) => c.body)).toEqual([{ token: "jwt-1", planId: "plan-A", newPlan: toSdkPlan(next), reason: "scope grew" }]);
  });

  test("delegate sends the token and the subtree, and returns the child token", async () => {
    const t = trustServer((c) => (c.path === "/v1/trust/delegate" ? { body: { trustId: "trust-9", delta: "d", jwt_token: "child-jwt" } } : undefined));
    await t.backend.mint(t.login(), DRAFT, "c");
    const r = await t.backend.delegate(t.login(), "plan-A", { subtreePath: "/steps/[0]", validitySeconds: 300, delegateAgentId: "child", delegateApiKeyId: "key-2" });
    t.stop();
    expect(r).toEqual({ ok: true, value: { trustId: "trust-9", delegatedToken: "child-jwt" } });
    expect(t.to("/v1/trust/delegate").map((c) => c.body)).toEqual([
      { token: "jwt-1", planId: "plan-A", subtreePath: "/steps/[0]", validitySeconds: 300, delegateApiKeyId: "key-2", delegateAgentId: "child" },
    ]);
  });

  test("delegate without a child token in the answer returns null for it", async () => {
    const t = trustServer();
    await t.backend.mint(t.login(), DRAFT, "c");
    const r = await t.backend.delegate(t.login(), "plan-A", { subtreePath: "/0" });
    t.stop();
    expect(r).toEqual({ ok: true, value: { trustId: "trust-1", delegatedToken: null } });
  });

  test("a plan whose token is not held fails and sends nothing", async () => {
    const t = trustServer();
    for (const r of [await t.backend.revoke(t.login(), "plan-X", "x"), await t.backend.reanchor(t.login(), "plan-X", DRAFT, "x"), await t.backend.delegate(t.login(), "plan-X", { subtreePath: "/0" })]) {
      expect(r.ok).toBe(false);
      expect(r.ok === false && r.reason).toContain("register the plan again");
    }
    t.stop();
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
    t.stop();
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
      expect(r.ok).toBe(false);
      expect(r.ok === false && r.reason).toContain("register the plan again");
    }
    t.stop();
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
    t.stop();
    expect(t.to("/v1/trust/revoke").map(keyOf)).toEqual(["ak_A", "ak_B"]);
  });

  test("with no current login every kept token is revoked", async () => {
    const t = twoLogins();
    await t.backend.mint(t.login("ak_A"), DRAFT, "c1");
    await t.backend.mint(t.login("ak_B"), DRAFT, "c2");
    await t.backend.revokeOtherLogins(null);
    t.stop();
    expect(t.to("/v1/trust/revoke").map(keyOf).sort()).toEqual(["ak_A", "ak_B"]);
  });

  test("a token that has already expired is dropped without a request", async () => {
    const t = over((c) => (c.path === "/v1/tokens" ? { body: mintBody({ expires_at: new Date(Date.now() - 60_000).toISOString() }) } : { body: {} }));
    await t.backend.mint(t.login("ak_A"), DRAFT, "c1");
    await t.backend.revokeOtherLogins(t.login("ak_B"));
    t.stop();
    expect(t.to("/v1/trust/revoke")).toHaveLength(0);
  });

  test("a revoke that fails never throws and the token is not sent again", async () => {
    const t = over((c) => (c.path === "/v1/tokens" ? { body: mintBody() } : { status: 500, body: { message: "boom ak_A jwt-1" } }));
    await t.backend.mint(t.login("ak_A"), DRAFT, "c1");
    await expect(t.backend.revokeOtherLogins(t.login("ak_B"))).resolves.toBeUndefined();
    await t.backend.revokeOtherLogins(t.login("ak_B"));
    t.stop();
    expect(t.to("/v1/trust/revoke")).toHaveLength(1);
  });

  test("a server that cannot be reached does not make revokeOtherLogins throw", async () => {
    const t = over(() => ({ body: mintBody() }));
    await t.backend.mint(t.login("ak_A"), DRAFT, "c1");
    t.stop();
    await expect(t.backend.revokeOtherLogins(null)).resolves.toBeUndefined();
  });
});
