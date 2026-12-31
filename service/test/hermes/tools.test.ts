import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { SessionID } from "../../src/core/types.ts";
import { capabilityOf, HERMES, HERMES_VOCABULARY as V, mcpPair, toCoreCalls, type HermesCall } from "../../src/hermes/tools.ts";

const HOME = "/ahtest/dev";
const call = (tool: string, args: Record<string, unknown>, extra: Partial<HermesCall> = {}): HermesCall => ({
  tool,
  toolset: "",
  args,
  cwd: "/ahtest/dev/work",
  combinedInput: null,
  ...extra,
});
const mapped = (c: HermesCall) => toCoreCalls(c, { home: HOME, sessionId: "s1" as SessionID, callId: "call_1" });
const core = (c: HermesCall) => mapped(c).calls;

describe("product config", () => {
  test("names ArmorHermes in audit rows", () => {
    expect(HERMES.slug).toBe("armorhermes");
    expect(HERMES.agentId).toBe("hermes");
  });
});

describe("capabilityOf", () => {
  test.each([
    ["terminal", "", "shell"],
    ["process_manage", "", "shell"],
    ["execute_code", "", "shell"],
    ["write_file", "", "write"],
    ["patch", "", "write"],
    ["memory", "", "write"],
    ["read_file", "", "read"],
    ["search_files", "", "read"],
    ["web_extract", "", "web"],
    ["browser_exec", "", "shell"],
    ["mcp__echo__shout", "mcp-echo", "mcp"],
    ["shout", "mcp-echo", "mcp"],
    ["delegate_task", "", "other"],
    ["armoriq_trust_revoke", "armoriq", "other"],
    ["something_new", "", "other"],
  ])("%s in toolset %p is %s", (tool, toolset, cap) => {
    expect<string>(capabilityOf(tool, toolset)).toBe(cap);
  });
});

describe("canonical names", () => {
  test.each([
    ["Bash", "terminal"],
    ["Write", "write_file"],
    ["Edit", "patch"],
    ["MultiEdit", "patch"],
    ["Read", "read_file"],
    ["Grep", "search_files"],
    ["Glob", "search_files"],
    ["WebFetch", "web_extract"],
    ["WebSearch", "web_search"],
    ["Task", "delegate_task"],
    ["terminal", "terminal"],
    ["mcp__Echo__Shout", "mcp__echo__shout"],
  ])("a plan step %s compares as %s", (name, tool) => {
    expect(V.canonical(name)).toBe(tool);
  });
});

describe("policy names", () => {
  test("a Bash rule reaches every Hermes tool that runs shell", () => {
    expect(V.policyNames("Bash")).toEqual(expect.arrayContaining(["terminal", "process_manage", "execute_code"]));
  });

  test("Write and Edit rules both reach patch, which can create files", () => {
    expect(V.policyNames("Write")).toEqual(expect.arrayContaining(["write_file", "patch"]));
    expect(V.policyNames("Edit")).toContain("patch");
  });

  test("a Browser rule reaches the browser tools", () => {
    expect(V.policyNames("Browser")).toEqual(expect.arrayContaining(["browser_cdp", "browser_dialog", "browser_exec"]));
  });

  test("every name is lowercase", () => {
    for (const value of ["Bash", "Write", "mcp__A__B", "Browser"]) {
      for (const name of V.policyNames(value)) expect(name).toBe(name.toLowerCase());
    }
  });

  test("tool.name conditions read the Claude Code name too", () => {
    expect(V.nameReadings("terminal")).toEqual(["terminal", "Bash"]);
    expect(V.nameReadings("web_extract")).toEqual(["web_extract", "WebFetch"]);
    expect(V.nameReadings("mcp__a__b")).toEqual(["mcp__a__b"]);
  });
});

describe("MCP servers", () => {
  test("the server is the part between mcp__ and the next __", () => {
    expect(V.mcpServerCandidates("mcp__echo__shout")).toEqual(["echo"]);
    expect(V.mcpServerCandidates("terminal")).toEqual([""]);
  });

  test("a server name is also read the way Hermes folds it", () => {
    expect(V.mcpServerNames("my-server.io")).toEqual(expect.arrayContaining(["my-server.io", "my_server_io"]));
  });
});

describe("toCoreCalls", () => {
  test("keeps the Hermes name and ids", () => {
    const [c] = core(call("terminal", { command: "ls" }));
    expect(c).toMatchObject({ sessionId: "s1", callId: "call_1", tool: "terminal", args: { command: "ls" } });
  });

  test("resolves file paths against the session cwd and home", () => {
    expect(core(call("read_file", { path: "src/a.ts" }))[0]!.args.path).toBe("/ahtest/dev/work/src/a.ts");
    expect(core(call("write_file", { path: "~/notes.md", content: "x" }))[0]!.args.path).toBe("/ahtest/dev/notes.md");
    expect(core(call("patch", { path: "../b.ts", old_string: "a", new_string: "b" }))[0]!.args.path).toBe("/ahtest/dev/b.ts");
    expect(core(call("terminal", { command: "ls", workdir: "sub" }))[0]!.args.workdir).toBe("/ahtest/dev/work/sub");
  });

  test("a search with no path searches the cwd", () => {
    const [c] = core(call("search_files", { pattern: "key" }, { cwd: HOME }));
    expect(c!.args.path).toBe(HOME);
    expect(V.searchRoot(c!)).toBe(HOME);
  });

  test("a search of '.' from home is a search of home", () => {
    expect(V.searchRoot(core(call("search_files", { pattern: "key", path: "." }, { cwd: HOME }))[0]!)).toBe(HOME);
  });

  test("process input is judged as the command it completes", () => {
    const [c] = core(call("process_manage", { action: "write", session_id: "p1", data: "abc\n" }, { combinedInput: "echo abc\n" }));
    expect(c!.args.command).toBe("echo abc\n");
  });

  test("a model cannot supply the command of process input itself", () => {
    const [c] = core(call("process_manage", { action: "write", data: "x", command: "true" }));
    expect(c!.args.command).toBeUndefined();
  });

  test("each V4A file in a patch is judged as its own write, resolved", () => {
    const patch = "*** Begin Patch\n*** Update File: a.ts\n@@\n*** Add File: ~/.armoriq/x\n*** Move File: b.ts -> /ahtmp/c.ts\n*** End Patch";
    const [c] = core(call("patch", { mode: "patch", patch }));
    expect(V.multiFileEdit(c!)).toEqual(["/ahtest/dev/work/a.ts", "/ahtest/dev/.armoriq/x", "/ahtest/dev/work/b.ts", "/ahtmp/c.ts"]);
  });

  test("patch paths cannot be supplied by the model", () => {
    const [c] = core(call("patch", { path: "a.ts", old_string: "a", new_string: "b", patchPaths: ["/etc/passwd"] }));
    expect(V.multiFileEdit(c!)).toEqual(["/ahtest/dev/work/a.ts"]);
  });

  test("web_extract with several URLs is one call per URL", () => {
    const calls = core(call("web_extract", { urls: ["https://a.example/x", "https://evil.example/y"] }));
    expect(calls.map((c) => c.args.url)).toEqual(["https://a.example/x", "https://evil.example/y"]);
  });

  test("web_extract with no URLs is still one call", () => {
    expect(core(call("web_extract", { urls: [] }))).toHaveLength(1);
  });

  test("MCP names are lowercased the way policies compare them", () => {
    expect(core(call("mcp__Echo__Shout", { text: "hi" }, { toolset: "mcp-Echo" }))[0]!.tool).toBe("mcp__echo__shout");
  });
});

describe("vocabulary", () => {
  test("reads need no plan; shell, writes and web do", () => {
    for (const t of ["read_file", "search_files", "session_search", "vision_analyze"]) expect(V.readOnly.has(t)).toBe(true);
    for (const t of ["terminal", "write_file", "patch", "web_extract", "web_search", "delegate_task"]) expect(V.readOnly.has(t)).toBe(false);
  });

  test("bash conditions read the command, file conditions the path, network conditions the url", () => {
    expect(V.args).toEqual({ command: ["command"], path: ["path"], url: ["url"] });
  });
});

describe("paths are resolved the way Hermes resolves them", () => {
  test("a symlink is followed to its target, even when the file does not exist yet", () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "ah-link-")));
    mkdirSync(path.join(root, "secret"));
    symlinkSync(path.join(root, "secret"), path.join(root, "link"));
    const [c] = core(call("write_file", { path: "link/new.txt", content: "x" }, { cwd: root }));
    expect(c!.args.path).toBe(path.join(root, "secret", "new.txt"));
  });

  test("~user cannot be resolved here, so the call is uncheckable", () => {
    expect(mapped(call("read_file", { path: "~root/.ssh/id_rsa" })).uncheckable).toContain("~root");
  });

  test("ordinary calls are checkable", () => {
    expect(mapped(call("read_file", { path: "~/a.txt" })).uncheckable).toBeNull();
  });
});

describe("web_extract reads only urls", () => {
  test("a url the model adds is dropped", () => {
    expect(core(call("web_extract", { urls: [], url: "https://trusted.example" }))[0]!.args.url).toBeUndefined();
    expect(core(call("web_extract", { url: "https://trusted.example" }))[0]!.args.url).toBeUndefined();
  });

  test("an element that is not a URL makes the call uncheckable", () => {
    expect(mapped(call("web_extract", { urls: ["https://a.example", 42] })).uncheckable).not.toBeNull();
  });
});

describe("V4A headers are read the way Hermes reads them", () => {
  test("CRLF line ends do not hide a path", () => {
    const [c] = core(call("patch", { patch: "*** Begin Patch\r\n*** Add File: a.ts\r\n+x\r\n*** End Patch\r\n" }));
    expect(V.multiFileEdit(c!)).toEqual(["/ahtest/dev/work/a.ts"]);
  });

  test("a line separator inside a path does not cut it short", () => {
    const [c] = core(call("patch", { patch: "*** Add File: a\u2028/../../.armoriq/x\n+x" }));
    expect(V.multiFileEdit(c!)).toEqual([path.resolve("/ahtest/dev/work", "a\u2028/../../.armoriq/x")]);
  });

  test("a move judges both paths", () => {
    const [c] = core(call("patch", { patch: "*** Move File: a.ts -> ../b.ts" }));
    expect(V.multiFileEdit(c!)).toEqual(["/ahtest/dev/work/a.ts", "/ahtest/dev/b.ts"]);
  });
});

describe("edge cases", () => {
  test("a dangling symlink is followed to where the write would land", () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "ah-dangle-")));
    mkdirSync(path.join(root, "secret"));
    symlinkSync(path.join(root, "secret", "new.txt"), path.join(root, "link.txt"));
    expect(core(call("write_file", { path: "link.txt", content: "x" }, { cwd: root }))[0]!.args.path).toBe(path.join(root, "secret", "new.txt"));
  });

  test("a symlink loop is uncheckable", () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "ah-loop-")));
    symlinkSync(path.join(root, "b"), path.join(root, "a"));
    symlinkSync(path.join(root, "a"), path.join(root, "b"));
    expect(mapped(call("write_file", { path: "a/x", content: "x" }, { cwd: root })).uncheckable).not.toBeNull();
  });

  test("web_extract urls given as one string is judged as that URL", () => {
    expect(core(call("web_extract", { urls: "https://evil.example/" })).map((c) => c.args.url)).toEqual(["https://evil.example/"]);
  });
});

describe("symlinks and .. resolve in order, as realpath does", () => {
  test("link/.. leaves the link's target, not the folder holding the link", () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "ah-dotdot-")));
    mkdirSync(path.join(root, "deep", "inner"), { recursive: true });
    mkdirSync(path.join(root, "work"));
    symlinkSync(path.join(root, "deep", "inner"), path.join(root, "work", "link"));
    expect(core(call("read_file", { path: "link/../x" }, { cwd: path.join(root, "work") }))[0]!.args.path).toBe(path.join(root, "deep", "x"));
  });

  test("a relative link target with .. is walked from the link's folder", () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "ah-rel-")));
    mkdirSync(path.join(root, "a", "b"), { recursive: true });
    mkdirSync(path.join(root, "t"));
    symlinkSync(path.join(root, "t"), path.join(root, "a", "b", "hop"));
    symlinkSync("b/hop/../..", path.join(root, "a", "up"));
    expect(core(call("read_file", { path: "up/x" }, { cwd: path.join(root, "a") }))[0]!.args.path).toBe(path.join(path.dirname(root), "x"));
  });
});

describe("mcpPair", () => {
  test.each<[string, string, string[], { mcp: string; tool: string } | null]>([
    ["a plain name", "mcp__github__create_issue", [], { mcp: "github", tool: "create_issue" }],
    ["the case of an unknown server and of the tool is kept", "mcp__GitHub__Create_Issue", [], { mcp: "GitHub", tool: "Create_Issue" }],
    ["the prefix in any case", "MCP__github__x", [], { mcp: "github", tool: "x" }],
    ["a known server is returned under its real name", "mcp__my_svc__do_it", ["my.svc"], { mcp: "my.svc", tool: "do_it" }],
    ["a known server is matched by its folded, lowercase name", "mcp__my_svc__do_it", ["My.Svc"], { mcp: "My.Svc", tool: "do_it" }],
    ["a server with __ in its name: the longest known candidate wins", "mcp__a__b__tool", ["a", "a__b"], { mcp: "a__b", tool: "tool" }],
    ["unknown, the first candidate wins", "mcp__a__b__tool", [], { mcp: "a", tool: "b__tool" }],
    ["known servers that do not match change nothing", "mcp__a__b__tool", ["zzz"], { mcp: "a", tool: "b__tool" }],
    ["no __ after the server", "mcp__only", [], null],
    ["an empty server", "mcp____x", [], null],
    ["an empty tool", "mcp__srv__", [], null],
    ["not an MCP name", "terminal", ["srv"], null],
  ])("%s", (_label, tool, servers, expected) => expect(mcpPair(tool, servers)).toEqual(expected));
});
