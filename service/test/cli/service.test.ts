import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { resolvePaths, type Paths } from "../../src/paths.ts";
import { installService, serviceStatus, serviceUnit, uninstallService, unitRuntime, type Run } from "../../src/cli/service.ts";
import { chmodSync, writeFileSync } from "node:fs";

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
      expect(unit.text).not.toContain("After=default.target");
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
      expect(statSync(p.logsDir).isDirectory()).toBe(true);
    } finally {
      clean(p);
    }
  });

  test("Linux writes the unit, enables it and restarts it so an upgrade runs the new files", () => {
    const p = paths();
    const { run, calls } = fakeRun();
    try {
      const unit = installService({ platform: "linux", paths: p, run });
      expect(calls).toEqual([
        ["systemctl", "--user", "show-environment"],
        ["systemctl", "--user", "daemon-reload"],
        ["systemctl", "--user", "enable", "armorhermes.service"],
        ["systemctl", "--user", "restart", "armorhermes.service"],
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

  test("a bootstrap that fails for another reason falls back to launchctl load and checks the job with list", () => {
    const p = paths();
    const { run, calls } = fakeRun((cmd) => (cmd[1] === "bootstrap" ? { code: 125, output: "Domain does not support specified action" } : { code: 0, output: "" }));
    try {
      const unit = installService({ platform: "darwin", paths: p, run, uid: 501, sleep: () => {} });
      expect(calls.filter((c) => c[1] === "bootstrap")).toHaveLength(1);
      expect(calls.slice(-2)).toEqual([
        ["launchctl", "load", "-w", unit.file],
        ["launchctl", "list", "ai.armoriq.armorhermes"],
      ]);
      expect(existsSync(unit.file)).toBe(true);
    } finally {
      clean(p);
    }
  });

  test("a bootstrap that races the bootout is retried until launchd lets go of the old job", () => {
    const p = paths();
    let refused = 3;
    const naps: number[] = [];
    const { run, calls } = fakeRun((cmd) => (cmd[1] === "bootstrap" && refused-- > 0 ? { code: 5, output: "Bootstrap failed: 5: Input/output error" } : { code: 0, output: "" }));
    try {
      installService({ platform: "darwin", paths: p, run, uid: 501, sleep: (ms) => naps.push(ms) });
      expect(calls.filter((c) => c[1] === "bootstrap")).toHaveLength(4);
      expect(calls.some((c) => c[1] === "load")).toBe(false);
      expect(naps).toHaveLength(3);
    } finally {
      clean(p);
    }
  });

  test("a bootstrap still racing after 40 tries fails, without a load that could find the old job", () => {
    const p = paths();
    const { run, calls } = fakeRun((cmd) => (cmd[1] === "bootstrap" ? { code: 5, output: "Bootstrap failed: 5: Input/output error" } : { code: 0, output: "" }));
    try {
      expect(() => installService({ platform: "darwin", paths: p, run, uid: 501, sleep: () => {} })).toThrow(/launchctl bootstrap failed \(exit 5\)/);
      expect(calls.filter((c) => c[1] === "bootstrap" && c.length === 4)).toHaveLength(40);
      expect(calls.some((c) => c[1] === "load")).toBe(false);
    } finally {
      clean(p);
    }
  });

  test("a load that exits 0 without loading the job fails the install", () => {
    const p = paths();
    const { run } = fakeRun((cmd) =>
      cmd[1] === "bootstrap" ? { code: 125, output: "Domain does not support specified action" } : cmd[1] === "list" ? { code: 113, output: "Could not find service" } : { code: 0, output: "Load failed: 5" },
    );
    try {
      expect(() => installService({ platform: "darwin", paths: p, run, uid: 501, sleep: () => {} })).toThrow(/launchctl bootstrap failed/);
      expect(existsSync(serviceUnit("darwin", p).file)).toBe(false);
    } finally {
      clean(p);
    }
  });

  test("a failed re-install starts the previous job again", () => {
    const p = paths();
    try {
      const first = installService({ platform: "darwin", paths: p, run: fakeRun().run, uid: 501 });
      const before = readFileSync(first.file, "utf8");
      let failing = true;
      const { run, calls } = fakeRun((cmd) => (failing && (cmd[1] === "bootstrap" || cmd[1] === "load") ? { code: 1, output: "boom" } : { code: 0, output: "" }));
      const wrapped: Run = (cmd) => {
        const result = run(cmd);
        if (cmd[1] === "load") failing = false;
        return result;
      };
      expect(() => installService({ platform: "darwin", paths: p, run: wrapped, uid: 501, sleep: () => {} })).toThrow();
      expect(readFileSync(first.file, "utf8")).toBe(before);
      expect(calls.at(-1)).toEqual(["launchctl", "bootstrap", "gui/501", first.file]);
    } finally {
      clean(p);
    }
  });

  test("a failed bootstrap and load leaves no unit behind", () => {
    const p = paths();
    const { run } = fakeRun((cmd) => (cmd[1] === "bootstrap" || cmd[1] === "load" ? { code: 1, output: "boom" } : { code: 0, output: "" }));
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
    const { run } = fakeRun((cmd) => (cmd[1] === "bootstrap" || cmd[1] === "load" ? { code: 1, output: "boom" } : { code: 0, output: "" }));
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

describe("the unit's runtime", () => {
  const runtime = { node: "/opt/homebrew/bin/node", path: "/Users/a/.local/bin:/opt/homebrew/bin:/usr/bin:/bin" };

  test("the plist and the unit pass the absolute node and a PATH that finds hermes", () => {
    const p = paths();
    try {
      const mac = serviceUnit("darwin", p, runtime).text;
      expect(mac).toContain("<key>ARMORHERMES_NODE</key>\n    <string>/opt/homebrew/bin/node</string>");
      expect(mac).toContain(`<key>PATH</key>\n    <string>${runtime.path}</string>`);
      const linux = serviceUnit("linux", p, runtime).text;
      expect(linux).toContain("Environment=ARMORHERMES_NODE=/opt/homebrew/bin/node");
      expect(linux).toContain(`Environment=PATH=${runtime.path}`);
    } finally {
      clean(p);
    }
  });

  test("unitRuntime uses this node and puts the hermes and node directories before the system ones", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "armorhermes-path-"));
    try {
      writeFileSync(path.join(dir, "hermes"), "#!/bin/sh\n");
      chmodSync(path.join(dir, "hermes"), 0o755);
      const found = unitRuntime({ PATH: `/nowhere:${dir}` }, "/opt/node/bin/node");
      expect(found.node).toBe("/opt/node/bin/node");
      expect(found.path.split(":")).toEqual([dir, "/opt/node/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("installService writes the runtime it is given", () => {
    const p = paths();
    try {
      const unit = installService({ platform: "darwin", paths: p, run: fakeRun().run, uid: 501, runtime });
      expect(readFileSync(unit.file, "utf8")).toContain("/opt/homebrew/bin/node");
    } finally {
      clean(p);
    }
  });
});

describe("no systemd user session", () => {
  test("Linux without a user bus writes no unit and returns the command to start it by hand", () => {
    const p = paths();
    const { run, calls } = fakeRun((cmd) => (cmd[2] === "show-environment" ? { code: 1, output: "Failed to connect to bus" } : { code: 0, output: "" }));
    try {
      const unit = installService({ platform: "linux", paths: p, run });
      expect(unit.kind).toBe("manual");
      expect(unit.manual).toContain(path.join(p.binDir, "armorhermes-service"));
      expect(existsSync(serviceUnit("linux", p).file)).toBe(false);
      expect(calls).toEqual([["systemctl", "--user", "show-environment"]]);
    } finally {
      clean(p);
    }
  });
});
