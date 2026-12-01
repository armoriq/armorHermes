import { linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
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

export function acquireInstanceLock(file: string): InstanceLock | null {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 2; attempt++) {
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${process.pid}\n`, { mode: 0o600 });
    try {
      linkSync(tmp, file);
      return {
        release: () => {
          try {
            unlinkSync(file);
          } catch {}
        },
      };
    } catch (error) {
      if (typeof error !== "object" || error === null || !("code" in error) || error.code !== "EEXIST") throw error;
    } finally {
      try {
        unlinkSync(tmp);
      } catch {}
    }
    let owner = Number.NaN;
    try {
      owner = Number.parseInt(readFileSync(file, "utf8").trim(), 10);
    } catch {}
    if (Number.isInteger(owner) && owner > 1 && alive(owner)) return null;
    breakLock(file);
  }
  return null;
}

export function breakLock(file: string): void {
  try {
    unlinkSync(file);
  } catch {}
}
