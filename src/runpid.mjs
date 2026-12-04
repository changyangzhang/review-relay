// One live review per PR. Each start archives the previous run's files, so a second start on top of a live run
// would mix two processes in one folder; the viewer already refuses it, and so does the command line.
import { readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
}

// The pid in <dir>/run.pid when it is another live process, else null.
export async function liveRun(dir) {
  const pid = parseInt((await readFile(join(dir, "run.pid"), "utf8").catch(() => "")), 10);
  return Number.isFinite(pid) && pid !== process.pid && pidAlive(pid) ? pid : null;
}

// The same check on a pid file, for code that cannot await. A process another user owns (EPERM) counts as live.
export function livePidSync(file) {
  let pid;
  try { pid = parseInt(readFileSync(file, "utf8"), 10); } catch { return null; }
  return Number.isFinite(pid) && pid !== process.pid && pidAlive(pid) ? pid : null;
}
