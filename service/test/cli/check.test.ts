import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { check } from "../../src/cli/check.ts";
import { startService, type RunningService } from "../../src/service.ts";
import { memoryLog } from "../adapter/support/log.ts";

let home: string;
let service: RunningService;

beforeAll(async () => {
  home = mkdtempSync(path.join(tmpdir(), "armorhermes-check-"));
  service = await startService({ env: { HOME: home }, log: memoryLog(), fetch: async () => { throw new Error("no network in tests"); } });
});

afterAll(async () => {
  await service.stop();
  rmSync(home, { recursive: true, force: true });
});

describe("check", () => {
  test("asks a started service for one decision and accepts a signed answer", async () => {
    const result = await check(service.paths.socket);
    expect(result.ok).toBe(true);
    expect(result.detail).toContain("allow");
  });

  test("a missing socket fails with the path and does not throw", async () => {
    const result = await check(path.join(home, ".armoriq", "armorhermes", "nope.sock"));
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("not running");
    expect(result.detail).toContain("nope.sock");
  });

  test("a reply that is not signed by daemon.key is refused", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "armorhermes-badmac-"));
    const socket = path.join(dir, "daemon.sock");
    writeFileSync(path.join(dir, "daemon.key"), "a".repeat(64));
    const server = createServer((sock) => {
      sock.on("data", () => {
        sock.end(`${JSON.stringify({ v: 1, id: "x", body: JSON.stringify({ verdict: "allow" }), mac: "0".repeat(64) })}\n`);
      });
    });
    await new Promise<void>((resolve) => server.listen(socket, resolve));
    try {
      const result = await check(socket);
      expect(result.ok).toBe(false);
      expect(result.detail).toContain("sign");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
