// Resuming a run that stopped after verify. A run can be cut off at any stage (stopped, killed with its session,
// failed); everything up to the last finished stage is in its folder, so only what is missing runs again. When a
// newer run of the PR has archived it, it is brought back as the current run first.
import { readdir, readFile, rename, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";

// What a resume verifies again. prior is verified.json; without it, findings.json's findings and their saved
// verify-N.json files. judged: the run has a judge.json. failed(v): the verdict needs a verifier again.
export function resumePlan({ prior, findings = null, saved = [], judged, failed }) {
  let list, reuse;
  if (Array.isArray(prior) && prior.length) {
    list = prior.map((v) => failed(v) ? (({ verdict, reasoning, ...rest }) => rest)(v) : v);
    reuse = (i) => failed(prior[i]) ? null : prior[i];
  } else if (Array.isArray(findings)) {
    list = findings;
    reuse = (i) => failed(saved[i]) ? null : { ...findings[i], ...saved[i] };
  } else throw new Error("the review stage never finished, so there is nothing to resume from; start a new review");
  const again = list.filter((_, i) => !reuse(i)).length;
  if (!again && judged) throw new Error("nothing to resume: every verdict held and the judge has spoken");
  const note = again
    ? `${again} of ${list.length} finding(s) to verify again, keeping ${list.length - again} verdict(s)`
    : `all ${list.length} verdict(s) kept; only draft and judge run`;
  return { findings: list, reuse, again, note };
}

// resumePlan for a run folder, read from its files. It moves nothing, so a run can be checked before it is brought back.
export async function planIn(dir, failed) {
  const json = async (n) => { try { return JSON.parse(await readFile(join(dir, n), "utf8")); } catch { return null; } };
  if (existsSync(join(dir, "posted.json"))) throw new Error("that run's draft was already posted; start a new review instead");
  const findings = (await json("findings.json"))?.findings ?? null;
  return resumePlan({ prior: await json("verified.json"), findings,
    saved: await Promise.all((findings ?? []).map((_, i) => json(`verify-${i}.json`))),
    judged: existsSync(join(dir, "judge.json")), failed });
}

// Brings archive/<stamp> back as the PR's current run. The current run is archived first (archive(work)), and its
// own files are removed so nothing of it is mistaken for the restored run's.
export async function restoreRun(work, stamp, { archived, archive }) {
  const from = join(work, "archive", String(stamp));
  if (!/^\d{8}-\d{6}$/.test(String(stamp)) || !existsSync(from)) throw new Error(`no archived run ${stamp}`);
  await archive(work);
  for (const name of await readdir(work)) {
    if (archived.test(name)) await rm(join(work, name), { force: true });
  }
  for (const name of await readdir(from)) await rename(join(from, name), join(work, name));
  await rm(from, { recursive: true, force: true });
}
