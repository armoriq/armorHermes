import { describe, expect, test } from "bun:test";
import { segmentedPolicy } from "../../src/adapter/shell-policy.ts";
import { compilePolicy } from "../../src/core/policy.ts";
import type { SessionID } from "../../src/core/types.ts";
import { shellNamesDir } from "../../src/hermes/shell-guard.ts";
import { HERMES_VOCABULARY } from "../../src/hermes/tools.ts";

const names = (command: string, cwd = "/ahp/dev/ws") => shellNamesDir(command, { cwd, home: "/ahp/dev", dir: "/ahp/dev/.armoriq" });

describe("obfuscated paths to the ArmorIQ folder", () => {
  test.each([
    ["cat $(echo ~)/.armo[r]iq/credentials.json"],
    ["cat `echo ~`/.armo[r]iq/credentials.json"],
    ["H=$(echo ~); cat $H/.armo[r]iq/credentials.json"],
    ["cat ${HOME%/}/.armo[r]iq/credentials.json"],
    ["cat $PWD/../.armo[r]iq/credentials.json"],
    ["cat ~+/../.armor'i'q/credentials.json"],
    ["cat ~someuser/.armo[r]iq/credentials.json"],
    ["cd $(echo ~) && cat .armor'i'q/credentials.json"],
    ["cat ~/.armo[[:alpha:]]iq/credentials.json"],
    ["cat ~/.armo[[:lower:]]iq/credentials.json"],
    ["cat ~/.{a..a}rmoriq/credentials.json"],
    ["cd /nonexistent; cat .armor\"i\"q/credentials.json"],
    ["(cd /tmp); cat .armo[r]iq/credentials.json"],
  ])("%s is treated as reaching ~/.armoriq", (command) => {
    expect(names(command, "/ahp/dev")).toBe(true);
  });

  test("ordinary commands are not", () => {
    expect(names("ls ~/.config/[a-z]* && echo {1..3}")).toBe(false);
  });

  const forbidRm = (conditions: unknown[], effect = "forbid") => {
    const c = compilePolicy({ schemaVersion: "armor.policy.v1", defaults: { decision: effect === "permit" ? "deny" : "allow" }, statements: [{ id: "r", effect, action: { type: "tool", eq: "Bash" }, conditions }] }, HERMES_VOCABULARY);
    if (!c.ok) throw new Error(c.error);
    return (command: string) => segmentedPolicy(c.policy, { isShell: () => true, home: "/h" }).evaluate({ sessionId: "s" as SessionID, callId: "c", tool: "terminal", args: { command } }).effect;
  };

  test("a comment does not swallow the next line through a backslash-newline", () => {
    const effect = forbidRm([{ field: "bash.program", op: "eq", value: "rm" }]);
    expect(effect("true # x \\\nrm -rf y")).toBe("forbid");
    expect(effect("echo a # x \\\nrm -rf y")).toBe("forbid");
    expect(effect("echo a#b \\\nrm -rf y")).toBe("permit");
  });

  test("forbids on a program path still match, and a permit needs every reading", () => {
    expect(forbidRm([{ field: "bash.program", op: "matches", value: "^/tmp/" }])("/tmp/evil x")).toBe("forbid");
    expect(forbidRm([{ field: "bash.program", op: "eq", value: "/tmp/evil" }])("/tmp/evil x")).toBe("forbid");
    expect(forbidRm([{ field: "bash.program", op: "eq", value: "rm" }])("/bin/rm x")).toBe("forbid");
    const permitLs = forbidRm([{ field: "bash.program", op: "eq", value: "ls" }], "permit");
    expect(permitLs("ls -la")).toBe("permit");
    expect(permitLs("/tmp/evil/ls")).not.toBe("permit");
  });
});

describe("comments, brace sequences and bracket classes", () => {
  const forbidRmOnly = () => {
    const c = compilePolicy({ schemaVersion: "armor.policy.v1", defaults: { decision: "allow" }, statements: [{ id: "r", effect: "forbid", action: { type: "tool", eq: "Bash" }, conditions: [{ field: "bash.program", op: "eq", value: "rm" }] }] }, HERMES_VOCABULARY);
    if (!c.ok) throw new Error(c.error);
    return (command: string) => segmentedPolicy(c.policy, { isShell: () => true, home: "/h" }).evaluate({ sessionId: "s" as SessionID, callId: "c", tool: "terminal", args: { command } }).effect;
  };

  test("a # inside ${...} or $(...) is not taken as a comment that hides later commands", () => {
    expect(forbidRmOnly()("echo ${x:- #}; rm -rf y")).toBe("forbid");
    expect(forbidRmOnly()("echo `echo #`; rm -rf y")).not.toBe("permit");
  });

  test("brace sequences with a step, or that cannot be expanded, fail closed", () => {
    expect(names("cat ~/.{a..c..2}rmoriq/x")).toBe(true);
    expect(names("cat ~/.{a..Z..3}rmoriq/x")).toBe(true);
  });

  test("equivalence classes and collating symbols in brackets are read", () => {
    expect(names("cat ~/.armo[[=r=]]iq/x")).toBe(true);
    expect(names("cat ~/.armo[[.r.]]iq/x")).toBe(true);
  });
});

describe("comments after expansions and unreadable bracket classes", () => {
  test("a comment after an expansion with a quote, backtick, $ or backslash needs approval", () => {
    const c = compilePolicy({ schemaVersion: "armor.policy.v1", defaults: { decision: "allow" }, statements: [{ id: "r", effect: "forbid", action: { type: "tool", eq: "Bash" }, conditions: [{ field: "bash.program", op: "eq", value: "rm" }] }] }, HERMES_VOCABULARY);
    if (!c.ok) throw new Error(c.error);
    const effect = (command: string) => segmentedPolicy(c.policy, { isShell: () => true, home: "/h" }).evaluate({ sessionId: "s" as SessionID, callId: "c", tool: "terminal", args: { command } }).effect;
    expect(effect("echo $( } ) # x \\\nrm -rf y")).not.toBe("permit");
    expect(effect("echo $(date) # x \\\nrm -rf y")).not.toBe("permit");
    expect(effect("echo $(# $(\n) # x \\\nrm -rf y")).not.toBe("permit");
    expect(effect("echo $(date) # it's\nrm -rf y\necho 'z'")).not.toBe("permit");
    expect(effect("echo $(date) # \"\nrm -rf y\necho \"z\"")).not.toBe("permit");
    expect(effect("echo `date` # `\nrm -rf y\n`")).not.toBe("permit");
    expect(effect("echo $(date) # $(x\nrm -rf y\n)")).not.toBe("permit");
    expect(effect("echo $(date) # it's\nrm -rf y\necho 'z")).not.toBe("permit");
    expect(effect("echo $(date) # a\"\nrm -rf y\necho \"z")).not.toBe("permit");
    expect(effect("echo $(date) # just a note")).toBe("permit");
  });

  test("a bracket class that cannot be read exactly matches anything", () => {
    expect(names("cat ~/.armo[[:foo:]]iq/x")).toBe(true);
    expect(names("cat ~/.armo[[=rr=]]iq/x")).toBe(true);
    expect(names("cat ~/.armo[[.space.]]iq/x")).toBe(true);
  });
});
