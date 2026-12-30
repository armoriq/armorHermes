import { createEdges, type ReadyEdge } from "../../src/adapter/edge.ts";

export type EdgeCall = { method: string; path: string; query: Record<string, string>; headers: Headers; body: unknown };
export type EdgeReply = { status?: number; body?: unknown; headers?: Record<string, string> };

export const TEST_CLIENT = { product: "armorhermes", version: "0.0.0-test" };

// The SDK's real edge against a local server that stands for the login origin, the proxy and CSRG, so
// a test goes through the SDK's own transport and status contract.
export function edgeOver(answer: (call: EdgeCall) => EdgeReply | Promise<EdgeReply>, apiKey = "ak_test"): { edge: ReadyEdge; url: string; calls: EdgeCall[]; stop(): void } {
  const calls: EdgeCall[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const text = await request.text();
      const call: EdgeCall = { method: request.method, path: url.pathname, query: Object.fromEntries(url.searchParams), headers: request.headers, body: text ? JSON.parse(text) : null };
      calls.push(call);
      if (!request.headers.get("x-armoriq-transport")?.startsWith("sdk/")) return new Response("not sent by the SDK", { status: 400 });
      const reply = await answer(call);
      const status = reply.status ?? 200;
      return new Response(status === 304 || reply.body === undefined ? null : JSON.stringify(reply.body), { status, headers: { "Content-Type": "application/json", ...reply.headers } });
    },
  });
  server.unref();
  const url = `http://127.0.0.1:${server.port}`;
  const edge = createEdges(TEST_CLIENT, { proxyUrl: url, csrgUrl: url })({ backend: url, apiKey });
  return { edge, url, calls, stop: () => void server.stop(true) };
}
