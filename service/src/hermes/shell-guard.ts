import fs from "node:fs";
import path from "node:path";
import { expandHome, parseShell, type ShellSegment } from "../adapter/shell.ts";

const GLOB = /[*?[]/;
const MAX_BRACE_WORDS = 64;
const NEVER = /(?!)/;
const ANY = /[\s\S]*/;

export interface ShellGuardContext {
  readonly cwd: string;
  readonly home: string;
  readonly dir: string;
}

// Bash's {a..e} and {1..9} brace sequences (no step), capped like brace lists.
function sequence(body: string): string[] | null {
  const m = /^(-?\d+|[A-Za-z])\.\.(-?\d+|[A-Za-z])(?:\.\.(-?\d+))?$/.exec(body);
  if (!m) return null;
  const step = Math.max(1, Math.abs(Number(m[3] ?? 1)));
  const numeric = /\d/.test(m[1]!) && /\d/.test(m[2]!);
  const from = numeric ? Number(m[1]) : m[1]!.charCodeAt(0);
  const to = numeric ? Number(m[2]) : m[2]!.charCodeAt(0);
  const out: string[] = [];
  for (let n = from; out.length < MAX_BRACE_WORDS && (from <= to ? n <= to : n >= to); n += from <= to ? step : -step) out.push(numeric ? String(n) : String.fromCharCode(n));
  return out;
}

// Any path component that is, or can glob to, the protected directory's name counts wherever it
// sits, so a start the parser cannot know ($(echo ~), ~+, ~user, a failed cd) does not hide it.
function namesComponent(word: string, name: string): boolean {
  return word.split("/").some((part) => (GLOB.test(part) ? componentRegex(part).test(name) : part.toLowerCase() === name.toLowerCase()));
}

function unknownSequence(word: string): boolean {
  for (const m of word.matchAll(/\{([^{}]*\.\.[^{}]*)\}/g)) if (sequence(m[1]!) === null) return true;
  return false;
}

function nestedBraces(word: string): boolean {
  let depth = 0;
  for (const c of word) {
    if (c === "{" && ++depth > 1) return true;
    if (c === "}") depth = Math.max(0, depth - 1);
  }
  return false;
}

function expandBraces(word: string, out: string[] = []): string[] {
  if (out.length >= MAX_BRACE_WORDS) return out;
  const open = word.indexOf("{");
  const close = open < 0 ? -1 : word.indexOf("}", open);
  const body = close < 0 ? "" : word.slice(open + 1, close);
  const choices = body.includes(",") ? body.split(",") : sequence(body);
  if (open < 0 || close < 0 || choices === null) {
    out.push(word);
    return out;
  }
  for (const choice of choices) expandBraces(word.slice(0, open) + choice + word.slice(close + 1), out);
  return out;
}

const POSIX_CLASSES: Readonly<Record<string, string>> = { alpha: "a-zA-Z", lower: "a-z", upper: "A-Z", digit: "0-9", alnum: "a-zA-Z0-9", xdigit: "0-9a-fA-F" };

function componentRegex(pattern: string): RegExp {
  const glob = pattern.replace(/\[:([a-z]+):\]/g, (m, name: string) => POSIX_CLASSES[name] ?? m).replace(/\[([=.])(.)\1\]/g, "$2");
  if (/\[[:=.]/.test(glob)) return ANY;
  let source = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*") source += "[^/]*";
    else if (c === "?") source += "[^/]";
    else if (c === "[") {
      const end = glob.indexOf("]", i + 2);
      if (end < 0) source += "\\[";
      else {
        const inner = glob.slice(i + 1, end).replace(/^!/, "^").replace(/[\\\]]/g, "\\$&");
        source += `[${inner}]`;
        i = end;
      }
    } else source += c.replace(/[.+^${}()|\\]/g, "\\$&");
  }
  try {
    return new RegExp(`^${source}$`, "i");
  } catch {
    return NEVER;
  }
}

function reaches(word: string, dir: string): boolean {
  const target = word.toLowerCase();
  const root = dir.toLowerCase();
  if (!GLOB.test(word)) return target === root || target.startsWith(`${root}/`);
  const parts = word.split("/");
  const dirParts = dir.split("/");
  if (parts.length < dirParts.length) return false;
  return dirParts.every((part, i) => componentRegex(parts[i] ?? "").test(part));
}

// A word whose path is only partly known (a variable, substitution or backtick) reaches the
// directory when its known start leads there: `~/$D/x`, `.arm$X/x` from home.
function dynamicReaches(word: string, cwd: string | null, dir: string): boolean {
  const cut = word.search(/[$`]/);
  if (cut < 0) return false;
  const prefix = word.slice(0, cut);
  if (!prefix.includes("/") && prefix === "") return false;
  const joined = path.isAbsolute(prefix) ? prefix : cwd ? `${cwd}/${prefix}` : null;
  if (joined === null) return false;
  const absolute = path.normalize(joined);
  return dir.toLowerCase().startsWith(absolute.toLowerCase());
}

// A glob the shell expands in a folder that resolves outside ~/.armoriq, and not above it, reaches
// the directory only through a symlink there, as a plain path would; its name alone does not count.
// Proven only for a plain command: read-only programs (no cd, set, shopt, ln, shells, find or
// wrappers), no comment, expansion, escape, double quote, redirection or bracket, and single quotes
// only around text with no glob. The glob must sit in the last component and match an entry
// (an unmatched glob is passed on as text).
const READ_ONLY = new Set(["ls", "printf", "echo", "cat", "head", "tail", "wc", "du", "file", "stat", "grep", "rg", "sort", "uniq"]);
const GIT_READ = new Set(["status", "diff", "log", "show", "ls-files"]);
const PLAIN_TEXT = /^[\w\s./*?,=:+%@&|;-]*$/;

function plainCommand(command: string, segments: readonly ShellSegment[]): boolean {
  if (/globignore/i.test(command) || !PLAIN_TEXT.test(command.replace(/'[^'*?[]*'/g, "q"))) return false;
  return segments.every((s) => {
    if (s.dynamic || s.stdin || s.raw.length !== s.argv.length || s.redirects.length > 0 || s.inputs.length > 0) return false;
    const [program = "", sub = ""] = s.argv;
    if (program === "printf" && s.argv.some((word) => word.startsWith("-v"))) return false;
    return READ_ONLY.has(program) || (program === "git" && GIT_READ.has(sub));
  });
}

function anchoredGlob(word: string, ctx: ShellGuardContext): boolean {
  if (!path.isAbsolute(ctx.cwd) || !GLOB.test(word)) return false;
  const folder = path.dirname(word);
  const last = path.basename(word);
  if (GLOB.test(folder) || last.startsWith(".") || folder.split("/").includes("..")) return false;
  try {
    const guarded = realOr(ctx.dir).toLowerCase();
    const outside = (target: string): boolean => {
      const real = fs.realpathSync(target).toLowerCase();
      return guarded !== real && !guarded.startsWith(`${real}/`) && !real.startsWith(`${guarded}/`);
    };
    const base = path.resolve(ctx.cwd, folder);
    if (!outside(base)) return false;
    const pattern = componentRegex(last);
    // Every entry the glob could expand to, dot-names included, must resolve outside as well.
    const matches = fs.readdirSync(base).filter((entry) => pattern.test(entry));
    return matches.some((entry) => !entry.startsWith(".")) && matches.every((entry) => outside(path.join(base, entry)));
  } catch {
    return false;
  }
}

function realOr(dir: string): string {
  try {
    return fs.realpathSync(dir);
  } catch {
    return dir;
  }
}

function wordReaches(word: string, cwd: string | null, ctx: ShellGuardContext, plain = false): boolean {
  if (word.includes("{") && (/armoriq/i.test(word) || nestedBraces(word) || unknownSequence(word))) return true;
  const home = expandHome(word, ctx.home);
  if (dynamicReaches(home, cwd, ctx.dir)) return true;
  const expansions = expandBraces(home);
  if (expansions.length >= MAX_BRACE_WORDS) return true;
  const name = path.basename(ctx.dir);
  for (const expanded of expansions) {
    const anchored = plain && expanded === word && anchoredGlob(word, ctx);
    if (!anchored && namesComponent(expanded, name)) return true;
    const absolute = path.isAbsolute(expanded) ? path.normalize(expanded) : cwd ? path.join(cwd, expanded) : null;
    if (absolute !== null && reaches(absolute, ctx.dir)) return true;
  }
  return false;
}

export function shellNamesDir(command: string, ctx: ShellGuardContext): boolean {
  const parsed = parseShell(command, { cwd: ctx.cwd, home: ctx.home });
  if (!parsed.ok) {
    // Bash still runs the lines before one it cannot parse, so each line is checked on its own.
    const lines = command.split("\n");
    if (lines.length > 1) return lines.some((line) => shellNamesDir(line, ctx));
    return command.split(/\s+/).some((token) => wordReaches(token.replace(/["'`<>|;&()]/g, ""), ctx.cwd, ctx));
  }
  const plain = plainCommand(command, parsed.segments);
  for (const segment of parsed.segments) {
    for (const word of [...segment.argv, ...segment.redirects, ...segment.inputs]) {
      if (wordReaches(word, segment.cwd, ctx, plain)) return true;
    }
  }
  return false;
}
