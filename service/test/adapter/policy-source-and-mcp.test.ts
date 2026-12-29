import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import path from "node:path";
import type { BackendAccess } from "../../src/adapter/backend-http.ts";
import { createMcpGate } from "../../src/adapter/mcp-gate.ts";
import { createPolicySource } from "../../src/adapter/policy-source.ts";
import { compilePolicy, DEFAULT_POLICY_SOURCE } from "../../src/core/policy.ts";
import { HERMES_VOCABULARY } from "../../src/hermes/tools.ts";
import { accessOver } from "../support/access.ts";
import { edgeOver, type EdgeReply } from "../support/edge.ts";
import { memoryLog } from "./support/log.ts";

const forbidAll = { schemaVersion: "armor.policy.v1", defaults: { decision: "deny" }, statements: [{ id: "org-no", effect: "forbid", action: { type: "tool", eq: "*" } }] };

describe("policy source", () => {
  test.each([[null], ["text"], [{ version: 3 }]])("a malformed body %p keeps the org policy instead of dropping it", async (bad) => {
    let body: unknown = { version: 2, policy: forbidAll };
    const backend = accessOver(() => ({ body }));
    const src = createPolicySource({
      path: path.join(mkdtempSync("/tmp/ah-ps-"), "policy.json"),
      compile: (raw) => compilePolicy(raw, HERMES_VOCABULARY),
      defaultSource: DEFAULT_POLICY_SOURCE,
      access: backend.access,
      log: memoryLog(),
    });
    try {
      expect((await src.refresh()).kind).toBe("applied");
      body = bad;
      expect((await src.refresh()).kind).toBe("failed");
      expect(src.current().origin).toBe("backend");
    } finally {
      src.stop();
      backend.stop();
    }
  });
});

describe("MCP gate", () => {
  test("a sync that finishes after the login changed is discarded", async () => {
    let release: (reply: EdgeReply) => void = () => {};
    const first = accessOver(() => new Promise<EdgeReply>((resolve) => (release = resolve)), "ak_1");
    const second = edgeOver(() => ({}), "ak_2");
    let access: BackendAccess | null = first.access();
    const gate = createMcpGate({ access: () => access, log: memoryLog(), ownServer: "armoriq" });
    try {
      const syncing = gate.sync();
      await Bun.sleep(30);
      access = { login: { ...first.login, apiKey: "ak_2" }, edge: second.edge };
      release({ body: { data: [{ name: "github" }] } });
      expect((await syncing).kind).toBe("skipped");
      expect(gate.check("github").kind).toBe("unapproved");
    } finally {
      first.stop();
      second.stop();
    }
  });
});
