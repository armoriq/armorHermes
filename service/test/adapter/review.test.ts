import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import path from "node:path";
import type { BackendAccess } from "../../src/adapter/backend-http.ts";
import { createMcpGate } from "../../src/adapter/mcp-gate.ts";
import { createPolicySource } from "../../src/adapter/policy-source.ts";
import { compilePolicy, DEFAULT_POLICY_SOURCE } from "../../src/core/policy.ts";
import type { Login } from "../../src/core/types.ts";
import { HERMES_VOCABULARY } from "../../src/hermes/tools.ts";
import { memoryLog } from "./support/log.ts";

const login = (apiKey: string): Login => ({ backend: "http://backend.test", apiKey, userId: "u", orgId: "o", email: "e@x", deviceId: "d", deviceName: "n" });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const forbidAll = { schemaVersion: "armor.policy.v1", defaults: { decision: "deny" }, statements: [{ id: "org-no", effect: "forbid", action: { type: "tool", eq: "*" } }] };

describe("policy source (phase 2 review)", () => {
  test.each([[null], ["text"], [{ version: 3 }]])("a malformed body %p keeps the org policy instead of dropping it", async (bad) => {
    let body: unknown = { version: 2, policy: forbidAll };
    const src = createPolicySource({
      path: path.join(mkdtempSync("/tmp/ah-ps-"), "policy.json"),
      compile: (raw) => compilePolicy(raw, HERMES_VOCABULARY),
      defaultSource: DEFAULT_POLICY_SOURCE,
      access: () => ({ login: login("ak_1"), client: "armorhermes/test" }),
      log: memoryLog(),
      fetch: async () => json(body),
    });
    try {
      expect((await src.refresh()).kind).toBe("applied");
      body = bad;
      expect((await src.refresh()).kind).toBe("failed");
      expect(src.current().origin).toBe("backend");
    } finally {
      src.stop();
    }
  });
});

describe("MCP gate (phase 2 review)", () => {
  test("a sync that finishes after the login changed is discarded", async () => {
    let access: BackendAccess | null = { login: login("ak_1"), client: "armorhermes/test" };
    let release: (r: Response) => void = () => {};
    const gate = createMcpGate({ access: () => access, log: memoryLog(), ownServer: "armoriq", fetch: () => new Promise<Response>((r) => (release = r)) });
    const syncing = gate.sync();
    access = { login: login("ak_2"), client: "armorhermes/test" };
    release(json({ data: [{ name: "github" }] }));
    expect((await syncing).kind).toBe("skipped");
    expect(gate.check("github").kind).toBe("unapproved");
  });
});
