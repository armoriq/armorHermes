import { afterEach, expect, test } from "bun:test";
import { createEdges } from "../../src/adapter/edge.ts";
import { CACHE_MS, createReachability, PROBE_TIMEOUT_MS } from "../../src/daemon/reachability.ts";
import { loginAt } from "../support/access.ts";
import { edgeOver, TEST_CLIENT, type EdgeCall, type EdgeReply } from "../support/edge.ts";

const quiet = { info() {}, warn() {}, error() {} };
const stops: (() => void)[] = [];
afterEach(() => stops.splice(0).forEach((stop) => stop()));

function setup(answer: (call: EdgeCall) => EdgeReply | Promise<EdgeReply>, timeoutMs = 300) {
  let clock = 0;
  const server = edgeOver(answer);
  stops.push(server.stop);
  const login = loginAt(server.url);
  const statuses: { status: number; body: unknown }[] = [];
  const reach = createReachability({
    log: quiet,
    edge: createEdges(TEST_CLIENT, { proxyUrl: server.url, csrgUrl: server.url }),
    onResponse: (_probed, status, body) => statuses.push({ status, body }),
    now: () => clock,
    timeoutMs,
  });
  return { reach, login, calls: server.calls, statuses, stop: server.stop, advance: (ms: number) => (clock += ms) };
}

const hang = () => new Promise<EdgeReply>(() => {});

test("a 2.5 second probe timeout (the proxy gives its upstream 2 s) and a 30 second cache", () => {
  expect(PROBE_TIMEOUT_MS).toBe(2_500);
  expect(CACHE_MS).toBe(30_000);
});

test("no answer within the timeout, a network error and a 5xx each mean unreachable", async () => {
  const slow = setup(hang, 50);
  expect(await slow.reach.check(slow.login)).toMatchObject({ kind: "unreachable" });
  expect(slow.statuses).toEqual([]);
  const gone = setup(() => ({}));
  gone.stop();
  expect(await gone.reach.check(gone.login)).toMatchObject({ kind: "unreachable" });
  expect(gone.statuses).toEqual([]);
  const down = setup(() => ({ status: 503, body: { message: "down" } }));
  expect(await down.reach.check(down.login)).toEqual({ kind: "unreachable", reason: "HTTP 503" });
  // The SDK raises a 503 as an error without the body.
  expect(down.statuses).toEqual([{ status: 503, body: null }]);
  const bad = setup(() => ({ status: 502, body: {} }));
  expect(await bad.reach.check(bad.login)).toEqual({ kind: "unreachable", reason: "HTTP 502" });
});

test("the probe is one POST of the account key route on the hook budget, with the SDK's headers", async () => {
  const s = setup(() => ({ body: { valid: true } }));
  expect(await s.reach.check(s.login)).toEqual({ kind: "reachable" });
  expect(s.calls).toHaveLength(1);
  expect(s.calls[0]).toMatchObject({ method: "POST", path: "/v1/account/key" });
  expect(s.calls[0]?.headers.get("x-api-key")).toBe("ak_test");
  expect(s.calls[0]?.headers.get("x-armoriq-transport")).toStartWith("sdk/");
  expect(s.statuses).toEqual([{ status: 200, body: { valid: true } }]);
});

test("a key the backend rejected is signed out and reaches the auth state", async () => {
  const s = setup(() => ({ status: 401, body: { code: "key_rejected", message: "Invalid or expired API key" } }));
  expect(await s.reach.check(s.login)).toEqual({ kind: "signed_out" });
  expect(s.statuses).toHaveLength(1);
  expect(s.statuses[0]?.status).toBe(401);
});

test("any other 401 is an unreachable backend and is not reported to the auth state", async () => {
  const s = setup(() => ({ status: 401, body: { message: "Unauthorized" } }));
  expect(await s.reach.check(s.login)).toEqual({ kind: "unreachable", reason: "HTTP 401" });
  expect(s.statuses).toEqual([]);
});

test("402 and a 403 relogin_required prove the backend answers and reach the auth state with their body", async () => {
  const quota = setup(() => ({ status: 402, body: {} }));
  expect(await quota.reach.check(quota.login)).toEqual({ kind: "reachable" });
  expect(quota.statuses.map((s) => s.status)).toEqual([402]);
  const relogin = setup(() => ({ status: 403, body: { error: "relogin_required", reason: "key replaced" } }));
  expect(await relogin.reach.check(relogin.login)).toEqual({ kind: "reachable" });
  expect(relogin.statuses).toEqual([{ status: 403, body: { error: "relogin_required", reason: "key replaced" } }]);
});

test("a 4xx other than 401 still proves the backend answers", async () => {
  const s = setup(() => ({ status: 404, body: {} }));
  expect(await s.reach.check(s.login)).toEqual({ kind: "reachable" });
});

test("a verdict is cached for 30 s, shared by concurrent callers, and dropped when the key changes", async () => {
  let status = 503;
  const s = setup(() => ({ status, body: {} }));
  const [a, b] = await Promise.all([s.reach.check(s.login), s.reach.check(s.login)]);
  expect(a).toEqual(b);
  expect(s.calls).toHaveLength(1);

  status = 200;
  s.advance(CACHE_MS - 1);
  expect((await s.reach.check(s.login)).kind).toBe("unreachable");
  expect(s.calls).toHaveLength(1);

  s.advance(1);
  expect((await s.reach.check(s.login)).kind).toBe("reachable");
  expect(s.calls).toHaveLength(2);

  expect((await s.reach.check({ ...s.login, apiKey: "ak_2" })).kind).toBe("reachable");
  expect(s.calls).toHaveLength(3);
  expect(s.calls[2]?.headers.get("x-api-key")).toBe("ak_2");
});
