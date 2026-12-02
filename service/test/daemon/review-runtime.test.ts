import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, statSync } from "node:fs";
import path from "node:path";
import { createMcpGate } from "../../src/adapter/mcp-gate.ts";
import type { Login } from "../../src/core/types.ts";
import { fileLog } from "../../src/daemon/log.ts";
import { answerWithin } from "../../src/daemon/server.ts";
import { memoryLog } from "../adapter/support/log.ts";

describe("runtime review fixes (phase 2 review)", () => {
  test("a slow answer is replaced by the fallback inside the budget", async () => {
    const slow = new Promise<{ verdict: string }>((resolve) => setTimeout(() => resolve({ verdict: "allow" }), 500));
    expect(await answerWithin(slow, 20, () => ({ verdict: "deny" }))).toEqual({ verdict: "deny" });
    expect(await answerWithin(Promise.resolve({ verdict: "allow" }), 20, () => ({ verdict: "deny" }))).toEqual({ verdict: "allow" });
  });

  test("the log rotates while the service runs", () => {
    const file = path.join(mkdtempSync("/tmp/ah-log-"), "service.log");
    const log = fileLog(file, false, 4096);
    for (let i = 0; i < 100; i++) log.info("line", { pad: "x".repeat(100) });
    expect(existsSync(`${file}.1`)).toBe(true);
    expect(statSync(file).size).toBeLessThan(4096 + 512);
  });

  test("a server the org removed from its list goes back to unapproved", async () => {
    const login: Login = { backend: "http://b.test", apiKey: "ak", userId: "u", orgId: "o", email: "e", deviceId: "d", deviceName: "n" };
    let list: unknown[] = [{ name: "github" }, { name: "jira" }];
    const gate = createMcpGate({ access: () => ({ login, client: "t" }), log: memoryLog(), ownServer: "armoriq", fetch: async () => new Response(JSON.stringify({ data: list }), { status: 200 }) });
    await gate.sync();
    expect(gate.check("github").kind).toBe("approved");
    list = [{ name: "jira" }];
    await gate.sync();
    expect(gate.check("github").kind).toBe("unapproved");
    expect(gate.check("jira").kind).toBe("approved");
    gate.approve("local");
    await gate.sync();
    expect(gate.check("local").kind).toBe("approved");
  });
});
