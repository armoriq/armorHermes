import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runPing } from "../../src/reach/ping.ts";
import { claimDay, countsDir, ensureInstallId, environmentFor, pingEnabled } from "../../src/reach/state.ts";

// The ArmorIQ install-ping contract, v1.
const contract = JSON.parse(readFileSync(path.join(import.meta.dir, "../fixtures/install-ping-v1.json"), "utf8")) as {
  schema: { required: string[]; properties: Record<string, { type?: string; pattern?: string; enum?: string[] }> };
  examples: { valid: Array<Record<string, unknown>> };
  origins: Record<string, string[]>;
  optOut: { testVectors: Array<{ env: Record<string, string>; settings?: unknown; settingsJson?: unknown; settingsReadable?: boolean; enabled: boolean; pluginConfig?: unknown; plugin?: string }> };
};

const homes: string[] = [];
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});
const home = () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ah-reach-"));
  homes.push(dir);
  return dir;
};

describe("install-ping contract v1", () => {
  // The vectors every plugin must pass; the contract has none specific to ArmorHermes. ArmorHermes' consent
  // (/armor settings telemetry) is checked before these opt-outs, so with it off the ping is off.
  const vectors = contract.optOut.testVectors.filter((v) => v.plugin === undefined && !("pluginConfig" in v));

  test("there are vectors to check", () => {
    expect(vectors.length).toBeGreaterThan(20);
  });

  for (const [i, v] of vectors.entries()) {
    test(`opt-out vector ${i + 1} gives ${v.enabled} and writes no reach state`, async () => {
      const dir = home();
      const file = path.join(dir, ".armoriq/settings.json");
      const write = (text: string) => (mkdirSync(path.dirname(file), { recursive: true }), writeFileSync(file, text));
      if ("settingsJson" in v) write(JSON.stringify(v.settingsJson));
      else if (v.settings !== null || v.settingsReadable === false) write(v.settings === "malformed" ? "{" : JSON.stringify(v.settings ?? {}));
      if (v.settingsReadable === false) chmodSync(file, 0);
      expect(await pingEnabled({ env: v.env, home: dir, telemetry: () => true })).toBe(v.enabled);
      expect(await pingEnabled({ env: v.env, home: dir, telemetry: () => false })).toBe(false);
      expect(existsSync(path.join(dir, ".armoriq/install-id"))).toBe(false);
    });
  }

  test("origins match byte for byte", () => {
    for (const [environment, origins] of Object.entries(contract.origins)) for (const url of origins) expect(environmentFor(url)).toBe(environment as "production" | "staging");
    for (const url of ["http://api.armoriq.ai", "https://api.armoriq.ai/", "https://api.armoriq.ai:443", "https://API.ARMORIQ.AI", "https://api.armoriq.ai.evil.test", "http://localhost:3000", ""]) expect(environmentFor(url)).toBeNull();
  });

  test("the ping body has every required field and nothing else", async () => {
    const dir = home();
    let body: Record<string, unknown> = {};
    await runPing(
      { backend: "https://api.armoriq.ai", pluginVersion: "0.1.0", hostVersion: "0.23.5", telemetry: () => true, signedIn: () => false },
      { home: dir, env: {}, platform: "linux", fetch: async (_url, init) => ((body = JSON.parse(String(init.body))), new Response(null, { status: 204 })) },
    );
    expect(Object.keys(body).sort()).toEqual([...contract.schema.required].sort());
    for (const [key, spec] of Object.entries(contract.schema.properties)) {
      const value = body[key];
      if (spec.type === "string") expect(typeof value === "string" || value === null).toBe(true);
      if (spec.type === "integer") expect(Number.isInteger(value)).toBe(true);
      if (spec.type === "boolean") expect(typeof value).toBe("boolean");
      if (spec.type === "array") expect(Array.isArray(value)).toBe(true);
      if (spec.pattern && typeof value === "string") expect(value).toMatch(new RegExp(spec.pattern));
      if (spec.enum) expect(spec.enum).toContain(value as string);
    }
    // The backend allows only listed plugin and host pairs; its own example for ArmorHermes is the pair sent.
    expect(contract.examples.valid.some((e) => e.plugin === body.plugin && e.hostAgent === body.hostAgent)).toBe(true);
  });
});

describe("install id and daily claim", () => {
  test("the install id is complete, private and reused", async () => {
    const dir = home();
    const id = await ensureInstallId(dir);
    expect(await ensureInstallId(dir)).toBe(id);
    const base = path.join(dir, ".armoriq");
    expect(readFileSync(path.join(base, "install-id"), "utf8")).toBe(`${id}\n`);
    expect(lstatSync(base).mode & 0o777).toBe(0o700);
    expect(lstatSync(path.join(base, "install-id")).mode & 0o777).toBe(0o600);
  });

  for (const kind of ["symlink", "invalid", "directory"] as const) {
    test(`an existing ${kind} install id is never replaced`, async () => {
      const dir = home();
      const base = path.join(dir, ".armoriq");
      mkdirSync(base);
      const file = path.join(base, "install-id");
      if (kind === "symlink") {
        writeFileSync(path.join(dir, "target"), "secret");
        symlinkSync(path.join(dir, "target"), file);
      } else if (kind === "directory") mkdirSync(file);
      else writeFileSync(file, "bad\n");
      const before = lstatSync(file).ino;
      expect(await ensureInstallId(dir)).toBeNull();
      expect(lstatSync(file).ino).toBe(before);
      expect(readdirSync(base)).toEqual(["install-id"]);
    });
  }

  test("one claim per UTC day and environment; an impossible date is refused", async () => {
    const dir = home();
    const claim = (day: string, environment: "production" | "staging" = "production") => claimDay({ home: dir, environment, day });
    expect(await claim("2026-11-14")).toBe(true);
    expect(await claim("2026-11-14")).toBe(false);
    expect(await claim("2026-11-14", "staging")).toBe(true);
    expect(await claim("2026-02-30")).toBe(false);
    expect(existsSync(countsDir(dir, "production"))).toBe(true);
  });
});
