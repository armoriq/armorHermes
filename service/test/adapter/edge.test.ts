import { afterEach, expect, test } from "bun:test";
import { ROUTES } from "@armoriq/sdk/plugin";
import { backendRequest } from "../../src/adapter/backend-http.ts";
import { createEdges } from "../../src/adapter/edge.ts";
import { TEST_CLIENT } from "../support/edge.ts";

const env = { ...process.env };
afterEach(() => {
  for (const name of ["ARMORIQ_PROXY_URL", "ARMORIQ_CSRG_URL"]) {
    if (env[name] === undefined) delete process.env[name];
    else process.env[name] = env[name];
  }
});

test("a custom backend with no proxy or CSRG fails each request with a readable reason and does not throw", async () => {
  delete process.env.ARMORIQ_PROXY_URL;
  delete process.env.ARMORIQ_CSRG_URL;
  const edge = createEdges(TEST_CLIENT, { proxyUrl: null, csrgUrl: null })({ backend: "https://custom.acme.test", apiKey: "ak_1" });
  const res = await backendRequest({ edge }, { route: ROUTES.check, body: {} });
  expect(res).toMatchObject({ ok: false, status: null });
  if (!res.ok) expect(res.reason).toMatch(/proxy|ARMORIQ_PROXY_URL|paired/i);
});

test("the proxy and CSRG named for a custom backend are the ones the edge reports", () => {
  const edge = createEdges(TEST_CLIENT, { proxyUrl: "https://proxy.acme.test", csrgUrl: "https://csrg.acme.test" })({ backend: "https://custom.acme.test", apiKey: "ak_1" });
  expect(edge.endpoints).toMatchObject({ login: "https://custom.acme.test", proxy: "https://proxy.acme.test", csrg: "https://csrg.acme.test" });
});

test("the edge is cached for one login and a new login gets a new edge", () => {
  const edgeFor = createEdges(TEST_CLIENT, { proxyUrl: "https://proxy.acme.test", csrgUrl: "https://csrg.acme.test" });
  const first = edgeFor({ backend: "https://custom.acme.test", apiKey: "ak_1" });
  expect(edgeFor({ backend: "https://custom.acme.test", apiKey: "ak_1" })).toBe(first);
  const second = edgeFor({ backend: "https://custom.acme.test", apiKey: "ak_2" });
  expect(second).not.toBe(first);
  expect(second.loginTag).not.toBe(first.loginTag);
  expect(edgeFor({ backend: "https://other.acme.test", apiKey: "ak_2" })).not.toBe(second);
});

test("an edge that cannot be built answers each call with the SDK's own message", async () => {
  process.env.PROXY_ENDPOINT = "https://old.acme.test";
  delete process.env.ARMORIQ_PROXY_URL;
  try {
    const edge = createEdges(TEST_CLIENT, { proxyUrl: null, csrgUrl: null })({ backend: "https://custom.acme.test", apiKey: "ak_1" });
    const res = await backendRequest({ edge }, { route: ROUTES.check, body: {} });
    expect(res).toMatchObject({ ok: false, status: null });
    if (!res.ok) expect(res.reason).toContain("ARMORIQ_PROXY_URL");
  } finally {
    delete process.env.PROXY_ENDPOINT;
  }
});
