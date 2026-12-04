import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SETTINGS, loadSettings, saveSettings, settingsFile, telemetryOn } from "../../src/daemon/settings.ts";
import { settingsCommand } from "../../src/hermes/settings-commands.ts";

let dir = "";
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = "";
});

function files(): { stateFile: string; file: string } {
  dir = mkdtempSync(join(tmpdir(), "ah-settings-"));
  const stateFile = join(dir, "policy.json");
  return { stateFile, file: settingsFile(stateFile) };
}

describe("settings store", () => {
  test("telemetry is off when the file is missing or malformed", () => {
    const { file } = files();
    expect(loadSettings(file)).toEqual(DEFAULT_SETTINGS);
    writeFileSync(file, "{ nope");
    expect(loadSettings(file)).toEqual({ telemetry: false, binding: null });
    writeFileSync(file, JSON.stringify({ telemetry: "yes" }));
    expect(loadSettings(file)).toEqual({ telemetry: false, binding: null });
  });

  test("a saved setting is read back", () => {
    const { file } = files();
    saveSettings(file, { telemetry: true, binding: "b1" });
    expect(loadSettings(file)).toEqual({ telemetry: true, binding: "b1" });
  });

  test("telemetry counts only for the binding that consented", () => {
    const on = { telemetry: true, binding: "b1" } as const;
    expect(telemetryOn(on, "b1")).toBe(true);
    expect(telemetryOn(on, "b2")).toBe(false);
    expect(telemetryOn(on, null)).toBe(false);
    expect(telemetryOn({ telemetry: false, binding: "b1" }, "b1")).toBe(false);
    expect(telemetryOn({ telemetry: true, binding: null }, "b1")).toBe(false);
  });
});

describe("/armor settings", () => {
  const run = (text: string, stateFile: string, binding: string | null = "b1") =>
    settingsCommand(text, { stateFile, binding: () => binding });

  test("shows the setting and the way to change it", () => {
    const { stateFile } = files();
    expect(run("settings", stateFile)).toContain("Telemetry: off");
    expect(run("settings telemetry", stateFile)).toContain("/armor settings telemetry on|off");
  });

  test("on and off change it and persist", () => {
    const { stateFile, file } = files();
    expect(run("settings telemetry on", stateFile)).toContain("Telemetry is on");
    expect(loadSettings(file)).toEqual({ telemetry: true, binding: "b1" });
    expect(run("settings telemetry off", stateFile)).toContain("Telemetry is off");
    expect(loadSettings(file)).toEqual({ telemetry: false, binding: "b1" });
  });

  test("signed out, on is refused and nothing is written", () => {
    const { stateFile, file } = files();
    expect(run("settings telemetry on", stateFile, null)).toBe("Sign in first to share telemetry.");
    expect(loadSettings(file)).toEqual(DEFAULT_SETTINGS);
    expect(existsSync(file)).toBe(false);
  });

  test("off still works signed out", () => {
    const { stateFile, file } = files();
    expect(run("settings telemetry off", stateFile, null)).toContain("Telemetry is off");
    expect(existsSync(file)).toBe(true);
  });

  test("an unknown value and an unknown setting are refused", () => {
    const { stateFile } = files();
    expect(run("settings telemetry maybe", stateFile)).toContain("on or off");
    expect(run("settings colour blue", stateFile)).toContain("Use /armor settings");
  });

  test("not a settings command returns null", () => {
    const { stateFile } = files();
    expect(run("list", stateFile)).toBeNull();
  });
});
