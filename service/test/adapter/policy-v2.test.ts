import { afterEach, describe, expect, test } from "bun:test";
import { createPolicyBundle, decideV2, parseBundleAgent } from "../../src/adapter/policy-v2.ts";
import type { SessionID } from "../../src/core/types.ts";
import { capabilityOf, toCoreCalls } from "../../src/hermes/tools.ts";
import { v2CallOf } from "../../src/hermes/v2-call.ts";
import { createEdges } from "../../src/adapter/edge.ts";
import { accessOver } from "../support/access.ts";
import { TEST_CLIENT, type EdgeCall, type EdgeReply } from "../support/edge.ts";
import { memoryLog } from "./support/log.ts";
import { AGENT, APPROVAL, agentOf, bundleOf, doc, entry, ORG } from "./support/v2.ts";

const home = "/Users/dev";
const NOW = 1_760_000_000_000;

const WS = "/Users/dev/ws";
const hermes = (tool: string, args: Record<string, unknown>, toolset = "", workspace: string | null = WS) => {
  const mapped = toCoreCalls({ tool, toolset, args, cwd: workspace ?? WS, combinedInput: null }, { home, sessionId: "s" as SessionID, callId: "c" });
  return v2CallOf(mapped.calls[0]!, { capability: capabilityOf(tool, toolset), toolset, home, workspace, userEmail: "dev@example.com", at: NOW });
};
const run = (command: string) => hermes("terminal", { command, workdir: WS });
const view = (p: string) => hermes("read_file", { path: p });
const fetchUrl = (url: string) => hermes("web_extract", { urls: [url] }, "", null);

describe("parseBundleAgent", () => {
  test("reads the canonical policies[] list", () => {
    const a = agentOf([entry("floor", "org", "active", doc("floor", ORG, "      terminal: block\n")), entry("try", "agent", "shadow", doc("try", AGENT, "      read_file: block\n"))]);
    expect(a.policies.map((p) => [p.name, p.targetType, p.status])).toEqual([
      ["floor", "org", "active"],
      ["try", "agent", "shadow"],
    ]);
  });

  test("falls back to the legacy single policy on an older backend", () => {
    const document = doc("legacy", AGENT, "      terminal: block\n");
    const a = parseBundleAgent({ orgId: "o", agents: [{ agentId: "uuid", name: "armorhermes", inactive: false, policy: { policyId: "p1", name: "Legacy", policyHash: null, document }, tools: [], members: [] }] }, "armorhermes");
    expect(a?.policies).toEqual([{ policyId: "p1", name: "Legacy", policyHash: null, document, targetType: "agent", status: "active" }]);
  });

  test("an org with no entry for this agent has no v2 policy", () => {
    expect(parseBundleAgent({ orgId: "o", agents: [] }, "armorhermes")).toBeNull();
    expect(decideV2(null, run("ls")).enforced).toBeNull();
  });
});

describe("decideV2", () => {
  test("a registered MCP tool under review requires approval, scoped to its server", () => {
    const tools = [{ name: "read_note", qualifiedName: "mcp__team_notes__read_note", server: "team_notes", schemaHash: null, capabilities: [], reviewRequired: true }];
    const call = (ServerName: string) => hermes(`mcp__${ServerName}__read_note`, {}, `mcp-${ServerName}`, null);
    const agent = agentOf([], { tools });
    expect(decideV2(agent, call("team_notes")).enforced).toMatchObject({ verdict: "hold", rule: "mcp_server.review_required" });
    expect(decideV2(agent, call("other")).enforced).toBeNull();
    const blocked = agentOf([entry("Workspace", "org", "active", doc("block", ORG, "      read_note: block\n"))], { tools });
    expect(decideV2(blocked, call("team_notes")).enforced).toMatchObject({ verdict: "block" });
  });

  test("no active document leaves the call to v1 and the local file", () => {
    expect(decideV2(agentOf([]), run("ls")).enforced).toBeNull();
  });

  test("an agent rule blocks and names its policy", () => {
    const out = decideV2(agentOf([entry("No shell", "agent", "active", doc("no-shell", AGENT, "      terminal: block\n"))]), run("ls"));
    expect(out.enforced?.verdict).toBe("block");
    expect(out.enforced?.policy?.name).toBe("No shell");
    expect(out.enforced?.rule).toBe("terminal#0");
  });

  test("an org-wide block wins over an agent allow", () => {
    const org = entry("Org floor", "org", "active", doc("org-floor", ORG, "      terminal: block\n"));
    const own = entry("Agent allow", "agent", "active", doc("agent-allow", AGENT, "      terminal: allow\n"));
    const out = decideV2(agentOf([org, own]), run("ls"));
    expect(out.enforced?.verdict).toBe("block");
    expect(out.enforced?.policy?.name).toBe("Org floor");
  });

  test("an agent rule tightens an org allow", () => {
    const org = entry("Org allow", "org", "active", doc("org-allow", ORG, "      terminal: allow\n"));
    const own = entry("Agent hold", "agent", "active", doc("agent-hold", AGENT, "      terminal: hold\n", "allow", APPROVAL));
    const out = decideV2(agentOf([org, own]), run("ls"));
    expect(out.enforced?.verdict).toBe("hold");
    expect(out.enforced?.policy?.name).toBe("Agent hold");
  });

  test("a rule written for Claude Code's Bash reaches run_command", () => {
    const out = decideV2(agentOf([entry("Org no Bash", "org", "active", doc("org-bash", ORG, "      Bash: block\n"))]), run("ls"));
    expect(out.enforced?.verdict).toBe("block");
  });

  test("an allow-list is read by the primary name, not blocked by an alias it does not list", () => {
    const out = decideV2(agentOf([entry("Allow list", "agent", "active", doc("allow-list", AGENT, "      terminal: allow\n", "block"))]), run("ls"));
    expect(out.enforced?.verdict).toBe("allow");
  });

  test("a network deny matches the URL's host", () => {
    const agent = agentOf([entry("No example", "org", "active", doc("net", ORG, "      terminal: allow\n", "allow", "  network:\n    deny: [\"*.example.com\"]\n"))]);
    expect(decideV2(agent, fetchUrl("https://api.example.com/x")).enforced?.verdict).toBe("block");
    expect(decideV2(agent, fetchUrl("https://armoriq.ai/")).enforced?.verdict).toBe("allow");
  });

  test("a files deny matches a home-relative path", () => {
    const agent = agentOf([entry("No ssh", "org", "active", doc("files", ORG, "      terminal: allow\n", "allow", '  files:\n    deny: ["~/.ssh/**"]\n'))]);
    expect(decideV2(agent, view("/Users/dev/.ssh/id_rsa")).enforced?.verdict).toBe("block");
    expect(decideV2(agent, view("/Users/dev/ws/readme.md")).enforced?.verdict).toBe("allow");
  });

  test("files deny applies to both a direct read and shell file operands", () => {
    const agent = agentOf([entry("Folder rule", "org", "active", doc("files", ORG, "      terminal: allow\n", "allow", '  files:\n    deny: ["private fixtures/**"]\n'))]);
    expect(decideV2(agent, view("/Users/dev/ws/private fixtures/note.txt")).enforced?.verdict).toBe("block");
    expect(decideV2(agent, run('cat readme.md "private fixtures/note.txt"')).enforced?.verdict).toBe("block");
    expect(decideV2(agent, run("cat public/note.txt")).enforced?.verdict).toBe("allow");
  });

  test("allowOutsideWorkspace: false blocks a file outside the workspace only", () => {
    const agent = agentOf([entry("Stay inside", "org", "active", doc("inside", ORG, "      terminal: allow\n", "allow", "  files:\n    allowOutsideWorkspace: false\n"))]);
    const write = (TargetFile: string) => hermes("write_file", { path: TargetFile, content: "x" });
    expect(decideV2(agent, write("/etc/hosts")).enforced?.verdict).toBe("block");
    expect(decideV2(agent, write("/Users/dev/ws/src/a.ts")).enforced?.verdict).toBe("allow");
    expect(decideV2(agent, write("/Users/dev/ws-other/a.ts")).enforced?.verdict).toBe("block");
  });

  test("a network deny reaches a browser navigation", () => {
    const agent = agentOf([entry("No example", "org", "active", doc("net", ORG, "      terminal: allow\n", "allow", "  network:\n    deny: [\"*.example.com\"]\n"))]);
    const nav = hermes("mcp__chrome_devtools__navigate_page", { url: "https://api.example.com/" }, "mcp-chrome-devtools", null);
    expect(decideV2(agent, nav).enforced?.verdict).toBe("block");
  });

  test("a shadow policy reports its verdict and is never enforced", () => {
    const out = decideV2(agentOf([entry("Shadow no shell", "agent", "shadow", doc("shadow", AGENT, "      terminal: block\n"))]), run("ls"));
    expect(out.enforced).toBeNull();
    expect(out.shadow.map((s) => [s.policy?.name, s.verdict])).toEqual([["Shadow no shell", "block"]]);
  });

  test("an inactive agent with no document is blocked", () => {
    expect(decideV2(agentOf([], { inactive: true }), run("ls")).enforced).toEqual({ verdict: "block", policy: null, rule: "agent_inactive" });
  });
});

// The SDK's real edge answering the bundle route.
function stubBackend(answer: (call: EdgeCall) => EdgeReply | Promise<EdgeReply>) {
  const backend = accessOver(answer);
  return { ...backend, seen: backend.calls };
}

describe("createPolicyBundle", () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => cleanups.splice(0).forEach((c) => c()));

  test("revalidates with the ETag and keeps the bundle on a 304", async () => {
    let body = bundleOf([entry("No shell", "agent", "active", doc("no-shell", AGENT, "      terminal: block\n"))]);
    let etag = '"v1"';
    const backend = stubBackend((call) => (call.headers.get("if-none-match") === etag ? { status: 304, headers: { ETag: etag } } : { body, headers: { ETag: etag } }));
    cleanups.push(backend.stop);
    const bundle = createPolicyBundle({ access: backend.access, log: memoryLog(), revalidateMs: 60_000 });
    cleanups.push(() => bundle.stop());

    expect(await bundle.refresh()).toEqual({ kind: "applied", etag: '"v1"', policies: 1 });
    expect(await bundle.refresh()).toEqual({ kind: "unchanged" });
    expect(bundle.current()?.policies[0]?.name).toBe("No shell");
    expect(backend.seen.map((s) => [`${s.path}?${new URLSearchParams(s.query)}`, s.headers.get("if-none-match")])).toEqual([
      ["/v1/policy/bundle?agent=armorhermes", null],
      ["/v1/policy/bundle?agent=armorhermes", '"v1"'],
    ]);

    body = bundleOf([]);
    etag = '"v2"';
    expect(await bundle.refresh()).toEqual({ kind: "applied", etag: '"v2"', policies: 0 });
    expect(bundle.current()?.policies).toEqual([]);
  });

  test("a failed pull keeps the last bundle", async () => {
    let up = true;
    const backend = stubBackend(() => (up ? { body: bundleOf([entry("No shell", "agent", "active", doc("no-shell", AGENT, "      terminal: block\n"))]), headers: { ETag: '"a"' } } : { status: 503, body: { message: "down" } }));
    cleanups.push(backend.stop);
    const bundle = createPolicyBundle({ access: backend.access, log: memoryLog() });
    cleanups.push(() => bundle.stop());
    await bundle.refresh();
    up = false;
    expect((await bundle.refresh()).kind).toBe("failed");
    expect(bundle.current()?.policies).toHaveLength(1);
  });

  test("logging out drops the bundle", async () => {
    const backend = stubBackend(() => ({ body: bundleOf([]) }));
    cleanups.push(backend.stop);
    let loggedIn = true;
    const bundle = createPolicyBundle({ access: () => (loggedIn ? backend.access() : null), log: memoryLog() });
    cleanups.push(() => bundle.stop());
    await bundle.refresh();
    expect(bundle.current()).not.toBeNull();
    loggedIn = false;
    expect(bundle.current()).toBeNull();
  });

  test("a pull overtaken by a login change fetches again for the new key", async () => {
    const backend = stubBackend(async (call) => {
      await Bun.sleep(30);
      const forNewKey = call.headers.get("x-api-key") === "ak_new";
      return { body: bundleOf(forNewKey ? [entry("New org", "org", "active", doc("new", ORG, "      terminal: block\n"))] : []) };
    });
    const edges = createEdges(TEST_CLIENT, { proxyUrl: backend.url, csrgUrl: backend.url });
    cleanups.push(backend.stop);
    let key = backend.login.apiKey;
    const bundle = createPolicyBundle({ access: () => {
      const login = { ...backend.login, apiKey: key };
      return { login, edge: edges(login) };
    }, log: memoryLog() });
    cleanups.push(() => bundle.stop());
    const first = bundle.refresh();
    await Bun.sleep(10);
    key = "ak_new";
    expect((await first).kind).toBe("applied");
    expect(bundle.current()?.policies.map((p) => p.name)).toEqual(["New org"]);
  });

  test("polls on its own timer", async () => {
    const backend = stubBackend(() => ({ body: bundleOf([]) }));
    cleanups.push(backend.stop);
    const bundle = createPolicyBundle({ access: backend.access, log: memoryLog(), revalidateMs: 20 });
    cleanups.push(() => bundle.stop());
    await Bun.sleep(120);
    expect(backend.seen.length).toBeGreaterThanOrEqual(2);
  });
});
