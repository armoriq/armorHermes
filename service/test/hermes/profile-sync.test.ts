import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BackendAccess } from "../../src/adapter/backend-http.ts";
import { pullProfileFromBackend, pushProfileToBackend } from "../../src/hermes/profile-sync.ts";
import { stubBackend } from "../adapter/support/backend.ts";

let dir = "";
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = "";
});

const profile = {
  profile: { name: "mine", description: "", createdAt: "2026-12-02T10:00:00.000Z", updatedAt: "2026-12-02T10:00:00.000Z", createdBy: "user" as const },
  version: 1,
  policy: { schemaVersion: "armor.policy.v1", defaults: { decision: "deny" }, statements: [] },
};

describe("pushProfileToBackend", () => {
  test("writes the draft and proposes it, then tells the user to confirm", async () => {
    const backend = stubBackend({
      "PUT /policies/profiles/draft": () => Response.json({ ok: true }),
      "POST /policies/profiles/propose": () => Response.json({ ok: true }),
    });
    const result = await pushProfileToBackend({ login: backend.login, client: "c" }, profile);
    backend.stop();
    expect(result.ok).toBe(true);
    expect(result.text).toContain("Confirm it in the dashboard");
    expect(backend.seen.map((entry) => `${entry.method} ${entry.path}`)).toEqual(["PUT /policies/profiles/draft", "POST /policies/profiles/propose"]);
    expect(backend.seen[0]?.body).toEqual({ policy: profile.policy });
  });

  test("a refused draft is reported and nothing is proposed", async () => {
    const backend = stubBackend({ "PUT /policies/profiles/draft": () => Response.json({ message: "no" }, { status: 403 }) });
    const result = await pushProfileToBackend({ login: backend.login, client: "c" }, profile);
    backend.stop();
    expect(result.ok).toBe(false);
    expect(result.text).toContain("draft failed");
    expect(backend.seen).toHaveLength(1);
  });

  test("signed out says how to sign in", async () => {
    expect((await pushProfileToBackend(null, profile)).text).toContain("needs a sign-in");
  });
});

describe("pullProfileFromBackend", () => {
  const access = (backend: ReturnType<typeof stubBackend>): BackendAccess => ({ login: backend.login, client: "c" });

  test("returns the active org policy", async () => {
    const backend = stubBackend({ "GET /policies/profiles/active": () => Response.json({ version: 2, policy: profile.policy }) });
    const result = await pullProfileFromBackend(access(backend));
    backend.stop();
    expect(result.ok).toBe(true);
    expect(result.policy).toEqual(profile.policy);
  });

  test("a workspace policy that does not compile is not returned", async () => {
    const backend = stubBackend({ "GET /policies/profiles/active": () => Response.json({ version: 2, policy: { defaults: { decision: "allow" }, statements: [] } }) });
    const result = await pullProfileFromBackend(access(backend));
    backend.stop();
    expect(result.ok).toBe(false);
    expect(result.policy).toBeUndefined();
    expect(result.text).toContain("schemaVersion");
  });

  test("an org with no policy says so", async () => {
    const backend = stubBackend({ "GET /policies/profiles/active": () => Response.json({ version: 0, policy: null }) });
    const result = await pullProfileFromBackend(access(backend));
    backend.stop();
    expect(result.text).toBe("No org profiles found on backend.");
    expect(result.policy).toBeUndefined();
  });

  test("signed out says how to sign in", async () => {
    expect((await pullProfileFromBackend(null)).text).toContain("needs a sign-in");
  });
});
