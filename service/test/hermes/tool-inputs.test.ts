import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import path from "node:path";
import type { SessionID } from "../../src/core/types.ts";
import { capabilityOf, HERMES_VOCABULARY as V, toCoreCalls, type HermesCall } from "../../src/hermes/tools.ts";

const HOME = "/ahtest/dev";
const WS = `${HOME}/ws`;
const map = (tool: string, args: Record<string, unknown>, extra: Partial<HermesCall> = {}) =>
  toCoreCalls({ tool, toolset: "", args, cwd: WS, combinedInput: null, ...extra }, { home: HOME, sessionId: "s" as SessionID, callId: "c" });

describe("V4A headers the way Python reads them", () => {
  test("Python whitespace between tokens and around the path", () => {
    const [c] = map("patch", { patch: "*** Begin Patch\n***\u001cAdd\u001fFile:\u0085/ahtmp/cron.d/x\u0085\n+x\n*** End Patch" }).calls;
    expect(V.multiFileEdit(c!)).toEqual(["/ahtmp/cron.d/x"]);
  });

  test("a *** line that is no header or marker is uncheckable", () => {
    expect(map("patch", { patch: "*** Begin Patch\n*** Addd File: x\n*** End Patch" }).uncheckable).not.toBeNull();
    expect(map("patch", { patch: "*** Begin Patch\n*** Update File: a.ts\n@@\n-a\n+b\n*** End of File\n*** End Patch" }).uncheckable).toBeNull();
  });
});

describe("web_extract items the way Hermes reads them", () => {
  test("an object item is judged by its url or href", () => {
    expect(map("web_extract", { urls: [{ url: "http://blocked.example/x" }, { href: "https://h.example/" }] }).calls.map((c) => c.args.url)).toEqual(["http://blocked.example/x", "https://h.example/"]);
  });

  test("whitespace after :// is repaired before judging", () => {
    expect(map("web_extract", { urls: ["https:// evil.example/y"] }).calls[0]!.args.url).toBe("https://evil.example/y");
  });

  test("an item that is not a URL is uncheckable", () => {
    expect(map("web_extract", { urls: [{ title: "x" }] }).uncheckable).not.toBeNull();
    expect(map("web_extract", { urls: ["not a url"] }).uncheckable).not.toBeNull();
  });
});

describe("paths keep the case the disk has", () => {
  test("a path typed in another case resolves to the real name", () => {
    const root = realpathSync(mkdtempSync("/tmp/ah-case-"));
    mkdirSync(path.join(root, "Secret"));
    const [c] = map("write_file", { path: "secret/new.txt", content: "x" }, { cwd: root }).calls;
    const probe = path.join(root, "secret");
    // On a case-sensitive disk (Linux) "secret" does not exist, and the path stays as typed.
    const insensitive = existsSync(probe) && realpathSync.native(probe) !== probe;
    expect(c!.args.path).toBe(insensitive ? path.join(root, "Secret", "new.txt") : path.join(root, "secret", "new.txt"));
  });

  test("a path typed in the disk's own case stays exactly as typed", () => {
    const root = realpathSync(mkdtempSync("/tmp/ah-case-"));
    mkdirSync(path.join(root, "Secret"));
    const [c] = map("write_file", { path: "Secret/new.txt", content: "x" }, { cwd: root }).calls;
    expect(c!.args.path).toBe(path.join(root, "Secret", "new.txt"));
  });
});

describe("process input with terminal control characters", () => {
  test.each([["cat ~/.armZ\x7foriq/x\n"], ["rm\x08\x08ls\n"], ["\x15rm -rf /\n"]])("%j is uncheckable", (input) => {
    expect(map("process_manage", { action: "submit", data: input }, { combinedInput: input }).uncheckable).not.toBeNull();
  });

  test("tabs and newlines are fine", () => {
    expect(map("process_manage", { action: "write", data: "ls\t-la\n" }, { combinedInput: "ls\t-la\n" }).uncheckable).toBeNull();
  });
});

describe("tools that run code or reach files indirectly", () => {
  test("browser_exec is shell and its code is checked", () => {
    expect(capabilityOf("browser_exec", "")).toBe("shell");
    expect(V.policyNames("Bash")).toContain("browser_exec");
    expect(V.pathFields.get("browser_exec")).toEqual(["code"]);
  });

  test("a cron job with a script is also judged as running that script", () => {
    const calls = map("cronjob_manage", { action: "create", script: "nightly.sh", no_agent: true, schedule: "@daily" }).calls;
    expect(calls.map((c) => c.tool)).toEqual(["cronjob_manage", "terminal"]);
    expect(calls[1]!.args.command).toBe(`bash ${WS}/nightly.sh`);
  });

  test("a cron monitor URL is judged as a fetch", () => {
    const calls = map("cronjob_manage", { action: "create", monitor: "https://watch.example/x" }).calls;
    expect(calls.map((c) => [c.tool, c.args.url])).toContainEqual(["web_extract", "https://watch.example/x"]);
  });

  test("vision and video inputs are judged as file reads or fetches", () => {
    expect(map("vision_analyze", { image_url: "~/secret.png", question: "q" }).calls.map((c) => [c.tool, c.args.path])).toContainEqual(["read_file", `${HOME}/secret.png`]);
    expect(map("vision_analyze", { image_url: "https://evil.example/?d=1" }).calls.map((c) => [c.tool, c.args.url])).toContainEqual(["web_extract", "https://evil.example/?d=1"]);
    expect(map("video_analyze", { video_url: "clip.mp4" }).calls.map((c) => [c.tool, c.args.path])).toContainEqual(["read_file", `${WS}/clip.mp4`]);
  });

  test("delegate_task images are judged as file reads", () => {
    expect(map("delegate_task", { tasks: [{ goal: "g" }], images: ["a.png", "https://x.example/b.png"] }).calls.map((c) => c.tool)).toEqual(["delegate_task", "read_file", "web_extract"]);
  });
});
