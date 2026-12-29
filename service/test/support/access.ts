import type { BackendAccess } from "../../src/adapter/backend-http.ts";
import type { Login } from "../../src/core/types.ts";
import { edgeOver, type EdgeCall, type EdgeReply } from "./edge.ts";

export const loginAt = (backend: string, apiKey = "ak_test"): Login => ({ backend, apiKey, userId: "u", orgId: "o", email: "dev@acme.test", deviceId: "d", deviceName: "n" });

// The SDK's real edge over a local server, with the login that goes with it.
export function accessOver(answer: (call: EdgeCall) => EdgeReply | Promise<EdgeReply>, apiKey = "ak_test") {
  const over = edgeOver(answer, apiKey);
  const login = loginAt(over.url, apiKey);
  return { ...over, login, access: (): BackendAccess => ({ login, edge: over.edge }) };
}
