// Signs <dir>/SHA256SUMS with the release key into <dir>/SHA256SUMS.sig (base64 Ed25519).
// Usage: bun scripts/sign-release.ts --dir dist/release   (key PEM in ARMORHERMES_RELEASE_SIGNING_KEY)
import { sign } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

export const SIGNING_KEY_ENV = "ARMORHERMES_RELEASE_SIGNING_KEY";

export function signRelease(dir: string, privateKeyPem: string): string {
  if (privateKeyPem.trim() === "") throw new Error(`no signing key: set ${SIGNING_KEY_ENV}`);
  const sums = readFileSync(path.join(dir, "SHA256SUMS"));
  const file = path.join(dir, "SHA256SUMS.sig");
  writeFileSync(file, `${sign(null, sums, privateKeyPem).toString("base64")}\n`);
  return file;
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: { dir: { type: "string" } }, strict: true });
    if (!values.dir) throw new Error("pass --dir <release dir>");
    console.log(`signed ${signRelease(path.resolve(values.dir), process.env[SIGNING_KEY_ENV] ?? "")}`);
  } catch (error) {
    console.error(`sign-release: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
