import path from "node:path";
import { expandHome, hasBraceList, parseShell } from "../adapter/shell.ts";
import type { V2Call } from "../adapter/policy-v2.ts";
import type { Capability, ToolCall } from "../core/types.ts";
import { HERMES_VOCABULARY, realResolve } from "./tools.ts";

export interface V2CallOptions {
  readonly capability: Capability;
  readonly toolset: string;
  readonly home: string;
  readonly workspace: string | null;
  readonly cwd?: string;
  readonly userEmail?: string | undefined;
  readonly at: number;
}

const CAPABILITIES: Partial<Record<Capability, readonly string[]>> = {
  shell: ["shell"],
  write: ["file.write", "files"],
  read: ["file.read", "files"],
};

function homeRelative(p: string, home: string): string {
  return p === home ? "~" : p.startsWith(home + "/") ? `~${p.slice(home.length)}` : p;
}

function fileFacts(file: string, home: string, workspace: string | null): Record<string, unknown> {
  const derived: Record<string, unknown> = { path: homeRelative(file, home) };
  if (workspace !== null && path.isAbsolute(file)) {
    const relative = path.relative(workspace, file);
    derived.withinWorkspace = relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  }
  return derived;
}

function fileReadings(file: string, home: string, workspace: string | null): Record<string, unknown>[] {
  const primary = fileFacts(file, home, workspace);
  const readings = [primary];
  if (primary.path !== file) readings.push({ ...primary, path: file });
  if (workspace !== null && primary.withinWorkspace === true) {
    const relative = path.relative(workspace, file);
    if (relative) readings.push({ ...primary, path: relative });
  }
  return readings;
}

const UNKNOWN_OPERAND = (word: string): Record<string, unknown> => ({ path: word, withinWorkspace: false });

const names = (value: string): boolean => value.includes("/") || /^[.~]/.test(value) || /[$`]/.test(value);
const expandedByShell = (word: string): boolean => /[$`*?[]/.test(word) || hasBraceList(word) || /^~[^/]/.test(word);

// The path an argument names: the word itself, the value of key=value or --opt=value, or the value
// glued to a short option (-C/etc, -o/x). Null for options and URLs that name no path.
function operandOf(word: string): string | null {
  if (!word || word.includes("://")) return null;
  const eq = word.indexOf("=");
  if (eq > 0 && /^-{0,2}[A-Za-z][\w-]*$/.test(word.slice(0, eq))) {
    const value = word.slice(eq + 1);
    return names(value) ? value : null;
  }
  if (word.startsWith("-")) {
    const at = word.slice(1).search(/[/.~$`]/);
    return at > 0 && /^-[A-Za-z]+$/.test(word.slice(0, at + 1)) ? word.slice(at + 1) : null;
  }
  return word;
}

function shellFileFacts(command: string, cwd: string | null, home: string, workspace: string | null): Record<string, unknown>[] {
  const parsed = parseShell(command, { cwd, home });
  if (!parsed.ok) return workspace === null ? [] : [UNKNOWN_OPERAND(command)];
  const files = new Set<string>();
  const unknown: Record<string, unknown>[] = [];
  for (const segment of parsed.segments) {
    let options = true;
    for (const raw of [...segment.argv.slice(1), ...segment.redirects, ...segment.inputs]) {
      if (options && raw === "--") {
        options = false;
        continue;
      }
      const word = options ? operandOf(raw) : raw;
      if (word === null) continue;
      if (expandedByShell(word)) {
        if (workspace !== null) unknown.push(UNKNOWN_OPERAND(raw));
        continue;
      }
      const expanded = expandHome(word, home);
      if (path.isAbsolute(expanded)) files.add(realResolve(expanded) ?? path.normalize(expanded));
      else if (segment.cwd) files.add(realResolve(`${segment.cwd}/${expanded}`) ?? path.resolve(segment.cwd, expanded));
      else if (workspace !== null) unknown.push(UNKNOWN_OPERAND(word));
    }
  }
  return [...[...files].flatMap((file) => fileReadings(file, home, workspace)), ...unknown];
}

function capabilitiesOf(call: ToolCall, capability: Capability): string[] {
  if (call.tool === "web_search") return ["web.search"];
  if (call.tool === "web_extract") return ["web.fetch", "network"];
  if (call.tool === "delegate_task") return ["subagent"];
  return [...(CAPABILITIES[capability] ?? [])];
}

function mcpTarget(call: ToolCall, toolset: string): { server: string; tool: string } | null {
  if (!call.tool.startsWith("mcp__")) return null;
  const server = toolset.startsWith("mcp-") ? toolset.slice(4) : (HERMES_VOCABULARY.mcpServerCandidates(call.tool)[0] ?? "");
  const folded = HERMES_VOCABULARY.mcpServerCandidates(call.tool)[0] ?? "";
  return { server, tool: call.tool.slice(`mcp__${folded}__`.length) };
}

export function v2CallOf(call: ToolCall, options: V2CallOptions): V2Call {
  const { home, workspace } = options;
  const text = (k: string) => (typeof call.args[k] === "string" ? (call.args[k] as string) : undefined);
  const mcp = mcpTarget(call, options.toolset);
  const names = mcp ? [mcp.tool, call.tool] : HERMES_VOCABULARY.nameReadings(call.tool);
  const capabilities = capabilitiesOf(call, options.capability);
  const derived: Record<string, unknown> = {};
  const command = options.capability === "shell" ? text("command") : undefined;
  if (command !== undefined) derived.command = command;
  const files = HERMES_VOCABULARY.multiFileEdit(call) ?? (text("path") === undefined ? [] : [text("path")!]);
  const readings = files.flatMap((file) => fileReadings(file, home, workspace));
  if (readings[0]) Object.assign(derived, readings[0]);
  const url = text("url");
  if (url !== undefined) {
    derived.url = url;
    if (!capabilities.includes("network")) capabilities.push("network");
    try {
      derived.host = new URL(url).hostname;
    } catch {}
  }
  return {
    names: [...new Set(names)],
    ...(mcp ? { mcpServer: mcp.server } : {}),
    args: call.args,
    capabilities,
    derived,
    fileOperands: command !== undefined ? shellFileFacts(command, text("workdir") ?? options.cwd ?? workspace, home, workspace) : readings.slice(1),
    ...(options.userEmail ? { userEmail: options.userEmail } : {}),
    at: options.at,
  };
}
