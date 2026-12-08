import { describe, expect, test } from "bun:test";
import { parseShell } from "../../src/adapter/shell.ts";
import type { SessionID } from "../../src/core/types.ts";
import { parseDecideRequest } from "../../src/hermes/decide.ts";
import { shellNamesDir } from "../../src/hermes/shell-guard.ts";
import { HERMES_VOCABULARY as V, toCoreCalls } from "../../src/hermes/tools.ts";

const DIR = "/ahp/dev/.armoriq";
const names = (command: string) => shellNamesDir(command, { cwd: "/ahp/dev/ws", home: "/ahp/dev", dir: DIR });
const map = (tool: string, args: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  toCoreCalls({ tool, toolset: "", args, cwd: "/ahtest/ws", workspace: "/ahtest/proj", combinedInput: null, hermesHome: "/ahtest/.hermes", ...extra }, { home: "/ahtest", sessionId: "s" as SessionID, callId: "c" });
const reads = (m: ReturnType<typeof map>) => m.calls.filter((c) => c.tool === "read_file").map((c) => c.args.path);

describe("shell words, V4A patches and session ids", () => {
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
    expect(performance.now() - started).toBeLessThan(2000);
  });

  test("V4A move and strip still read like Python", () => {
    const [c] = map("patch", { patch: "*** Move File:\u0085 a.ts  ->  /ahtmp/b.ts\u001c\n*** Update File: \u0085c.ts\u0085" }).calls;
    expect(V.multiFileEdit(c!)).toEqual(["/ahtest/ws/a.ts", "/ahtmp/b.ts", "/ahtest/ws/c.ts"]);
  });

  test("V4A move splits at the first arrow after the source, like Python", () => {
    const [c] = map("patch", { patch: "*** Move File:  ->a.ts->/ahtmp/b.ts" }).calls;
    expect(V.multiFileEdit(c!)).toEqual(["/ahtest/ws/->a.ts", "/ahtmp/b.ts"]);
    const [d] = map("patch", { patch: "*** Move File:  ->->/ahtmp/b.ts" }).calls;
    expect(V.multiFileEdit(d!)).toEqual(["/ahtest/ws/->", "/ahtmp/b.ts"]);
  });

  test("requests with no ids at all get their own session, not a shared one", () => {
    const req = (ids: object) => parseDecideRequest({ tool: "terminal", args: {}, cwd: "/ws", workspace: "/ws", ids });
    const a = req({});
    const b = req({});
    expect(typeof a !== "string" && typeof b !== "string" && a.ids.conversation_id !== b.ids.conversation_id).toBe(true);
  });
});

describe("media and cron inputs read like Hermes", () => {
  test("delegate_task images inside tasks[] and as one string are judged", () => {
    expect(reads(map("delegate_task", { tasks: [{ goal: "g", images: ["~/.armoriq/credentials.json"] }, { goal: "h", images: "b.png" }] }))).toEqual(["/ahtest/.armoriq/credentials.json", "/ahtest/ws/b.png", "/ahtest/proj/b.png"]);
    expect(reads(map("delegate_task", { tasks: [{ goal: "g" }], images: " /ahtmp/x.png" }))).toEqual(["/ahtmp/x.png"]);
  });

  test("media paths are trimmed, file:// is a path, relative is judged against cwd and workspace", () => {
    expect(reads(map("vision_analyze", { image_url: " ~/.armoriq/k" }))).toEqual(["/ahtest/.armoriq/k"]);
    expect(reads(map("vision_analyze", { image_url: "file:///ahtmp/a.png" }))).toEqual(["/ahtmp/a.png"]);
    expect(map("vision_analyze", { image_url: "file:///ahtmp/a.png" }).uncheckable).toBeNull();
    expect(reads(map("video_analyze", { video_url: "clip.mp4" }))).toEqual(["/ahtest/ws/clip.mp4", "/ahtest/proj/clip.mp4"]);
  });

  test("cron scripts live under HERMES_HOME/scripts and run with bash or python like Hermes", () => {
    const shell = (args: Record<string, unknown>) => map("cronjob_manage", args).calls.filter((c) => c.tool === "terminal").map((c) => c.args.command);
    expect(shell({ action: "create", script: "nightly.sh" })).toEqual(["bash /ahtest/.hermes/scripts/nightly.sh"]);
    expect(shell({ action: "create", script: "job.js" })).toEqual(["python3 /ahtest/.hermes/scripts/job.js"]);
    expect(shell({ action: "create", monitor_script: "watch.bash" })).toEqual(["bash /ahtest/.hermes/scripts/watch.bash"]);
    expect(map("cronjob_manage", { action: "create", monitor_url: "https://w.example/" }).calls.map((c) => c.args.url)).toContain("https://w.example/");
  });
});

describe("ANSI-C quoting and deep braces", () => {
  test("$'...' quoting with an escaped quote does not confuse the continuation join", () => {
    expect(names("echo $'it\\'s'; cat ~/.armo\\\nriq/x")).toBe(true);
  });

  test("braces nested too deep to expand fail closed", () => {
    expect(names("cat ~/.{{arm,b},c}oriq/x")).toBe(true);
    expect(names("echo {a,b}")).toBe(false);
  });
});

describe("file:// paths, cron scripts and $$", () => {
  test("file:// drops the prefix like Hermes, ~ and relative included", () => {
    expect(reads(map("vision_analyze", { image_url: "file://~/.armoriq/k" }))).toEqual(["/ahtest/.armoriq/k"]);
    expect(reads(map("vision_analyze", { image_url: "file://%2e%2e/x" }))).toEqual(["/ahtest/ws/%2e%2e/x", "/ahtest/proj/%2e%2e/x"]);
  });

  test("cron script paths that are absolute, ~ or climb out are judged where they point, quoted", () => {
    const shell = (script: string) => map("cronjob_manage", { action: "create", script }).calls.filter((c) => c.tool === "terminal").map((c) => c.args.command);
    expect(shell("/ahtmp/x.sh")).toEqual(["bash /ahtmp/x.sh"]);
    expect(shell("~/x.sh")).toEqual(["bash /ahtest/x.sh"]);
    expect(shell("../../x.py")).toEqual(["python3 /ahtest/x.py"]);
    expect(shell("my job.sh")).toEqual(["bash '/ahtest/.hermes/scripts/my job.sh'"]);
  });

  test("$$ before a quote is the shell pid, not ANSI-C quoting", () => {
    expect(names("echo $$'a'; cat ~/.armo\\\nriq/x")).toBe(true);
  });
});
