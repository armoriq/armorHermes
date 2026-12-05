import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConsent, consentSource, DEFAULT_SETTINGS, loadSettings, saveSettings, settingsFile, telemetryOn } from "../../src/daemon/settings.ts";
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
    expect(loadSettings(file)).toEqual({ telemetry: false, binding: null, telemetrySince: null });
    writeFileSync(file, JSON.stringify({ telemetry: "yes" }));
    expect(loadSettings(file)).toEqual({ telemetry: false, binding: null, telemetrySince: null });
  });

  test("a saved setting is read back", () => {
    const { file } = files();
    saveSettings(file, { telemetry: true, binding: "b1", telemetrySince: "2026-12-04T10:00:00.000Z" });
    expect(loadSettings(file)).toEqual({ telemetry: true, binding: "b1", telemetrySince: "2026-12-04T10:00:00.000Z" });
  });

  test("telemetry counts only for the binding that consented", () => {
    const on = { telemetry: true, binding: "b1", telemetrySince: "2026-12-04T10:00:00.000Z" } as const;
    expect(telemetryOn(on, "b1")).toBe(true);
    expect(telemetryOn(on, "b2")).toBe(false);
    expect(telemetryOn(on, null)).toBe(false);
    expect(telemetryOn({ telemetry: false, binding: "b1", telemetrySince: null }, "b1")).toBe(false);
    expect(telemetryOn({ telemetry: true, binding: null, telemetrySince: null }, "b1")).toBe(false);
  });

  test("consent is cached in memory and refreshed when asked", () => {
    const { file } = files();
    saveSettings(file, { telemetry: true, binding: "b1", telemetrySince: "2026-12-04T10:00:00.000Z" });
    const consent = createConsent(file, () => "b1");
    expect(consent.current()).toBe(true);
    expect(consent.since()).toBe("2026-12-04T10:00:00.000Z");
    rmSync(file);
    expect(consent.current()).toBe(true);
    saveSettings(file, { telemetry: false, binding: "b1", telemetrySince: null });
    consent.refresh();
    expect(consent.current()).toBe(false);
  });

  test("org telemetry turns consent on for any signed-in login", () => {
    const off = { telemetry: false, binding: null, telemetrySince: null } as const;
    expect(telemetryOn(off, "b1", true)).toBe(true);
    expect(telemetryOn(off, null, true)).toBe(false);
    expect(consentSource(off, "b1", true)).toBe("org");
    expect(consentSource(off, null, true)).toBe(null);
    expect(consentSource(off, "b1", false)).toBe(null);
    expect(consentSource({ telemetry: true, binding: "b1", telemetrySince: null }, "b1", false)).toBe("you");
  });

  test("consent source and since follow the org switch", () => {
    const { file } = files();
    let org = false;
    const consent = createConsent(file, () => "b1", () => org, () => "2026-12-04T11:00:00.000Z");
    expect(consent.current()).toBe(false);
    expect(consent.source()).toBe(null);
    org = true;
    expect(consent.current()).toBe(true);
    expect(consent.source()).toBe("org");
    expect(consent.since()).toBe("2026-12-04T11:00:00.000Z");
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
    expect(loadSettings(file)).toMatchObject({ telemetry: true, binding: "b1" });
    expect(loadSettings(file).telemetrySince).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(run("settings telemetry off", stateFile)).toContain("Telemetry is off");
    expect(loadSettings(file)).toEqual({ telemetry: false, binding: "b1", telemetrySince: null });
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

  test("under org telemetry, off is refused and changes nothing", () => {
    const { stateFile, file } = files();
    const org = () => ({ locked: true, telemetry: true });
    const reply = settingsCommand("settings telemetry off", { stateFile, binding: () => "b1", org });
    expect(reply).toContain("organisation turned telemetry on");
    expect(loadSettings(file)).toEqual(DEFAULT_SETTINGS);
    expect(existsSync(file)).toBe(false);
  });

  test("shows org telemetry and the lock", () => {
    const { stateFile } = files();
    const text = settingsCommand("settings", { stateFile, binding: () => "b1", org: () => ({ locked: true, telemetry: true }) });
    expect(text).toContain("Telemetry: on (org)");
    expect(text).toContain("Org lock: on");
  });

  test("signed out, off is not blocked by org telemetry", () => {
    const { stateFile } = files();
    const text = settingsCommand("settings telemetry off", { stateFile, binding: () => null, org: () => ({ locked: true, telemetry: true }) });
    expect(text).toContain("Telemetry is off");
  });

  test("an unknown value and an unknown setting are refused", () => {
    const { stateFile } = files();
    expect(run("settings telemetry maybe", stateFile)).toContain("on or off");
    expect(run("settings colour blue", stateFile)).toContain("Use /armor settings");
  });

  test("off deletes the unsent traces and usage on this device", () => {
    const { stateFile } = files();
    for (const sub of ["traces/spool", "usage/abc"]) {
      mkdirSync(join(dir, sub), { recursive: true });
      writeFileSync(join(dir, sub, "x.json"), "{}");
    }
    expect(settingsCommand("settings telemetry off", { stateFile, binding: () => "b1" })).toContain("deleted");
    expect(existsSync(join(dir, "traces"))).toBe(false);
    expect(existsSync(join(dir, "usage"))).toBe(false);
    expect(existsSync(stateFile.replace("policy.json", "settings.json"))).toBe(true);
  });

  test("turning on from off clears anything left from before; on while on keeps the queue", () => {
    const { stateFile } = files();
    mkdirSync(join(dir, "usage", "old"), { recursive: true });
    settingsCommand("settings telemetry on", { stateFile, binding: () => "b1" });
    expect(existsSync(join(dir, "usage"))).toBe(false);
    mkdirSync(join(dir, "usage", "queued"), { recursive: true });
    settingsCommand("settings telemetry on", { stateFile, binding: () => "b1" });
    expect(existsSync(join(dir, "usage", "queued"))).toBe(true);
  });

  test("consent with no stored binding is off", () => {
    expect(telemetryOn({ telemetry: true, binding: null, telemetrySince: null }, null)).toBe(false);
    expect(telemetryOn({ telemetry: true, binding: null, telemetrySince: null }, "b1")).toBe(false);
  });

  test("not a settings command returns null", () => {
    const { stateFile } = files();
    expect(run("list", stateFile)).toBeNull();
  });
});

describe("settings shows the effective consent", () => {
  test("a consent stored for another account reads as off", () => {
    const { stateFile, file } = files();
    saveSettings(file, { telemetry: true, binding: "b1", telemetrySince: "2026-12-04T10:00:00.000Z" });
    expect(settingsCommand("settings", { stateFile, binding: () => "b2" })).toContain("Telemetry: off (on for another account)");
    expect(settingsCommand("settings", { stateFile, binding: () => "b1" })).toContain("Telemetry: on");
  });
});
