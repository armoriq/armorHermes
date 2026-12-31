import { lstatSync, readlinkSync, realpathSync } from "node:fs";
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
  readonly workspace?: string;
  readonly processCwd?: string | null;
  readonly hermesHome?: string | null;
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
  ["browser_exec", "shell"],
  ["delegate_task", "other"],
]);

const SHELL_TOOLS = ["terminal", "process_manage", "execute_code", "browser_exec"];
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

// Python's \s, which Hermes' patch parser uses: JS \s plus \x1c-\x1f and \x85.
const PY_WS = "[\\s\\x1c-\\x1f\\x85]";
const V4A_FILE_HEAD = new RegExp(`^\\*\\*\\*${PY_WS}*(?:Update|Add|Delete)${PY_WS}+File:`);
const V4A_MOVE_HEAD = new RegExp(`^\\*\\*\\*${PY_WS}*Move${PY_WS}+File:`);
const PY_SPACE = new RegExp(`^${PY_WS}$`);
const V4A_MARKER = new RegExp(`^\\*\\*\\*${PY_WS}*(?:Begin${PY_WS}+Patch|End${PY_WS}+Patch|End${PY_WS}+of${PY_WS}+File)${PY_WS}*$`);
const TERMINAL_CONTROL = /[\x00-\x08\x0b-\x1f\x7f]/;
const SCHEME_GAP = /^([A-Za-z][A-Za-z0-9+.-]*:\/\/)\s+/;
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

const foldServer = (server: string): string => server.replace(/[^A-Za-z0-9_]/g, "_").toLowerCase();

// The server and tool ArmorIQ signs for an `mcp__server__tool` name, or null for any other name. The server is
// the longest candidate that matches a known server (returned under its real name), else the first candidate.
export function mcpPair(tool: string, servers: Iterable<string>): { mcp: string; tool: string } | null {
  if (!tool.toLowerCase().startsWith(MCP_PREFIX)) return null;
  const candidates = mcpServerCandidates(tool.toLowerCase());
  const known = new Map([...servers].map((server) => [foldServer(server), server]));
  const match = candidates.filter((c) => c !== "" && known.has(c)).sort((a, b) => b.length - a.length)[0];
  const folded = match ?? candidates[0] ?? "";
  if (folded === "") return null;
  const name = tool.slice(MCP_PREFIX.length + folded.length + 2);
  if (name === "") return null;
  return { mcp: match === undefined ? tool.slice(MCP_PREFIX.length, MCP_PREFIX.length + folded.length) : known.get(match)!, tool: name };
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
    ["browser_exec", ["code"]],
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

function onDisk(existing: string): string {
  try {
    return realpathSync.native(existing);
  } catch {
    return existing;
  }
}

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
      resolved = next;
      continue;
    }
    if (!isLink) {
      resolved = onDisk(next);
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

function pyStrip(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && PY_SPACE.test(text[start]!)) start++;
  while (end > start && PY_SPACE.test(text[end - 1]!)) end--;
  return text.slice(start, end);
}

// Hermes' `Move File:\s*(.+?)\s*->\s*(.+)` and `File:\s*(.+)`, then .strip(), without backtracking.
function v4aLine(line: string): string[] | null {
  const move = V4A_MOVE_HEAD.exec(line);
  if (move) {
    const rest = line.slice(move[0].length);
    let lead = 0;
    while (lead < rest.length && PY_SPACE.test(rest[lead]!)) lead++;
    const body = rest.slice(lead);
    let arrow = body.indexOf("->", 1);
    if ((arrow < 0 || arrow + 2 >= body.length) && lead > 0 && body.startsWith("->")) arrow = 0;
    if (arrow < 0 || arrow + 2 >= body.length) return null;
    return [pyStrip(body.slice(0, arrow)), pyStrip(body.slice(arrow + 2))];
  }
  const single = V4A_FILE_HEAD.exec(line);
  if (single && single[0].length < line.length) return [pyStrip(line.slice(single[0].length))];
  return null;
}

function v4aPaths(patch: string): { paths: string[]; unknown: boolean } {
  const paths: string[] = [];
  let unknown = false;
  for (const line of patch.split("\n").map((l) => l.replace(/\r$/, ""))) {
    const found = v4aLine(line);
    if (found) paths.push(...found);
    else if (line.startsWith("***") && !V4A_MARKER.test(line)) unknown = true;
  }
  return { paths: paths.filter(Boolean), unknown };
}

export function urlOf(item: unknown): string | null {
  const value = isRecord(item) ? item.url || item.href : item;
  if (typeof value !== "string" || !value.trim()) return null;
  const repaired = value.trim().replace(SCHEME_GAP, "$1");
  try {
    const url = new URL(repaired);
    return url.protocol === "http:" || url.protocol === "https:" ? repaired : null;
  } catch {
    return null;
  }
}

const shellQuote = (word: string): string => (/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`);
const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> => typeof v === "object" && v !== null && !Array.isArray(v);
const hasText = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";

type Extra = { readonly tool: string; readonly args: Record<string, unknown> };

function hermesArgs(call: HermesCall, home: string): { args: Record<string, unknown>; extras: Extra[]; uncheckable: string | null } {
  const { [PATCH_PATHS]: _patchPaths, url: _url, ...rest } = call.args;
  const args: Record<string, unknown> = call.tool === "web_extract" ? rest : { ...rest, ...(_url === undefined ? {} : { url: _url }) };
  const extras: Extra[] = [];
  let uncheckable: string | null = null;
  const resolve = (raw: string): string => {
    const resolved = resolvePath(raw, call.cwd, home);
    if (resolved === null) uncheckable ??= `${raw} cannot be resolved (another user's home or a symlink loop)`;
    return resolved ?? raw;
  };
  const readAt = (raw: string): void => {
    const bases = raw.startsWith("~") || path.isAbsolute(raw) ? [call.cwd] : [...new Set([call.cwd, call.workspace ?? call.cwd, call.processCwd ?? call.cwd])];
    for (const base of bases) {
      const resolved = resolvePath(raw, base, home);
      if (resolved === null) uncheckable ??= `${raw} cannot be resolved (another user's home or a symlink loop)`;
      else extras.push({ tool: "read_file", args: { path: resolved } });
    }
  };
  const target = (value: unknown): void => {
    if (!hasText(value)) return;
    const text = value.trim();
    if (text.startsWith("data:")) return;
    if (/^file:\/\//i.test(text)) readAt(text.slice("file://".length));
    else if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(text)) {
      const url = urlOf(text);
      if (url) extras.push({ tool: "web_extract", args: { url } });
      else uncheckable ??= `${text} is not a URL ArmorIQ can check`;
    } else readAt(text);
  };
  const targets = (value: unknown): void => {
    if (Array.isArray(value)) value.forEach(target);
    else target(value);
  };
  if (hasText(args.path)) args.path = resolve(args.path);
  if (call.tool === "search_files" && !hasText(call.args.path)) args.path = resolve(".");
  if (call.tool === "search_files" && hasText(call.args.path) && /[,\s]/.test(call.args.path.trim())) {
    const whole = call.args.path.trim();
    const parts = new Set([...whole.split(",").map((p) => p.trim()), ...whole.split(/[,\s]+/)]);
    for (const part of [...parts].filter(Boolean)) extras.push({ tool: "search_files", args: { ...rest, path: resolve(part) } });
  }
  if (call.tool === "terminal" && hasText(args.workdir)) args.workdir = resolve(args.workdir);
  if (call.tool === "process_manage") {
    delete args.command;
    if (call.combinedInput !== null) args.command = call.combinedInput;
    if (call.combinedInput !== null && TERMINAL_CONTROL.test(call.combinedInput)) uncheckable ??= "process input carries terminal control characters";
  }
  if (call.tool === "patch") {
    const single = typeof args.path === "string" ? [args.path] : [];
    const v4a = typeof call.args.patch === "string" ? v4aPaths(call.args.patch) : { paths: [], unknown: false };
    if (v4a.unknown) uncheckable ??= "the patch has a *** line that is not a patch header ArmorIQ can read";
    args[PATCH_PATHS] = [...single, ...v4a.paths.map(resolve)];
  }
  if (call.tool === "cronjob_manage") {
    const workdir = hasText(call.args.workdir) ? { workdir: resolve(call.args.workdir) } : {};
    for (const script of [call.args.script, call.args.monitor, call.args.monitor_script, call.args.monitor_url]) {
      if (!hasText(script)) continue;
      const text = script.trim();
      if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(text)) {
        target(text);
        continue;
      }
      const plain = !text.startsWith("~") && !path.isAbsolute(text);
      const file = plain && call.hermesHome ? (realResolve(path.join(call.hermesHome, "scripts", text)) ?? path.join(call.hermesHome, "scripts", text)) : resolve(text);
      extras.push({ tool: "terminal", args: { command: `${/\.(sh|bash)$/i.test(text) ? "bash" : "python3"} ${shellQuote(file)}`, ...workdir } });
    }
  }
  if (call.tool === "vision_analyze") target(call.args.image_url);
  if (call.tool === "video_analyze") target(call.args.video_url);
  if (call.tool === "delegate_task") {
    targets(call.args.images);
    if (Array.isArray(call.args.tasks)) for (const task of call.args.tasks) if (isRecord(task)) targets(task.images);
  }
  return { args, extras, uncheckable };
}

export function toCoreCalls(call: HermesCall, ctx: CallContext): MappedCall {
  const tool = call.tool.startsWith(MCP_PREFIX) ? call.tool.toLowerCase() : call.tool;
  const mapped = hermesArgs(call, ctx.home);
  let uncheckable = mapped.uncheckable;
  const base = { sessionId: ctx.sessionId, callId: ctx.callId };
  const raw = call.args.urls;
  const items = call.tool !== "web_extract" ? [] : Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : [];
  const urls: string[] = [];
  for (const item of items) {
    const url = urlOf(item);
    if (url) urls.push(url);
    else uncheckable ??= "a web_extract item is not a URL ArmorIQ can check";
  }
  const own = urls.length > 0 ? urls.map((url) => ({ ...base, tool, args: { ...mapped.args, url } })) : [{ ...base, tool, args: mapped.args }];
  return { calls: [...own, ...mapped.extras.map((extra) => ({ ...base, ...extra }))], uncheckable };
}
