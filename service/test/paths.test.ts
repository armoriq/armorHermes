import { describe, expect, test } from "bun:test";
import { resolvePaths } from "../src/paths.ts";

describe("resolvePaths", () => {
  test("puts every file the plugin reads under ~/.armoriq/armorhermes", () => {
    const p = resolvePaths({ HOME: "/home/dev" });
    expect(p).toEqual({
      home: "/home/dev",
      stateDir: "/home/dev/.armoriq/armorhermes",
      socket: "/home/dev/.armoriq/armorhermes/daemon.sock",
      key: "/home/dev/.armoriq/armorhermes/daemon.key",
      posture: "/home/dev/.armoriq/armorhermes/posture.json",
      install: "/home/dev/.armoriq/armorhermes/install.json",
      spool: "/home/dev/.armoriq/armorhermes/spool/events.jsonl",
      lock: "/home/dev/.armoriq/armorhermes/daemon.lock",
      mcpStatus: "/home/dev/.armoriq/armorhermes/mcp-status.json",
      binDir: "/home/dev/.armoriq/armorhermes/bin",
      logsDir: "/home/dev/.armoriq/armorhermes/logs",
    });
  });

  test("ARMORHERMES_SOCKET moves only the socket, as the plugin reads it", () => {
    const p = resolvePaths({ HOME: "/home/dev", ARMORHERMES_SOCKET: "/tmp/ah/daemon.sock" });
    expect(p.socket).toBe("/tmp/ah/daemon.sock");
    expect(p.posture).toBe("/home/dev/.armoriq/armorhermes/posture.json");
  });

  test("an empty override is ignored", () => {
    expect(resolvePaths({ HOME: "/home/dev", ARMORHERMES_SOCKET: "" }).socket).toBe("/home/dev/.armoriq/armorhermes/daemon.sock");
  });

  test("falls back to the OS home when HOME is unset", () => {
    expect(resolvePaths({}).stateDir.endsWith("/.armoriq/armorhermes")).toBe(true);
  });
});
