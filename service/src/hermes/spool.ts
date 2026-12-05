import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, renameSync, unlinkSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import type { Log } from "../core/types.ts";

export const SETTLE_MS = 1_000;

function takeSpool(spool: string, log: Log): string | null {
  let fd: number;
  try {
    fd = openSync(spool, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) log.warn("event spool not readable", { error: String(error) });
    return null;
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid?.() || info.mode & 0o077) {
      log.warn("event spool is not a private file owned by this user; not read");
      return null;
    }
  } finally {
    closeSync(fd);
  }
  const taken = `${spool}.${process.pid}.${randomBytes(4).toString("hex")}.draining`;
  try {
    renameSync(spool, taken);
    return taken;
  } catch {
    return null;
  }
}

// A plugin append already in flight when the spool is renamed lands in the taken file; the
// settle delay covers that, not a writer stalled for longer.
export async function drainSpool(spool: string, handle: (event: unknown) => void, log: Log, settleMs = SETTLE_MS): Promise<number> {
  const taken = takeSpool(spool, log);
  if (!taken) return 0;
  if (settleMs > 0) await sleep(settleMs);
  let handled = 0;
  try {
    for (const line of readFileSync(taken, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        handle(JSON.parse(line));
        handled += 1;
      } catch {
        log.warn("unreadable spooled event skipped");
      }
    }
  } finally {
    try {
      unlinkSync(taken);
    } catch {}
  }
  return handled;
}
