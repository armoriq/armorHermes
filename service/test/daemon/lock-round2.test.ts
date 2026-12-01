import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { acquireInstanceLock, takeOver } from "../../src/daemon/lock.ts";
import { AlreadyRunning, startServer } from "../../src/daemon/server.ts";
import { resolvePaths } from "../../src/paths.ts";
import { memoryLog } from "../adapter/support/log.ts";

const lockFile = () => path.join(mkdtempSync("/tmp/ah-lk2-"), "daemon.lock");

describe("instance lock (phase 2 review, round 2)", () => {
  test("release leaves a lock that another process wrote", () => {
    const file = lockFile();
    const lock = acquireInstanceLock(file)!;
    writeFileSync(file, "424242\n");
    lock.release();
    expect(readFileSync(file, "utf8")).toBe("424242\n");
  });

  test("a takeover leaves a lock that changed since it was judged dead", () => {
    const file = lockFile();
    writeFileSync(file, "456\n");
    expect(takeOver(file, "123\n")).toBe(false);
    expect(readFileSync(file, "utf8")).toBe("456\n");
    expect(takeOver(file, "456\n")).toBe(true);
  });

  test("a young lock held by a live process is not taken over even with no socket", async () => {
    const paths = resolvePaths({ HOME: mkdtempSync("/tmp/ah-lk2-") });
    mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
    writeFileSync(paths.lock, `${process.ppid}\n`);
    await expect(startServer({ paths, handlers: {}, log: memoryLog(), version: "x" })).rejects.toBeInstanceOf(AlreadyRunning);
  });

  test("an old lock held by a live process with no socket answering is taken over", async () => {
    const paths = resolvePaths({ HOME: mkdtempSync("/tmp/ah-lk2-") });
    mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
    writeFileSync(paths.lock, `${process.ppid}\n`);
    const old = new Date(Date.now() - 120_000);
    utimesSync(paths.lock, old, old);
    const server = await startServer({ paths, handlers: {}, log: memoryLog(), version: "x" });
    await server.stop();
  });
});
