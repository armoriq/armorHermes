import { describe, expect, test } from "bun:test";
import { decideV2 } from "../../src/adapter/policy-v2.ts";
import type { SessionID } from "../../src/core/types.ts";
import { capabilityOf, toCoreCalls } from "../../src/hermes/tools.ts";
import { v2CallOf } from "../../src/hermes/v2-call.ts";
import { agentOf, doc, entry, ORG } from "../adapter/support/v2.ts";

const home = "/Users/dev";
const WS = "/Users/dev/ws";

function v2(tool: string, args: Record<string, unknown>, extra: { toolset?: string; combinedInput?: string } = {}) {
  const toolset = extra.toolset ?? "";
  const mapped = toCoreCalls({ tool, toolset, args, cwd: WS, combinedInput: extra.combinedInput ?? null }, { home, sessionId: "s" as SessionID, callId: "c" });
  return v2CallOf(mapped.calls[0]!, { capability: capabilityOf(tool, toolset), toolset, home, workspace: WS, at: 0 });
}

const inside = agentOf([entry("Stay inside", "org", "active", doc("inside", ORG, "      terminal: allow\n", "allow", "  files:\n    allowOutsideWorkspace: false\n"))]);
const verdict = (call: ReturnType<typeof v2>) => decideV2(inside, call).enforced?.verdict;

describe("v2 facts for Hermes calls", () => {
  test("a relative path that leaves the workspace is outside it", () => {
    expect(v2("write_file", { path: "../other/a.ts", content: "x" }).derived.withinWorkspace).toBe(false);
    expect(verdict(v2("write_file", { path: "../other/a.ts", content: "x" }))).toBe("block");
    expect(verdict(v2("write_file", { path: "src/a.ts", content: "x" }))).toBe("allow");
  });

  test("each file of a V4A patch is a folder-rule operand", () => {
    const patch = "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-a\n+b\n*** Add File: /etc/cron.d/x\n+y\n*** End Patch";
    expect(verdict(v2("patch", { mode: "patch", patch }))).toBe("block");
    expect(verdict(v2("patch", { mode: "patch", patch: "*** Add File: src/b.ts\n+y" }))).toBe("allow");
  });

  test("shell operands are folder-rule operands", () => {
    expect(verdict(v2("terminal", { command: "cp src/a.ts /etc/hosts" }))).toBe("block");
    expect(verdict(v2("terminal", { command: "cat src/a.ts" }))).toBe("allow");
  });

  test("process input is judged as the command it completes", () => {
    const call = v2("process_manage", { action: "write", data: "\n" }, { combinedInput: "rm -rf /etc/x\n" });
    expect(call.derived.command).toBe("rm -rf /etc/x\n");
    expect(verdict(call)).toBe("block");
  });

  test("the MCP server keeps its real name from the toolset", () => {
    const call = v2("mcp__chrome_devtools__navigate_page", { url: "https://a.example/" }, { toolset: "mcp-chrome-devtools" });
    expect(call.mcpServer).toBe("chrome-devtools");
    expect(call.names).toEqual(["navigate_page", "mcp__chrome_devtools__navigate_page"]);
    expect(call.derived.host).toBe("a.example");
  });

  test("ArmorClaude names reach Hermes tools", () => {
    expect(v2("terminal", { command: "ls" }).names).toEqual(["terminal", "Bash"]);
    expect(v2("web_search", { query: "x" }).capabilities).toEqual(["web.search"]);
  });
});

describe("shell operands fail closed", () => {
  test("a bare file name after cd is resolved against the new directory", () => {
    expect(verdict(v2("terminal", { command: "cd .. && rm passwd" }))).toBe("block");
    expect(verdict(v2("terminal", { command: "cd src && rm old.ts" }))).toBe("allow");
  });

  test("a redirect target without a slash counts", () => {
    expect(verdict(v2("terminal", { command: "cd ..; echo x > hosts" }))).toBe("block");
  });

  test("a line the parser cannot split is treated as outside the workspace", () => {
    expect(verdict(v2("terminal", { command: "echo 'unterminated" }))).toBe("block");
  });
});

describe("operand forms that point outside (phase 2 review)", () => {
  test.each([
    ["cp evil $T/cron.d/x"],
    ["cp evil $(echo /etc)/x"],
    ["cp evil --target-directory=/etc"],
    ["dd if=evil of=/etc/x"],
    ["tar -C/etc -xf a.tar"],
    ["gcc -o/usr/local/bin/x a.c"],
    ["cp evil /et?/x"],
  ])("%s is outside the workspace", (command) => {
    expect(verdict(v2("terminal", { command }))).toBe("block");
  });

  test.each([["cp a.txt b.txt"], ["dd if=a of=b"], ["git commit -m wip"], ["tar -xf a.tar"]])("%s stays inside", (command) => {
    expect(verdict(v2("terminal", { command }))).toBe("allow");
  });
});

describe("shell operands from the live cwd, and expanded forms (phase 2 review)", () => {
  test("a relative operand resolves against the live cwd, the boundary stays the workspace", () => {
    const mapped = toCoreCalls({ tool: "terminal", toolset: "", args: { command: "rm passwd" }, cwd: "/ahtest/etc", combinedInput: null }, { home, sessionId: "s" as SessionID, callId: "c" });
    const call = v2CallOf(mapped.calls[0]!, { capability: "shell", toolset: "", home, workspace: WS, cwd: "/ahtest/etc", at: 0 });
    expect(verdict(call)).toBe("block");
  });

  test.each([["cp a {/etc,b}/x"], ["cp a ~root/x"], ["cp a ~+/../x"], ["dd if=a of=../x"], ["tar -C.. -xf a.tar"], ["make DESTDIR=~/x"]])("%s is outside", (command) => {
    expect(verdict(v2("terminal", { command }))).toBe("block");
  });
});
