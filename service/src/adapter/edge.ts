import { createPluginEdge, type ClientIdentity, type PluginEdge } from "@armoriq/sdk/plugin";

export type ReadyEdge = Extract<PluginEdge, { kind: "ready" }>;

export type EdgeLogin = { readonly backend: string; readonly apiKey: string };

export type EdgeUrls = { readonly proxyUrl: string | null; readonly csrgUrl: string | null };

export type EdgeFor = (login: EdgeLogin) => ReadyEdge;

// An edge that could not be built (a renamed variable in the environment) fails each request with the
// SDK's own message, so callers handle it like any other failed call.
function brokenEdge(login: EdgeLogin, error: unknown): ReadyEdge {
  return {
    kind: "ready",
    endpoints: { login: login.backend, proxy: null, csrg: null },
    loginTag: "",
    request: () => Promise.reject(error),
    backgroundTransport: () => {
      throw error;
    },
  };
}

// The SDK's edge for the current login; every ArmorIQ call of the service goes through it. One is kept,
// since the service acts for one login at a time.
export function createEdges(client: ClientIdentity, urls: EdgeUrls): EdgeFor {
  let cached: { key: string; edge: ReadyEdge } | null = null;
  return (login) => {
    const key = `${login.backend}\n${login.apiKey}`;
    if (cached?.key === key) return cached.edge;
    let edge: ReadyEdge;
    try {
      const made = createPluginEdge({
        loginOrigin: login.backend,
        apiKey: login.apiKey,
        client,
        // This build runs Monitor itself, so the backend sends the real policy and the workspace mode.
        monitorAware: true,
        inProcessHook: false,
        ...(urls.proxyUrl ? { proxyEndpoint: urls.proxyUrl } : {}),
        ...(urls.csrgUrl ? { csrgEndpoint: urls.csrgUrl } : {}),
      });
      edge = made.kind === "ready" ? made : brokenEdge(login, new Error("not signed in to ArmorIQ"));
    } catch (error) {
      edge = brokenEdge(login, error);
    }
    cached = { key, edge };
    return edge;
  };
}
