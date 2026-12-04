import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { resolvePaths, type Paths } from "../../src/paths.ts";
import { installService, serviceStatus, serviceUnit, uninstallService, type Run } from "../../src/cli/service.ts";

function paths(): Paths {
  const home = mkdtempSync(path.join(tmpdir(), "armorhermes-unit-"));
  return resolvePaths({ HOME: home });
}

function fakeRun(answer: (cmd: string[]) => { code: number; output: string } = () => ({ code: 0, output: "" })) {
  const calls: string[][] = [];
  const run: Run = (cmd) => {
    calls.push([...cmd]);
    return answer([...cmd]);
  };
  return { run, calls };
}

const clean = (p: Paths) => rmSync(p.home, { recursive: true, force: true });

describe("serviceUnit", () => {
  test("macOS writes a launchd plist that restarts after a non-zero exit, including 75", () => {
    const p = paths();
    try {
      const unit = serviceUnit("darwin", p);
      expect(unit.file).toBe(path.join(p.home, "Library", "LaunchAgents", "ai.armoriq.armorhermes.plist"));
      expect(unit.text).toContain("<string>ai.armoriq.armorhermes</string>");
      expect(unit.text).toContain(`<string>${path.join(p.binDir, "armorhermes-service")}</string>`);
      expect(unit.text).toContain("<key>KeepAlive</key>");
      expect(unit.text).toContain("<key>SuccessfulExit</key>");
      expect(unit.text).toContain("<false/>");
      expect(unit.text).toContain(path.join(p.logsDir, "service.stdout.log"));
      expect(unit.text).toContain(path.join(p.logsDir, "service.stderr.log"));
      expect(unit.text).toContain(`<string>${p.home}</string>`);
    } finally {
      clean(p);
    }
  });

  test("Linux writes a systemd user unit that restarts on failure", () => {
    const p = paths();
    try {
      const unit = serviceUnit("linux", p);
      expect(unit.file).toBe(path.join(p.home, ".config", "systemd", "user", "armorhermes.service"));
      expect(unit.text).toContain(`ExecStart=${path.join(p.binDir, "armorhermes-service")}`);
      expect(unit.text).toContain("Restart=on-failure");
      expect(unit.text).toContain("WantedBy=default.target");
      expect(unit.text).toContain("Description=ArmorIQ ArmorHermes service");
    } finally {
      clean(p);
    }
  });

  test("a path with spaces is quoted for systemd and escaped for XML", () => {
    const home = mkdtempSync(path.join(tmpdir(), "armor hermes & co-"));
    const p = resolvePaths({ HOME: home });
    try {
      const mac = serviceUnit("darwin", p);
      expect(mac.text).toContain(`${home.replaceAll("&", "&amp;")}`);
      const linux = serviceUnit("linux", p);
      expect(linux.text).toContain(`ExecStart="${path.join(p.binDir, "armorhermes-service")}"`);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("installService", () => {
  test("macOS writes the plist and bootstraps it in the user's GUI domain", () => {
    const p = paths();
    const { run, calls } = fakeRun();
    try {
      const unit = installService({ platform: "darwin", paths: p, run, uid: 501 });
      expect(statSync(unit.file).mode & 0o777).toBe(0o644);
      expect(readFileSync(unit.file, "utf8")).toBe(serviceUnit("darwin", p).text);
      expect(calls).toEqual([
        ["launchctl", "bootout", "gui/501/ai.armoriq.armorhermes"],
        ["launchctl", "bootstrap", "gui/501", unit.file],
      ]);
    } finally {
      clean(p);
    }
  });

  test("Linux writes the unit and enables it now", () => {
    const p = paths();
    const { run, calls } = fakeRun();
    try {
      const unit = installService({ platform: "linux", paths: p, run });
      expect(calls).toEqual([
        ["systemctl", "--user", "daemon-reload"],
        ["systemctl", "--user", "enable", "--now", "armorhermes.service"],
      ]);
      expect(existsSync(unit.file)).toBe(true);
    } finally {
      clean(p);
    }
  });

  test("re-installing replaces the one unit and starts it again", () => {
    const p = paths();
    const { run } = fakeRun();
    try {
      installService({ platform: "darwin", paths: p, run, uid: 501 });
      installService({ platform: "darwin", paths: p, run, uid: 501 });
      expect(readdirSync(path.dirname(serviceUnit("darwin", p).file))).toEqual(["ai.armoriq.armorhermes.plist"]);
    } finally {
      clean(p);
    }
  });

  test("a failed bootstrap leaves no unit behind", () => {
    const p = paths();
    const { run } = fakeRun((cmd) => (cmd[1] === "bootstrap" ? { code: 1, output: "boom" } : { code: 0, output: "" }));
    try {
      expect(() => installService({ platform: "darwin", paths: p, run, uid: 501 })).toThrow(/launchctl bootstrap failed/);
      expect(existsSync(serviceUnit("darwin", p).file)).toBe(false);
    } finally {
      clean(p);
    }
  });

  test("a failed re-install restores the previous unit", () => {
    const p = paths();
    const unit = serviceUnit("darwin", p);
    mkdirSync(path.dirname(unit.file), { recursive: true });
    const { run } = fakeRun((cmd) => (cmd[1] === "bootstrap" ? { code: 1, output: "boom" } : { code: 0, output: "" }));
    try {
      const first = installService({ platform: "darwin", paths: p, run: fakeRun().run, uid: 501 });
      const before = readFileSync(first.file, "utf8");
      expect(() => installService({ platform: "darwin", paths: p, run, uid: 501 })).toThrow();
      expect(readFileSync(unit.file, "utf8")).toBe(before);
    } finally {
      clean(p);
    }
  });

  test("a failed enable on Linux removes the unit", () => {
    const p = paths();
    const { run } = fakeRun((cmd) => (cmd[2] === "enable" ? { code: 1, output: "no systemd" } : { code: 0, output: "" }));
    try {
      expect(() => installService({ platform: "linux", paths: p, run })).toThrow(/systemctl enable failed/);
      expect(existsSync(serviceUnit("linux", p).file)).toBe(false);
    } finally {
      clean(p);
    }
  });
});

describe("uninstallService", () => {
  test("macOS boots the job out and removes the plist", () => {
    const p = paths();
    const { run, calls } = fakeRun();
    try {
      const unit = installService({ platform: "darwin", paths: p, run, uid: 501 });
      calls.length = 0;
      uninstallService({ platform: "darwin", paths: p, run, uid: 501 });
      expect(calls).toContainEqual(["launchctl", "bootout", "gui/501/ai.armoriq.armorhermes"]);
      expect(existsSync(unit.file)).toBe(false);
    } finally {
      clean(p);
    }
  });

  test("Linux disables the unit, removes it and reloads", () => {
    const p = paths();
    const { run, calls } = fakeRun();
    try {
      const unit = installService({ platform: "linux", paths: p, run });
      calls.length = 0;
      uninstallService({ platform: "linux", paths: p, run });
      expect(calls).toEqual([
        ["systemctl", "--user", "disable", "--now", "armorhermes.service"],
        ["systemctl", "--user", "daemon-reload"],
      ]);
      expect(existsSync(unit.file)).toBe(false);
    } finally {
      clean(p);
    }
  });

  test("removing a service that was never installed does not throw", () => {
    const p = paths();
    const { run } = fakeRun(() => ({ code: 1, output: "not loaded" }));
    try {
      expect(() => uninstallService({ platform: "darwin", paths: p, run, uid: 501 })).not.toThrow();
    } finally {
      clean(p);
    }
  });
});

describe("serviceStatus", () => {
  test("a missing unit is reported as missing without running a command", () => {
    const p = paths();
    const { run, calls } = fakeRun();
    try {
      expect(serviceStatus({ platform: "darwin", paths: p, run, uid: 501 })).toBe("missing");
      expect(calls).toEqual([]);
    } finally {
      clean(p);
    }
  });

  test("launchd reports running when the job is loaded", () => {
    const p = paths();
    installService({ platform: "darwin", paths: p, run: fakeRun().run, uid: 501 });
    try {
      expect(serviceStatus({ platform: "darwin", paths: p, run: fakeRun().run, uid: 501 })).toBe("running");
      expect(serviceStatus({ platform: "darwin", paths: p, run: fakeRun(() => ({ code: 3, output: "not found" })).run, uid: 501 })).toBe("stopped");
    } finally {
      clean(p);
    }
  });

  test("systemd reports running only for active", () => {
    const p = paths();
    installService({ platform: "linux", paths: p, run: fakeRun().run });
    try {
      expect(serviceStatus({ platform: "linux", paths: p, run: fakeRun(() => ({ code: 0, output: "active" })).run })).toBe("running");
      expect(serviceStatus({ platform: "linux", paths: p, run: fakeRun(() => ({ code: 3, output: "inactive" })).run })).toBe("stopped");
    } finally {
      clean(p);
    }
  });
});
