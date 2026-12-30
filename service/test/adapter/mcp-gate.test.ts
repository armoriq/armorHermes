import { afterEach, describe, expect, test } from "bun:test";
import { createMcpGate, parseServerList } from "../../src/adapter/mcp-gate.ts";
import { accessOver } from "../support/access.ts";
import type { EdgeCall, EdgeReply } from "../support/edge.ts";
import { memoryLog } from "./support/log.ts";

const stops: (() => void)[] = [];
afterEach(() => stops.splice(0).forEach((s) => s()));

const over = (answer: (call: EdgeCall) => EdgeReply | Promise<EdgeReply>) => {
  const o = accessOver(answer);
  stops.push(o.stop);
  return o;
};

describe("parseServerList", () => {
  test("the org list rows are approved", () => {
    expect(parseServerList({ success: true, data: [{ mcpId: "m1", name: "github", url: "https://mcp.github.com" }] })).toEqual([{ name: "github", status: "approved" }]);
  });
  test("rows with explicit statuses", () => {
    expect(parseServerList({ servers: [{ mcpName: "linear", status: "denied" }, { mcpName: "x", status: "weird" }] })).toEqual([
      { name: "linear", status: "denied" },
      { name: "x", status: "denied" },
    ]);
    expect(parseServerList([{ mcpName: "a", status: "pending" }])).toEqual([{ name: "a", status: "pending" }]);
  });
  test("junk yields nothing", () => {
    expect(parseServerList(null)).toEqual([]);
    expect(parseServerList({ data: [null, 3, { name: "" }] })).toEqual([]);
  });
});

describe("createMcpGate", () => {
  test("an unknown server is pending, first seen once, and nothing is sent to the backend", async () => {
    const backend = over(() => ({}));
    const gate = createMcpGate({ access: backend.access, log: memoryLog(), ownServer: "armoriq" });
    expect(gate.check("github")).toEqual({ kind: "unapproved", firstSeen: true });
    expect(gate.check("github")).toEqual({ kind: "unapproved", firstSeen: false });
    expect(gate.statuses().get("github")).toBe("pending");
    await Bun.sleep(30);
    expect(backend.calls).toEqual([]);
  });

  test("own server is always approved and never registered", () => {
    const gate = createMcpGate({ access: () => null, log: memoryLog(), ownServer: "armoriq" });
    expect(gate.check("armoriq")).toEqual({ kind: "approved" });
    expect(gate.statuses().size).toBe(0);
  });

  test("only the user's approve and deny are reported for saving", () => {
    const saved: string[] = [];
    const gate = createMcpGate({ access: () => null, log: memoryLog(), ownServer: "armoriq", onChange: (decisions) => saved.push(JSON.stringify([...decisions])) });
    gate.check("seen");
    expect(gate.approve("github")).toBe(true);
    gate.deny("evil");
    expect(gate.check("github")).toEqual({ kind: "approved" });
    expect(gate.check("evil")).toEqual({ kind: "denied" });
    expect(saved).toEqual(['[["github","approved"]]', '[["github","approved"],["evil","denied"]]']);
  });

  test("a server the org denied cannot be approved locally", async () => {
    const backend = over(() => ({ body: { servers: [{ mcpName: "linear", status: "denied" }, { mcpName: "odd", status: "rejected" }] } }));
    const saved: unknown[] = [];
    const gate = createMcpGate({ access: backend.access, log: memoryLog(), ownServer: "armoriq", onChange: (d) => saved.push(d) });
    await gate.sync();
    expect(gate.approve("linear")).toBe(false);
    expect(gate.approve("odd")).toBe(false);
    expect(gate.check("linear")).toEqual({ kind: "denied" });
    expect(saved).toEqual([]);
  });

  test("an org denial drops a saved local approval, so a restart cannot bring it back", async () => {
    const backend = over(() => ({ body: { servers: [{ mcpName: "linear", status: "denied" }] } }));
    const saved: string[] = [];
    const gate = createMcpGate({ access: backend.access, log: memoryLog(), ownServer: "armoriq", initial: new Map([["linear", "approved"], ["mine", "approved"]]), onChange: (d) => saved.push(JSON.stringify([...d])) });
    await gate.sync();
    expect(gate.check("linear")).toEqual({ kind: "denied" });
    expect(saved).toEqual(['[["mine","approved"]]']);
  });

  test("an org approval is not saved, so after a restart it comes only from the org list", async () => {
    let list: unknown[] = [{ name: "github" }];
    const backend = over(() => ({ body: { data: list } }));
    const saved: unknown[] = [];
    const gate = createMcpGate({ access: backend.access, log: memoryLog(), ownServer: "armoriq", onChange: (d) => saved.push(d) });
    await gate.sync();
    expect(gate.check("github")).toEqual({ kind: "approved" });
    expect(saved).toEqual([]);
    list = [];
    const restarted = createMcpGate({ access: backend.access, log: memoryLog(), ownServer: "armoriq", initial: new Map([["kept", "approved"], ["stale", "pending"]]) });
    await restarted.sync();
    expect(restarted.check("github").kind).toBe("unapproved");
    expect(restarted.check("kept")).toEqual({ kind: "approved" });
    expect(restarted.statuses().get("stale")).toBe("pending");
  });

  test("sync reads the org list in one call, with no fallback route, and keeps local denies", async () => {
    const backend = over(() => ({ body: { success: true, data: [{ mcpId: "m1", name: "github", url: "u" }, { mcpId: "m2", name: "evil", url: "u" }] } }));
    const gate = createMcpGate({ access: backend.access, log: memoryLog(), ownServer: "armoriq", initial: new Map([["evil", "denied"]]) });
    expect(await gate.sync()).toEqual({ kind: "synced", route: "/v1/mcp/servers", servers: 2 });
    expect(backend.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /v1/mcp/servers"]);
    expect(gate.check("github")).toEqual({ kind: "approved" });
    expect(gate.check("evil")).toEqual({ kind: "denied" });
  });

  test("a refused list is one failed sync; the second route of the old backend is not tried", async () => {
    const backend = over(() => ({ status: 401, body: { message: "Invalid access token" } }));
    const gate = createMcpGate({ access: backend.access, log: memoryLog(), ownServer: "armoriq" });
    expect((await gate.sync()).kind).toBe("failed");
    expect(backend.calls).toHaveLength(1);
  });

  test("sync failures and logged-out state leave statuses alone", async () => {
    const backend = over(() => ({ status: 503, body: { message: "down" } }));
    const gate = createMcpGate({ access: backend.access, log: memoryLog(), ownServer: "armoriq", initial: new Map([["github", "approved"]]) });
    expect((await gate.sync()).kind).toBe("failed");
    expect(gate.check("github")).toEqual({ kind: "approved" });
    const out = createMcpGate({ access: () => null, log: memoryLog(), ownServer: "armoriq" });
    expect(await out.sync()).toEqual({ kind: "skipped", reason: "not logged in" });
  });
});
