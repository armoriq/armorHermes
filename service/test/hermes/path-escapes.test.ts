import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync } from "node:fs";
import path from "node:path";
import { decideV2 } from "../../src/adapter/policy-v2.ts";
import { segmentedPolicy } from "../../src/adapter/shell-policy.ts";
import { compilePolicy } from "../../src/core/policy.ts";
import type { SessionID } from "../../src/core/types.ts";
import { shellNamesDir } from "../../src/hermes/shell-guard.ts";
import { capabilityOf, HERMES_VOCABULARY, toCoreCalls } from "../../src/hermes/tools.ts";
import { v2CallOf } from "../../src/hermes/v2-call.ts";
import { agentOf, doc, entry, ORG } from "../adapter/support/v2.ts";

const DIR = "/ahp/dev/.armoriq";
const WS = "/Users/dev/ws";
const insideOnly = () => agentOf([entry("Stay inside", "org", "active", doc("inside", ORG, "      terminal: allow\n", "allow", "  files:\n    allowOutsideWorkspace: false\n"))]);
const names = (command: string) => shellNamesDir(command, { cwd: "/ahp/dev/ws", home: "/ahp/dev", dir: DIR });
const map = (tool: string, args: Record<string, unknown>, cwd = "/ahtest/ws") => toCoreCalls({ tool, toolset: "", args, cwd, workspace: cwd, combinedInput: null }, { home: "/ahtest", sessionId: "s" as SessionID, callId: "c" });

describe("paths that reach outside the workspace", () => {
  test.each([
    ["D=$(printf .arm)oriq; cat ~/$D/c*"],
    ["cat ~/${X}${Y}/*"],
    ["cat ~/.ar?oriq/credentials.json\necho \""],
    ["cat < ~/.armor?q/c"],
  ])("%j is treated as reaching ~/.armoriq", (command) => {
    expect(names(command)).toBe(true);
  });

  test("ordinary commands with variables outside home are not", () => {
    expect(names("echo $PATH")).toBe(false);
    expect(names("cd src && make $TARGET")).toBe(false);
  });

  test("search_files with several paths judges each one", () => {
    const paths = map("search_files", { pattern: "KEY", path: "src ~/.hermes/.env,docs" }).calls.map((c) => c.args.path);
    expect(paths).toEqual(expect.arrayContaining(["/ahtest/ws/src ~/.hermes/.env", "/ahtest/ws/docs"]));
    expect(map("search_files", { pattern: "KEY", path: "src ~/.hermes/.env" }).calls.map((c) => c.args.path)).toEqual(expect.arrayContaining(["/ahtest/ws/src", "/ahtest/.hermes/.env"]));
  });

  test("a bash_program rule matches the program however it is written", () => {
    const c = compilePolicy({ schemaVersion: "armor.policy.v1", defaults: { decision: "allow" }, statements: [{ id: "f", effect: "forbid", action: { type: "bash_program", eq: "rm" } }] }, HERMES_VOCABULARY);
    if (!c.ok) throw new Error(c.error);
    const policy = segmentedPolicy(c.policy, { isShell: () => true, home: "/h" });
    for (const command of ["/bin/rm -rf x", "./rm x", "RM x", "echo hi && /bin/rm x", "sudo /bin/rm x"]) {
      expect(policy.evaluate({ sessionId: "s" as SessionID, callId: "c", tool: "terminal", args: { command } }).effect).toBe("forbid");
    }
  });

  test("a symlink after a missing directory and .. is still followed", () => {
    const root = realpathSync(mkdtempSync("/tmp/ah-tail-"));
    mkdirSync(path.join(root, "target"));
    symlinkSync(path.join(root, "target"), path.join(root, "l"));
    const [c] = map("write_file", { path: "nonexist/../l/authorized_keys", content: "x" }, root).calls;
    expect(c!.args.path).toBe(path.join(root, "target", "authorized_keys"));
  });

  const inside = agentOf([entry("Stay inside", "org", "active", doc("inside", ORG, "      terminal: allow\n", "allow", "  files:\n    allowOutsideWorkspace: false\n"))]);
  const verdict = (command: string) => {
    const m = toCoreCalls({ tool: "terminal", toolset: "", args: { command }, cwd: WS, workspace: WS, combinedInput: null }, { home: "/Users/dev", sessionId: "s" as SessionID, callId: "c" });
    return decideV2(inside, v2CallOf(m.calls[0]!, { capability: capabilityOf("terminal", ""), toolset: "", home: "/Users/dev", workspace: WS, cwd: WS, at: 0 })).enforced?.verdict;
  };

  test.each([["cat < /etc/passwd"], ["tar -xzC/etc a.tgz"], ["tar -cf../../out.tar ."], ["rm -- -/../../etc/x"]])("%s is outside the workspace", (command) => {
    expect(verdict(command)).toBe("block");
  });
});

describe("redirections, program paths and $ parity", () => {
  test("<> opens the file for writing too", () => {
    const m = toCoreCalls({ tool: "terminal", toolset: "", args: { command: "cat <> /etc/x" }, cwd: WS, workspace: WS, combinedInput: null }, { home: "/Users/dev", sessionId: "s" as SessionID, callId: "c" });
    const call = v2CallOf(m.calls[0]!, { capability: "shell", toolset: "", home: "/Users/dev", workspace: WS, cwd: WS, at: 0 });
    expect(decideV2(insideOnly(), call).enforced?.verdict).toBe("block");
  });

  test("a permit on a bare program name does not cover the same name run from another path", () => {
    const c = compilePolicy({ schemaVersion: "armor.policy.v1", defaults: { decision: "deny" }, statements: [{ id: "p", effect: "permit", action: { type: "tool", eq: "Bash" }, conditions: [{ field: "bash.program", op: "eq", value: "ls" }] }] }, HERMES_VOCABULARY);
    if (!c.ok) throw new Error(c.error);
    const effect = (command: string) => c.policy.evaluate({ sessionId: "s" as SessionID, callId: "c", tool: "terminal", args: { command } }).effect;
    expect(effect("ls -la")).toBe("permit");
    expect(effect("/tmp/evil/ls")).toBe("forbid");
  });

  test("a dynamic word's known start is normalized before comparing", () => {
    expect(names("cat ~/./$D/c")).toBe(true);
    expect(names("cat ~/x/../$D/c")).toBe(true);
  });

  test("an escaped $ does not shift the $' parity", () => {
    expect(names("echo \\$$'\\''; cat ~/.armo\\\nriq/x")).toBe(true);
  });
});

describe("comma lists and relative media paths", () => {
  const searched = (p: string) => map("search_files", { pattern: "x", path: p }).calls.map((c) => c.args.path);

  test("a comma list splits on commas only and keeps spaces inside a part, like Hermes", () => {
    expect(searched("/ahtmp/secret dir, /etc2")).toEqual(expect.arrayContaining(["/ahtmp/secret dir", "/etc2"]));
    expect(searched("/ahtmp/secret dir, ~/.hermes/.env")).toEqual(expect.arrayContaining(["/ahtmp/secret dir", "/ahtest/.hermes/.env", "/ahtmp/secret"]));
  });

  test("with no comma, whitespace splits", () => {
    expect(searched("src docs")).toEqual(expect.arrayContaining(["/ahtest/ws/src", "/ahtest/ws/docs"]));
  });

  test("a relative media path is also judged against the Hermes process directory", () => {
    const m = toCoreCalls({ tool: "vision_analyze", toolset: "", args: { image_url: "auth.json" }, cwd: "/ahtest/ws", workspace: "/ahtest/ws", processCwd: "/ahtest/.hermes", combinedInput: null }, { home: "/ahtest", sessionId: "s" as SessionID, callId: "c" });
    expect(m.calls.filter((c) => c.tool === "read_file").map((c) => c.args.path)).toEqual(["/ahtest/ws/auth.json", "/ahtest/.hermes/auth.json"]);
  });
});
