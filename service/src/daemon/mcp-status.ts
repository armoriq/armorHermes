import { readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { McpServerStatus } from "../adapter/mcp-gate.ts";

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

// Called from the hook path, so it never blocks the decision.
export async function saveMcpStatus(file: string, statuses: ReadonlyMap<string, McpServerStatus>): Promise<void> {
  const servers = Object.fromEntries([...statuses].sort(([a], [b]) => a.localeCompare(b)));
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, `${JSON.stringify({ servers })}\n`, { mode: 0o600 });
  await rename(tmp, file);
}
