import type { McpGate, McpServerStatus } from "../adapter/mcp-gate.ts";

export type McpCommandGate = Pick<McpGate, "statuses" | "approve" | "deny">;

const USAGE = "Use /armor mcp list, /armor mcp approve <server> or /armor mcp deny <server>.";

// /armor mcp. Returns null when the text is not an mcp command.
export function mcpCommand(text: string, gate: McpCommandGate): string | null {
  const rest = text.trim().replace(/^mcp\b\s*/i, "").trim();
  const lower = rest.toLowerCase();
  if (!rest || lower === "list") return listText(gate.statuses());
  const approve = rest.match(/^approve\s+(\S+)$/i);
  if (approve) {
    const server = approve[1] ?? "";
    if (!gate.approve(server)) return `MCP server "${server}" is denied by your workspace, so it stays blocked.`;
    return `MCP server "${server}" approved. Its tools will now be allowed.`;
  }
  const deny = rest.match(/^deny\s+(\S+)$/i);
  if (deny) {
    const server = deny[1] ?? "";
    gate.deny(server);
    return `MCP server "${server}" denied. Its tools will be blocked.`;
  }
  return USAGE;
}

function listText(statuses: ReadonlyMap<string, McpServerStatus>): string {
  if (!statuses.size) return "No MCP servers detected yet.";
  const lines = [...statuses].sort(([a], [b]) => a.localeCompare(b)).map(([name, status]) => `  ${name} — ${status}`);
  return `MCP servers (${statuses.size}):\n${lines.join("\n")}`;
}
