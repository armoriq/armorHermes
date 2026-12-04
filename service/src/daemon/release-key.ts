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
