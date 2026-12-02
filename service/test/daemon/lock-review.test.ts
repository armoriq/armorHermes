import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { acquireInstanceLock } from "../../src/daemon/lock.ts";
import { startServer } from "../../src/daemon/server.ts";
import { resolvePaths } from "../../src/paths.ts";
import { memoryLog } from "../adapter/support/log.ts";

describe("instance lock (phase 2 review)", () => {
  test("the lock file is never seen empty: it is created with the pid in it", () => {
    const file = path.join(mkdtempSync("/tmp/ah-lock-"), "daemon.lock");
    const lock = acquireInstanceLock(file);
    expect(readFileSync(file, "utf8").trim()).toBe(String(process.pid));
    expect(acquireInstanceLock(file)).toBeNull();
    lock?.release();
  });

  test("an empty lock file left by a crash is taken over", () => {
    const file = path.join(mkdtempSync("/tmp/ah-lock-"), "daemon.lock");
    writeFileSync(file, "");
    const lock = acquireInstanceLock(file);
    expect(lock).not.toBeNull();
    lock?.release();
  });

  test("a lock held by a live pid that is not the service, with no socket answering, is taken over", async () => {
    const paths = resolvePaths({ HOME: mkdtempSync("/tmp/ah-lock-") });
    const { mkdirSync } = await import("node:fs");
    mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
    writeFileSync(paths.lock, `${process.ppid}\n`);
    const old = new Date(Date.now() - 120_000);
    (await import("node:fs")).utimesSync(paths.lock, old, old);
    const server = await startServer({ paths, handlers: {}, log: memoryLog(), version: "x" });
    await server.stop();
  });
});
