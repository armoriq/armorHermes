import { describe, expect, test } from "bun:test";
import { parseShell } from "../../src/adapter/shell.ts";
import type { SessionID } from "../../src/core/types.ts";
import { parseDecideRequest } from "../../src/hermes/decide.ts";
import { shellNamesDir } from "../../src/hermes/shell-guard.ts";
import { HERMES_VOCABULARY as V, toCoreCalls } from "../../src/hermes/tools.ts";

const DIR = "/ahp/dev/.armoriq";
const names = (command: string) => shellNamesDir(command, { cwd: "/ahp/dev/ws", home: "/ahp/dev", dir: DIR });
const map = (tool: string, args: Record<string, unknown>) => toCoreCalls({ tool, toolset: "", args, cwd: "/ahtest/ws", combinedInput: null }, { home: "/ahtest", sessionId: "s" as SessionID, callId: "c" });

describe("phase 2 review, round 2", () => {
  test("a glob with an invalid range never throws, and later words are still checked", () => {
    expect(() => names("ls /ahp/dev/[z-a]* ~/.armoriq/credentials.json")).not.toThrow();
    expect(names("ls /ahp/dev/[z-a]* ~/.armoriq/credentials.json")).toBe(true);
    expect(names("ls /ahp/dev/[z-a]*")).toBe(false);
  });

  test("backslash-newline after an apostrophe inside double quotes is still joined", () => {
    const parsed = parseShell(`echo "it's"; cat ~/.armo\\\nriq/credentials.json`, { cwd: "/ws", home: "/ahp/dev" });
    expect(parsed.ok && parsed.segments[1]?.argv[1]).toBe("~/.armoriq/credentials.json");
    expect(names(`echo "it's"; cat ~/.armo\\\nriq/credentials.json`)).toBe(true);
    expect(parseShell(`echo 'a\\\nb'`, { cwd: "/ws", home: "/h" }).ok).toBe(true);
  });

  test("braces nested or too many to expand still count when they spell armoriq", () => {
    expect(names("cat ~/{a,{.armoriq,b}}/k")).toBe(true);
    expect(names(`cat ~/{${Array.from({ length: 70 }, () => "x").join(",")},.armoriq}/k`)).toBe(true);
  });

  test("V4A parsing stays linear on long whitespace runs", () => {
    const line = `*** Move File: a${" ".repeat(200_000)}`;
    const started = performance.now();
    map("patch", { patch: `${line}\n*** Update File: b${" ".repeat(200_000)}x` });
    expect(performance.now() - started).toBeLessThan(500);
  });

  test("V4A move and strip still read like Python", () => {
    const [c] = map("patch", { patch: "*** Move File:\u0085 a.ts  ->  /ahtmp/b.ts\u001c\n*** Update File: \u0085c.ts\u0085" }).calls;
    expect(V.multiFileEdit(c!)).toEqual(["/ahtest/ws/a.ts", "/ahtmp/b.ts", "/ahtest/ws/c.ts"]);
  });

  test("requests with no ids at all get their own session, not a shared one", () => {
    const req = (ids: object) => parseDecideRequest({ tool: "terminal", args: {}, cwd: "/ws", workspace: "/ws", ids });
    const a = req({});
    const b = req({});
    expect(typeof a !== "string" && typeof b !== "string" && a.ids.conversation_id !== b.ids.conversation_id).toBe(true);
  });
});
