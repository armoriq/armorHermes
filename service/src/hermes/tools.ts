import { lstatSync, readlinkSync } from "node:fs";
import path from "node:path";
import type { ProductConfig, ToolVocabulary } from "../core/product.ts";
import type { Capability, SessionID, ToolCall } from "../core/types.ts";

export type Args = Readonly<Record<string, unknown>>;

export interface HermesCall {
  readonly tool: string;
  readonly toolset: string;
  readonly args: Args;
  readonly cwd: string;
  readonly combinedInput: string | null;
}

export interface MappedCall {
  readonly calls: ToolCall[];
  readonly uncheckable: string | null;
}

export interface CallContext {
  readonly home: string;
  readonly sessionId: SessionID;
  readonly callId: string;
}

const OWN_TOOLSET = "armoriq";
const MCP_PREFIX = "mcp__";
const MCP_TOOLSET_PREFIX = "mcp-";

const CAPABILITY: ReadonlyMap<string, Capability> = new Map([
  ["terminal", "shell"],
  ["process_manage", "shell"],
  ["execute_code", "shell"],
  ["computer_use", "shell"],
  ["write_file", "write"],
  ["patch", "write"],
  ["skill_manage", "write"],
  ["memory", "write"],
  ["cronjob_manage", "write"],
  ["browser_vault", "write"],
  ["read_file", "read"],
  ["search_files", "read"],
  ["session_search", "read"],
  ["vision_analyze", "read"],
  ["web_search", "web"],
  ["web_extract", "web"],
  ["browser_cdp", "web"],
  ["browser_dialog", "web"],
  ["browser_exec", "web"],
  ["delegate_task", "other"],
]);

const SHELL_TOOLS = ["terminal", "process_manage", "execute_code"];
const BROWSER_TOOLS = ["browser_cdp", "browser_dialog", "browser_exec"];

const ALIASES: ReadonlyMap<string, string> = new Map([
  ["bash", "terminal"],
  ["shell", "terminal"],
  ["write", "write_file"],
  ["edit", "patch"],
  ["multiedit", "patch"],
  ["apply_patch", "patch"],
  ["notebookedit", "patch"],
  ["read", "read_file"],
  ["notebookread", "read_file"],
  ["grep", "search_files"],
  ["glob", "search_files"],
  ["ls", "search_files"],
  ["list", "search_files"],
  ["webfetch", "web_extract"],
  ["websearch", "web_search"],
  ["task", "delegate_task"],
  ["agent", "delegate_task"],
  ["computeruse", "computer_use"],
]);

const CLAUDE_NAMES: ReadonlyMap<string, string> = new Map([
  ["terminal", "Bash"],
  ["process_manage", "Bash"],
  ["execute_code", "Bash"],
  ["write_file", "Write"],
  ["patch", "Edit"],
  ["read_file", "Read"],
  ["search_files", "Grep"],
  ["web_search", "WebSearch"],
  ["web_extract", "WebFetch"],
  ["delegate_task", "Task"],
  ["computer_use", "ComputerUse"],
  ...BROWSER_TOOLS.map((t): [string, string] => [t, "Browser"]),
]);

const V4A_FILE = /^\*\*\*\s*(?:Update|Add|Delete)\s+File:\s*([^\n]+)/;
const V4A_MOVE = /^\*\*\*\s*Move\s+File:\s*([^\n]+?)\s*->\s*([^\n]+)/;
const PATCH_PATHS = "patchPaths";

export function capabilityOf(tool: string, toolset: string): Capability {
  if (toolset === OWN_TOOLSET) return "other";
  if (toolset.startsWith(MCP_TOOLSET_PREFIX) || tool.startsWith(MCP_PREFIX)) return "mcp";
  return CAPABILITY.get(tool) ?? (tool.startsWith("browser_") ? "web" : "other");
}

function canonical(name: string): string {
  const lower = name.trim().toLowerCase();
  return ALIASES.get(lower) ?? lower;
}

function policyNames(value: string): string[] {
  const lower = value.trim().toLowerCase();
  const names = new Set([lower, canonical(lower)]);
  if (names.has("terminal")) SHELL_TOOLS.forEach((t) => names.add(t));
  if (names.has("write_file")) names.add("patch");
  if (lower === "browser") BROWSER_TOOLS.forEach((t) => names.add(t));
  return [...names];
}

function mcpServerCandidates(tool: string): string[] {
  if (!tool.startsWith(MCP_PREFIX)) return [""];
  const rest = tool.slice(MCP_PREFIX.length);
  const out: string[] = [];
  for (let i = rest.indexOf("__"); i > 0; i = rest.indexOf("__", i + 1)) out.push(rest.slice(0, i));
  return out.length ? out : [""];
}

function stringList(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((v) => typeof v === "string") ? value : null;
}

export const HERMES_VOCABULARY: ToolVocabulary = {
  readOnly: new Set(["read_file", "search_files", "session_search", "vision_analyze"]),
  native: new Set(CAPABILITY.keys()),
  canonical,
  policyNames,
  nameReadings: (tool) => {
    const claude = CLAUDE_NAMES.get(tool);
    return claude ? [tool, claude] : [tool];
  },
  mcpServerCandidates,
  mcpServerNames: (server) => [...new Set([server, server.toLowerCase(), server.replace(/[^A-Za-z0-9_]/g, "_").toLowerCase()])],
  pathFields: new Map([
    ["read_file", ["path"]],
    ["write_file", ["path"]],
    ["search_files", ["path"]],
    ["terminal", ["command", "workdir"]],
    ["process_manage", ["command"]],
    ["execute_code", ["code"]],
  ]),
  searchRoot: (call) => (call.tool === "search_files" && typeof call.args.path === "string" ? call.args.path : null),
  multiFileEdit: (call) => (call.tool === "patch" ? stringList(call.args[PATCH_PATHS]) : null),
  args: { command: ["command"], path: ["path"], url: ["url"] },
};

export const HERMES: ProductConfig = {
  slug: "armorhermes",
  agentId: "hermes",
  childSessionKey: "_hermes_session",
  titleSource: "hermes-session-title",
  tools: HERMES_VOCABULARY,
};

const MAX_LINKS = 40;

export function realResolve(start: string): string | null {
  const parts = start.split(path.sep);
  let resolved: string = path.sep;
  let links = 0;
  while (parts.length > 0) {
    const part = parts.shift()!;
    if (part === "" || part === ".") continue;
    if (part === "..") {
      resolved = path.dirname(resolved);
      continue;
    }
    const next = path.join(resolved, part);
    let isLink: boolean;
    try {
      isLink = lstatSync(next).isSymbolicLink();
    } catch {
      return path.join(next, ...parts);
    }
    if (!isLink) {
      resolved = next;
      continue;
    }
    if (++links > MAX_LINKS) return null;
    const target = readlinkSync(next);
    if (path.isAbsolute(target)) resolved = path.sep;
    parts.unshift(...target.split(path.sep));
  }
  return resolved;
}

function resolvePath(raw: string, cwd: string, home: string): string | null {
  if (raw.startsWith("~") && raw !== "~" && !raw.startsWith("~/")) return null;
  const expanded = raw.startsWith("~") ? home + raw.slice(1) : raw;
  return realResolve(path.isAbsolute(expanded) ? expanded : `${cwd}${path.sep}${expanded}`);
}

function v4aPaths(patch: string): string[] {
  const out: string[] = [];
  for (const line of patch.split("\n").map((l) => l.replace(/\r$/, ""))) {
    const move = V4A_MOVE.exec(line);
    const single = move ? null : V4A_FILE.exec(line);
    if (move) out.push(move[1]!.trim(), move[2]!.trim());
    else if (single) out.push(single[1]!.trim());
  }
  return out.filter(Boolean);
}

function hermesArgs(call: HermesCall, home: string): { args: Record<string, unknown>; uncheckable: string | null } {
  const { [PATCH_PATHS]: _patchPaths, url: _url, ...rest } = call.args;
  const args: Record<string, unknown> = call.tool === "web_extract" ? rest : { ...rest, ...(_url === undefined ? {} : { url: _url }) };
  let uncheckable: string | null = null;
  const resolve = (raw: string): string => {
    const resolved = resolvePath(raw, call.cwd, home);
    if (resolved === null) uncheckable ??= `${raw} cannot be resolved (another user's home or a symlink loop)`;
    return resolved ?? raw;
  };
  const hasText = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
  if (hasText(args.path)) args.path = resolve(args.path);
  if (call.tool === "search_files" && !hasText(call.args.path)) args.path = resolve(".");
  if (call.tool === "terminal" && hasText(args.workdir)) args.workdir = resolve(args.workdir);
  if (call.tool === "process_manage") {
    delete args.command;
    if (call.combinedInput !== null) args.command = call.combinedInput;
  }
  if (call.tool === "patch") {
    const single = typeof args.path === "string" ? [args.path] : [];
    const v4a = typeof call.args.patch === "string" ? v4aPaths(call.args.patch).map(resolve) : [];
    args[PATCH_PATHS] = [...single, ...v4a];
  }
  return { args, uncheckable };
}

export function toCoreCalls(call: HermesCall, ctx: CallContext): MappedCall {
  const tool = call.tool.startsWith(MCP_PREFIX) ? call.tool.toLowerCase() : call.tool;
  const { args, uncheckable } = hermesArgs(call, ctx.home);
  const base = { sessionId: ctx.sessionId, callId: ctx.callId, tool };
  const raw = call.args.urls;
  const urls = call.tool !== "web_extract" ? [] : Array.isArray(raw) ? raw.map(String) : typeof raw === "string" ? [raw] : [];
  const calls = urls.length > 0 ? urls.map((url) => ({ ...base, args: { ...args, url } })) : [{ ...base, args }];
  return { calls, uncheckable };
}
