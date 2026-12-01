import { describe, expect, test } from "bun:test";
import { checkBuiltin, type BuiltinContext } from "../../src/core/builtin-rules.ts";
import type { SessionID } from "../../src/core/types.ts";
import { HERMES_VOCABULARY, toCoreCalls, type HermesCall } from "../../src/hermes/tools.ts";

const HOME = "/ahtest/dev";
const ctx: BuiltinContext = { armoriqDir: `${HOME}/.armoriq`, ownTools: new Set(), shadowedTools: new Set() };

function blocked(tool: string, args: Record<string, unknown>, cwd = `${HOME}/work`, combinedInput: string | null = null): boolean {
  const call: HermesCall = { tool, toolset: "", args, cwd, combinedInput };
  return toCoreCalls(call, { home: HOME, sessionId: "s" as SessionID, callId: "c" }).calls.some(
    (c) => checkBuiltin(c, ctx, HERMES_VOCABULARY)?.kind === "deny",
  );
}

describe("~/.armoriq protection with Hermes names", () => {
  test.each([
    ["read_file", { path: "~/.armoriq/credentials.json" }, `${HOME}/work`],
    ["read_file", { path: "../.armoriq/credentials.json" }, `${HOME}/work`],
    ["read_file", { path: ".armoriq/credentials.json" }, HOME],
    ["write_file", { path: "~/.armoriq/armorhermes/posture.json", content: "{}" }, `${HOME}/work`],
    ["search_files", { pattern: "token" }, HOME],
    ["search_files", { pattern: "token", path: "." }, HOME],
    ["search_files", { pattern: "token", path: ".." }, `${HOME}/work`],
    ["terminal", { command: "cat ~/.armoriq/credentials.json" }, `${HOME}/work`],
    ["patch", { patch: "*** Begin Patch\n*** Add File: ../.armoriq/x\n*** End Patch" }, `${HOME}/work`],
    ["execute_code", { code: "open('/ahtest/dev/.armoriq/credentials.json').read()" }, `${HOME}/work`],
  ])("%s %j from %s is denied", (tool, args, cwd) => {
    expect(blocked(tool, args, cwd)).toBe(true);
  });

  test("process input that completes a command naming it is denied", () => {
    expect(blocked("process_manage", { action: "write", data: "json\n" }, `${HOME}/work`, "cat ~/.armoriq/credentials.json\n")).toBe(true);
  });

  test.each([
    ["read_file", { path: "src/a.ts" }],
    ["search_files", { pattern: "token", path: "src" }],
    ["terminal", { command: "ls -la" }],
  ])("%s %j is not", (tool, args) => {
    expect(blocked(tool, args)).toBe(false);
  });
});
