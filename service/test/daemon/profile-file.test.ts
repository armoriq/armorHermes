import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deleteProfile, listProfiles, loadProfile, profileFile, saveProfile } from "../../src/daemon/profile-file.ts";
import { getTemplateNames } from "../../src/core/policy-templates.ts";

let dir = "";
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = "";
});

function file(): string {
  dir = mkdtempSync(join(tmpdir(), "ah-profiles-"));
  return profileFile(join(dir, "policy.json"));
}

const policy = { schemaVersion: "armor.policy.v1", defaults: { decision: "deny" }, statements: [] };

describe("profile store", () => {
  test("the eight templates are seeded as built-in profiles", () => {
    const profiles = listProfiles(file(), new Date("2026-12-02T10:00:00.000Z"));
    expect(profiles.map((entry) => entry.profile.name)).toEqual([...getTemplateNames()].sort());
    expect(profiles.every((entry) => entry.profile.createdBy === "builtin")).toBe(true);
  });

  test("saving a user profile bumps its version and keeps the first creation time", () => {
    const path = file();
    const first = saveProfile(path, "mine", "", policy, new Date("2026-12-02T10:00:00.000Z"));
    const second = saveProfile(path, "mine", "second", policy, new Date("2026-12-03T10:00:00.000Z"));
    expect(first.version).toBe(1);
    expect(second.version).toBe(2);
    expect(second.profile.createdBy).toBe("user");
    expect(second.profile.createdAt).toBe("2026-12-02T10:00:00.000Z");
    expect(loadProfile(path, "mine")?.profile.description).toBe("second");
  });

  test("a user profile can be deleted, a built-in one cannot", () => {
    const path = file();
    saveProfile(path, "mine", "", policy);
    expect(deleteProfile(path, "mine")).toBe(true);
    expect(loadProfile(path, "mine")).toBeNull();
    expect(deleteProfile(path, "balanced")).toBe(false);
    expect(loadProfile(path, "balanced")).not.toBeNull();
  });

  test("an unknown profile is null", () => {
    expect(loadProfile(file(), "nope")).toBeNull();
  });
});
