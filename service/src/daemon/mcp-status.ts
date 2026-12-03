import { readFileSync } from "node:fs";
import path from "node:path";
import type { McpServerStatus } from "../adapter/mcp-gate.ts";
import { ensurePrivateDir, writeAtomic } from "./state.ts";

const STATUSES: ReadonlySet<string> = new Set(["approved", "denied", "pending"]);

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === "object" && value !== null && !Array.isArray(value);

// MCP approvals outlive the service, so a restart does not turn an approved
// server back into pending (which would block its tools again).
export function loadMcpStatus(file: string): Map<string, McpServerStatus> {
  const out = new Map<string, McpServerStatus>();
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return out;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return out;
  }
  if (!isRecord(raw) || !isRecord(raw.servers)) return out;
  for (const [name, status] of Object.entries(raw.servers)) {
    if (typeof status === "string" && STATUSES.has(status)) out.set(name, status as McpServerStatus);
  }
  return out;
}

// Called from /armor mcp approve and deny only, never from the hook path.
export function saveMcpStatus(file: string, decisions: ReadonlyMap<string, McpServerStatus>): void {
  const servers = Object.fromEntries([...decisions].sort(([a], [b]) => a.localeCompare(b)));
  ensurePrivateDir(path.dirname(file));
  writeAtomic(file, `${JSON.stringify({ servers })}\n`);
}
