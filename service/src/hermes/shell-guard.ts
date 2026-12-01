import path from "node:path";
import { expandHome, parseShell } from "../adapter/shell.ts";

const GLOB = /[*?[]/;
const MAX_BRACE_WORDS = 64;
const NEVER = /(?!)/;

export interface ShellGuardContext {
  readonly cwd: string;
  readonly home: string;
  readonly dir: string;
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
  if (open < 0 || close < 0 || !body.includes(",")) {
    out.push(word);
    return out;
  }
  for (const choice of body.split(",")) expandBraces(word.slice(0, open) + choice + word.slice(close + 1), out);
  return out;
}

function componentRegex(glob: string): RegExp {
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

export function shellNamesDir(command: string, ctx: ShellGuardContext): boolean {
  const parsed = parseShell(command, { cwd: ctx.cwd, home: ctx.home });
  if (!parsed.ok) return false;
  for (const segment of parsed.segments) {
    for (const word of [...segment.argv, ...segment.redirects]) {
      if (word.includes("{") && (/armoriq/i.test(word) || nestedBraces(word))) return true;
      const expansions = expandBraces(expandHome(word, ctx.home));
      if (expansions.length >= MAX_BRACE_WORDS) return true;
      for (const expanded of expansions) {
        const absolute = path.isAbsolute(expanded) ? path.normalize(expanded) : segment.cwd ? path.join(segment.cwd, expanded) : null;
        if (absolute !== null && reaches(absolute, ctx.dir)) return true;
      }
    }
  }
  return false;
}
