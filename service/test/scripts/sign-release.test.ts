import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { signRelease } from "../../scripts/sign-release.ts";
import { RELEASE_PUBLIC_KEY, releaseScope, verifySums } from "../../src/daemon/release-key.ts";

function keys() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return { pub: publicKey.export({ type: "spki", format: "pem" }).toString(), key: privateKey.export({ type: "pkcs8", format: "pem" }).toString() };
}

describe("release signing", () => {
  test("SHA256SUMS.sig verifies with the matching key and fails with any change", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "armorhermes-sign-"));
    const k = keys();
    try {
      writeFileSync(path.join(dir, "SHA256SUMS"), `${"a".repeat(64)}  armorhermes-0.1.0.tar.gz\n`);
      signRelease(dir, k.key, { channel: "stable", tag: "v0.1.0" });
      const sums = readFileSync(path.join(dir, "SHA256SUMS"));
      const sig = readFileSync(path.join(dir, "SHA256SUMS.sig"), "utf8");
      expect(verifySums(sums, sig, k.pub)).toBe(true);
      expect(verifySums(Buffer.from(`${sums}x`), sig, k.pub)).toBe(false);
      expect(verifySums(sums, sig, keys().pub)).toBe(false);
      expect(verifySums(sums, "not base64 at all", k.pub)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("signing without a key fails", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "armorhermes-sign-"));
    try {
      writeFileSync(path.join(dir, "SHA256SUMS"), "x\n");
      expect(() => signRelease(dir, "", { channel: "stable", tag: "v0.1.0" })).toThrow(/signing key/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the shipped public key is an Ed25519 key", () => {
    expect(RELEASE_PUBLIC_KEY).toContain("BEGIN PUBLIC KEY");
    expect(verifySums("x", Buffer.alloc(64).toString("base64"), RELEASE_PUBLIC_KEY)).toBe(false);
  });

  test("the signed SHA256SUMS names its channel and tag", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "armorhermes-sign-"));
    try {
      writeFileSync(path.join(dir, "SHA256SUMS"), `${"a".repeat(64)}  armorhermes-0.1.0.tar.gz\n`);
      signRelease(dir, keys().key, { channel: "dev", tag: "dev-latest" });
      const sums = readFileSync(path.join(dir, "SHA256SUMS"), "utf8");
      expect(releaseScope(sums)).toEqual({ channel: "dev", tag: "dev-latest" });
      expect(sums).toContain("armorhermes-0.1.0.tar.gz");
      expect(releaseScope("no header\n")).toBe(null);
      expect(() => signRelease(dir, keys().key, { channel: "beta" as "dev", tag: "x" })).toThrow(/channel/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
