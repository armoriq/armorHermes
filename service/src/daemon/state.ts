import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Paths } from "../paths.ts";

const KEY_BYTES = 32;

export interface Posture {
  readonly mode: "monitor" | "enforce";
  readonly signed_in: boolean;
}

export function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const info = lstatSync(dir);
  if (!info.isDirectory() || info.uid !== process.getuid?.()) throw new Error(`${dir} is not a directory owned by this user`);
  if (info.mode & 0o077) chmodSync(dir, 0o700);
}

export function writeAtomic(file: string, contents: string): void {
  ensurePrivateDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, contents, { mode: 0o600, flag: "wx" });
    renameSync(tmp, file);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {}
    throw error;
  }
}

function readPrivateKey(file: string): Buffer | null {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return null;
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid?.() || info.mode & 0o077) return null;
    const buf = Buffer.alloc(KEY_BYTES * 2 + 2);
    const text = buf.subarray(0, readSync(fd, buf)).toString("ascii").trim();
    return /^[0-9a-f]{64}$/.test(text) ? Buffer.from(text, "hex") : null;
  } finally {
    closeSync(fd);
  }
}

export function loadOrCreateKey(paths: Paths): Buffer {
  const existing = readPrivateKey(paths.key);
  if (existing) return existing;
  const key = randomBytes(KEY_BYTES);
  writeAtomic(paths.key, `${key.toString("hex")}\n`);
  return key;
}

export function writePosture(paths: Paths, posture: Posture): void {
  writeAtomic(paths.posture, `${JSON.stringify(posture)}\n`);
}

export function writeInstallMarker(paths: Paths, version: string, now: Date = new Date()): void {
  try {
    lstatSync(paths.install);
    return;
  } catch {}
  writeAtomic(paths.install, `${JSON.stringify({ product: "armorhermes", version, installedAt: now.toISOString() })}\n`);
}
