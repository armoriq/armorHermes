import { describe, expect, test } from "bun:test";
import type { McpServerStatus } from "../../src/adapter/mcp-gate.ts";
import { mcpCommand } from "../../src/hermes/mcp-commands.ts";

function gate(initial: [string, McpServerStatus][] = []) {
  const statuses = new Map<string, McpServerStatus>(initial);
  return {
    statuses: () => statuses,
    approve: (server: string) => (server === "blocked" ? false : (statuses.set(server, "approved"), true)),
    deny: (server: string) => statuses.set(server, "denied"),
  };
}

describe("/armor mcp", () => {
  test("approve says when the workspace denied the server", () => {
    expect(mcpCommand("mcp approve blocked", gate())).toBe('MCP server "blocked" is denied by your workspace, so it stays blocked.');
  });

  test("an empty registry says so", () => {
    expect(mcpCommand("mcp list", gate())).toBe("No MCP servers detected yet.");
    expect(mcpCommand("mcp", gate())).toBe("No MCP servers detected yet.");
  });

  test("list shows every server sorted with its status", () => {
    const text = mcpCommand("mcp list", gate([["zeta", "denied"], ["alpha", "approved"]]));
    expect(text).toBe("MCP servers (2):\n  alpha — approved\n  zeta — denied");
  });

  test("approve and deny change the status and say what will happen", () => {
    const g = gate([["github", "pending"]]);
    expect(mcpCommand("mcp approve github", g)).toBe('MCP server "github" approved. Its tools will now be allowed.');
    expect(g.statuses().get("github")).toBe("approved");
    expect(mcpCommand("mcp deny github", g)).toContain("blocked");
    expect(g.statuses().get("github")).toBe("denied");
  });

  test("a new server can be approved before it is seen", () => {
    const g = gate();
    mcpCommand("mcp approve filesystem", g);
    expect(g.statuses().get("filesystem")).toBe("approved");
  });

  test("an unknown subcommand shows usage", () => {
    expect(mcpCommand("mcp maybe", gate())).toContain("Use /armor mcp list");
  });
});
