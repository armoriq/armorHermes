import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SETTINGS, loadSettings, saveSettings, settingsFile } from "../../src/daemon/settings.ts";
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
    expect(loadSettings(file)).toEqual({ telemetry: false });
    writeFileSync(file, JSON.stringify({ telemetry: "yes" }));
    expect(loadSettings(file)).toEqual({ telemetry: false });
  });

  test("a saved setting is read back", () => {
    const { file } = files();
    saveSettings(file, { telemetry: true });
    expect(loadSettings(file)).toEqual({ telemetry: true });
  });
});

describe("/armor settings", () => {
  const run = (text: string, stateFile: string) => settingsCommand(text, { stateFile });

  test("shows the setting and the way to change it", () => {
    const { stateFile } = files();
    expect(run("settings", stateFile)).toContain("Telemetry: off");
    expect(run("settings telemetry", stateFile)).toContain("/armor settings telemetry on|off");
  });

  test("on and off change it and persist", () => {
    const { stateFile, file } = files();
    expect(run("settings telemetry on", stateFile)).toContain("Telemetry is on");
    expect(loadSettings(file).telemetry).toBe(true);
    expect(run("settings telemetry off", stateFile)).toContain("Telemetry is off");
    expect(loadSettings(file).telemetry).toBe(false);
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
