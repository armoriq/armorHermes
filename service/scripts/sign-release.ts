// Writes the release scope (channel and tag) at the top of <dir>/SHA256SUMS and signs the result with
// the release key into <dir>/SHA256SUMS.sig (base64 Ed25519).
// Usage: bun scripts/sign-release.ts --dir dist/release --channel stable|dev --tag v1.2.3|dev-latest
//        (key PEM in ARMORHERMES_RELEASE_SIGNING_KEY)
import { sign } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { releaseHeader, releaseScope, type ReleaseScope } from "../src/daemon/release-key.ts";

export const SIGNING_KEY_ENV = "ARMORHERMES_RELEASE_SIGNING_KEY";

export function signRelease(dir: string, privateKeyPem: string, scope: ReleaseScope): string {
  if (privateKeyPem.trim() === "") throw new Error(`no signing key: set ${SIGNING_KEY_ENV}`);
  if (scope.channel !== "stable" && scope.channel !== "dev") throw new Error(`channel must be stable or dev, got ${String(scope.channel)}`);
  if (!/^(v\d+\.\d+\.\d+|dev-latest)$/.test(scope.tag)) throw new Error(`tag must be vX.Y.Z or dev-latest, got ${scope.tag}`);
  const sumsFile = path.join(dir, "SHA256SUMS");
  let body = readFileSync(sumsFile, "utf8");
  if (releaseScope(body) !== null) body = body.split("\n").slice(3).join("\n");
  const sums = Buffer.from(`${releaseHeader(scope.channel, scope.tag)}${body}`);
  writeFileSync(sumsFile, sums);
  const file = path.join(dir, "SHA256SUMS.sig");
  writeFileSync(file, `${sign(null, sums, privateKeyPem).toString("base64")}\n`);
  return file;
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: { dir: { type: "string" }, channel: { type: "string" }, tag: { type: "string" } }, strict: true });
    if (!values.dir || !values.channel || !values.tag) throw new Error("pass --dir <release dir> --channel stable|dev --tag <tag>");
    const scope = { channel: values.channel as ReleaseScope["channel"], tag: values.tag };
    console.log(`signed ${signRelease(path.resolve(values.dir), process.env[SIGNING_KEY_ENV] ?? "", scope)}`);
  } catch (error) {
    console.error(`sign-release: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
