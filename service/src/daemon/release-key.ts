// The Ed25519 key that signs every release's SHA256SUMS. The release workflow signs with the
// matching private key (secret ARMORHERMES_RELEASE_SIGNING_KEY); the updater and the installer refuse
// a release whose SHA256SUMS.sig does not verify, so a checksum file swapped on the release page is
// not enough to ship code.
import { verify } from "node:crypto";

export const RELEASE_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAh0+QQtLJWNnFLlHMDsYTtaFVquIo+27B7Xwv9mdw66Y=
-----END PUBLIC KEY-----
`;

// Honored only together with an update or release URL override, for tests and local releases.
export const PUBLIC_KEY_ENV = "ARMORHERMES_RELEASE_PUBKEY";

export function verifySums(sums: Uint8Array | string, signatureBase64: string, publicKey: string = RELEASE_PUBLIC_KEY): boolean {
  try {
    const signature = Buffer.from(signatureBase64.trim(), "base64");
    if (signature.length !== 64) return false;
    return verify(null, typeof sums === "string" ? Buffer.from(sums) : sums, publicKey, signature);
  } catch {
    return false;
  }
}

// What a signature is for. The workflow writes these comment lines at the top of SHA256SUMS before
// signing it, so a SHA256SUMS signed for dev cannot stand in on stable, nor one tag's for another.
// Checksum readers skip them: a comment line has no archive name in its second field.
export interface ReleaseScope {
  readonly channel: "stable" | "dev";
  readonly tag: string;
}

export function releaseHeader(channel: string, tag: string): string {
  return `# armorhermes release\n# channel: ${channel}\n# tag: ${tag}\n`;
}

export function releaseScope(sums: string): ReleaseScope | null {
  const match = /^# armorhermes release\n# channel: (stable|dev)\n# tag: (\S+)\n/.exec(sums.replace(/\r\n/g, "\n"));
  return match ? { channel: match[1] as ReleaseScope["channel"], tag: match[2] as string } : null;
}

