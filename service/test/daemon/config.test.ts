import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DEFAULT_CONFIG, readConfig } from "../../src/daemon/config.ts";
import { memoryLog } from "../adapter/support/log.ts";

let dir = "";
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function config(text: string) {
  dir = mkdtempSync(path.join(tmpdir(), "ah-config-"));
  const file = path.join(dir, "config.json");
  writeFileSync(file, text);
  return readConfig(file, memoryLog());
}

test("forceMonitor, as the installer writes it, puts the service in monitor mode", () => {
  expect(config(JSON.stringify({ backendUrl: "https://api.armoriq.ai", channel: "stable", forceMonitor: true })).forceMonitor).toBe(true);
  expect(config(JSON.stringify({ forceMonitor: false })).forceMonitor).toBe(false);
});

test("a missing or malformed file gives the defaults", () => {
  expect(config("{not json")).toEqual(DEFAULT_CONFIG);
  dir = mkdtempSync(path.join(tmpdir(), "ah-config-"));
  expect(readConfig(path.join(dir, "absent.json"), memoryLog())).toEqual(DEFAULT_CONFIG);
});

test("only a true forceMonitor counts", () => {
  expect(config(JSON.stringify({ forceMonitor: "yes" })).forceMonitor).toBe(false);
});

test("proxyUrl and csrgUrl, as the installer writes them, are read; anything else is null", () => {
  expect(config(JSON.stringify({ backendUrl: "https://custom.acme.test", proxyUrl: " https://proxy.acme.test ", csrgUrl: "https://csrg.acme.test" }))).toMatchObject({ proxyUrl: "https://proxy.acme.test", csrgUrl: "https://csrg.acme.test" });
  expect(config(JSON.stringify({ backendUrl: "https://api.armoriq.ai" }))).toMatchObject({ proxyUrl: null, csrgUrl: null });
  expect(config(JSON.stringify({ proxyUrl: 3, csrgUrl: "  " }))).toMatchObject({ proxyUrl: null, csrgUrl: null });
});
