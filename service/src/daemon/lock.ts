import { randomBytes } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

// Node has no flock(2): a dead owner's lock is taken over after a liveness check.
export interface InstanceLock {
  release(): void;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return typeof error === "object" && error !== null && "code" in error && error.code === "EPERM";
  }
}

function read(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

export function acquireInstanceLock(file: string): InstanceLock | null {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const mine = `${process.pid}\n`;
  for (let attempt = 0; attempt < 2; attempt++) {
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, mine, { mode: 0o600 });
    try {
      linkSync(tmp, file);
      return {
        release: () => {
          if (read(file) === mine) breakLock(file);
        },
      };
    } catch (error) {
      if (typeof error !== "object" || error === null || !("code" in error) || error.code !== "EEXIST") throw error;
    } finally {
      try {
        unlinkSync(tmp);
      } catch {}
    }
    const seen = read(file);
    if (seen === null) continue;
    const owner = Number.parseInt(seen.trim(), 10);
    if (Number.isInteger(owner) && owner > 1 && alive(owner)) return null;
    if (!takeOver(file, seen)) return null;
  }
  return null;
}

// Moves the lock aside and keeps it gone only if it still holds what was judged stale, so two
// starters that both saw a dead owner do not remove each other's fresh lock. A third starter that
// links its lock in during the moment the file is aside can still race.
export function takeOver(file: string, seen: string): boolean {
  const aside = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.stale`;
  try {
    renameSync(file, aside);
  } catch {
    return read(file) === null;
  }
  if (read(aside) === seen) {
    breakLock(aside);
    return true;
  }
  try {
    linkSync(aside, file);
  } catch {}
  breakLock(aside);
  return false;
}

export function breakLock(file: string): void {
  try {
    unlinkSync(file);
  } catch {}
}
