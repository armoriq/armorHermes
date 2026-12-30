import { afterEach, expect, test } from "bun:test";
import { ROUTES } from "@armoriq/sdk/plugin";
import { backendRequest } from "../../src/adapter/backend-http.ts";
import { accessOver } from "../support/access.ts";
import type { EdgeReply } from "../support/edge.ts";

const stops: (() => void)[] = [];
afterEach(() => stops.splice(0).forEach((stop) => stop()));

function over(reply: EdgeReply) {
  const o = accessOver(() => reply);
  stops.push(o.stop);
  return o;
}

test("a route is sent to its path with its params, query, body and the SDK's transport marker", async () => {
  const o = over({ body: { ok: true } });
  const res = await backendRequest(o.access(), { route: ROUTES.approvalStatus, params: { delegationId: "d/1" }, query: { agent: "armorhermes" } });
  expect(res).toMatchObject({ ok: true, status: 200, data: { ok: true } });
  expect(o.calls[0]).toMatchObject({ method: "GET", path: "/v1/approvals/d%2F1/status", query: { agent: "armorhermes" } });
  expect(o.calls[0]?.headers.get("x-armoriq-transport")).toStartWith("sdk/");
  expect(o.calls[0]?.headers.get("x-api-key")).toBe("ak_test");
  expect(o.calls[0]?.headers.get("x-armoriq-client")).toStartWith("armorhermes/");
  expect(o.calls[0]?.headers.get("x-armoriq-monitor-aware")).toBe("1");
});

test("a body is sent as JSON and an idempotency key and extra headers go with it", async () => {
  const o = over({ status: 201, body: { id: 1 } });
  await backendRequest(o.access(), { route: ROUTES.profilesDraft, body: { policy: { a: 1 } }, idempotencyKey: "k1", headers: { "If-None-Match": "etag-1" } });
  expect(o.calls[0]).toMatchObject({ method: "PUT", path: "/v1/policy/profiles/draft", body: { policy: { a: 1 } } });
  expect(o.calls[0]?.headers.get("idempotency-key")).toBe("k1");
  expect(o.calls[0]?.headers.get("if-none-match")).toBe("etag-1");
});

const RELOGIN = { error: "relogin_required", reason: "key replaced" };
test.each<[string, EdgeReply, Record<string, unknown>]>([
  ["a 401 the backend marks key_rejected is a rejected key", { status: 401, body: { code: "key_rejected" } }, { status: 401, keyRejected: true }],
  ["any other 401 says nothing about the key", { status: 401, body: { message: "Unauthorized" } }, { status: 401, keyRejected: false, reason: "HTTP 401", body: { message: "Unauthorized" } }],
  ["a 402 is out of quota", { status: 402, body: {} }, { status: 402, keyRejected: false }],
  ["a 403 client_outdated names the update", { status: 403, body: { code: "client_outdated", update: "armoriq upgrade" } }, { status: 403, keyRejected: false, reason: expect.not.stringContaining("HTTP 403") }],
  ["a 403 relogin_required keeps its body for the caller", { status: 403, body: RELOGIN }, { status: 403, keyRejected: false, body: RELOGIN }],
  ["a 502 is a failure with its status", { status: 502, body: {} }, { status: 502, reason: "HTTP 502", keyRejected: false }],
  ["a 5xx the SDK does not name keeps its status and body", { status: 500, body: { message: "boom" } }, { status: 500, body: { message: "boom" } }],
])("%s", async (_label, reply, expected) => {
  expect(await backendRequest(over(reply).access(), { route: ROUTES.check })).toMatchObject({ ok: false, ...expected });
});

test("a 503 keeps the Retry-After the SDK read", async () => {
  const res = await backendRequest(over({ status: 503, body: {}, headers: { "Retry-After": "7" } }).access(), { route: ROUTES.check });
  expect(res).toMatchObject({ ok: false, status: 503 });
  expect(res.headers.get("retry-after")).toBe("7");
});

test("no answer at all is a failure with a null status, never a throw", async () => {
  const o = accessOver(() => ({}));
  o.stop();
  const res = await backendRequest(o.access(), { route: ROUTES.check });
  expect(res).toMatchObject({ ok: false, status: null, keyRejected: false });
});

test("a 304 to a conditional read is a success without a body", async () => {
  const res = await backendRequest(over({ status: 304 }).access(), { route: ROUTES.policyBundle, headers: { "If-None-Match": "e" } });
  expect(res).toMatchObject({ ok: true, status: 304 });
});

test("the response headers come back to the caller", async () => {
  const res = await backendRequest(over({ body: {}, headers: { ETag: "abc" } }).access(), { route: ROUTES.policyBundle });
  expect(res.ok && res.headers.get("etag")).toBe("abc");
});
