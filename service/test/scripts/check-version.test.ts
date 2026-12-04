import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { versionProblems } from "../../../scripts/check-version.ts";

function repo(files: { plugin?: string; pkg?: string; changelog?: string }): string {
  const root = mkdtempSync(path.join(tmpdir(), "armorhermes-version-"));
  if (files.plugin !== undefined) {
    mkdirSync(path.join(root, "armorhermes"), { recursive: true });
    writeFileSync(path.join(root, "armorhermes", "plugin.yaml"), files.plugin);
  }
  if (files.pkg !== undefined) {
    mkdirSync(path.join(root, "service"), { recursive: true });
    writeFileSync(path.join(root, "service", "package.json"), files.pkg);
  }
  if (files.changelog !== undefined) writeFileSync(path.join(root, "CHANGELOG.md"), files.changelog);
  return root;
}

const plugin = (version: string) => `name: armorhermes\nversion: "${version}"\n`;
const pkg = (version: string) => `${JSON.stringify({ name: "@armorhermes/service", version }, null, 2)}\n`;

describe("versionProblems", () => {
  test("accepts a version that agrees in plugin.yaml, package.json and the CHANGELOG", () => {
    const root = repo({ plugin: plugin("1.2.3"), pkg: pkg("1.2.3"), changelog: "# Changelog\n\n## [1.2.3]\n" });
    try {
      expect(versionProblems(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("reports a plugin.yaml version that disagrees with package.json", () => {
    const root = repo({ plugin: plugin("1.2.3"), pkg: pkg("1.2.4"), changelog: "# Changelog\n\n## [Unreleased]\n" });
    try {
      const problems = versionProblems(root);
      expect(problems.length).toBe(1);
      expect(problems[0]).toContain("1.2.3");
      expect(problems[0]).toContain("1.2.4");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("reports a CHANGELOG top that disagrees with the package version", () => {
    const root = repo({ plugin: plugin("1.2.3"), pkg: pkg("1.2.3"), changelog: "# Changelog\n\n## [1.2.2]\n" });
    try {
      const problems = versionProblems(root);
      expect(problems.length).toBe(1);
      expect(problems[0]).toContain("CHANGELOG");
      expect(problems[0]).toContain("1.2.2");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("allows an unreleased changelog before the first release", () => {
    const root = repo({ plugin: plugin("0.1.0"), pkg: pkg("0.1.0"), changelog: "# Changelog\n\n## [Unreleased]\n\n### Added\n" });
    try {
      expect(versionProblems(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("reports a missing file", () => {
    const root = repo({ plugin: plugin("1.2.3"), changelog: "# Changelog\n" });
    try {
      expect(versionProblems(root).join("\n")).toContain("service/package.json");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
