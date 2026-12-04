// Tests for resuming a run that stopped after verify, including one a newer run has since archived.
// Run with: npm test
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resumePlan, restoreRun } from "../src/restore.mjs";

const failed = (v) => !v?.verdict || v.verdict === "ERROR" || v.verdict === "STOPPED";
const ok = (n) => ({ file: `${n}.go`, verdict: "REFUTED" });

test("resumePlan: failed or stopped verifiers run again, the rest are kept", () => {
  const p = resumePlan({ prior: [ok("a"), { file: "b.go", verdict: "ERROR", reasoning: "x" }], judged: true, failed });
  assert.equal(p.again, 1);
  assert.equal(p.reuse(0).verdict, "REFUTED");
  assert.equal(p.reuse(1), null);
  assert.equal(p.findings[1].verdict, undefined);
});

test("resumePlan: every verdict held but no judgement yet: draft and judge only", () => {
  const p = resumePlan({ prior: [ok("a"), ok("b")], judged: false, failed });
  assert.equal(p.again, 0);
  assert.match(p.note, /draft and judge/);
});

test("resumePlan: nothing to resume when every verdict held and the judge has spoken", () => {
  assert.throws(() => resumePlan({ prior: [ok("a")], judged: true, failed }), /nothing to resume/);
});

test("resumePlan: a run whose review never finished cannot be resumed", () => {
  assert.throws(() => resumePlan({ prior: null, findings: null, judged: false, failed }), /review stage never finished/);
});

test("resumePlan: without verified.json the per-finding verify files are used", () => {
  const p = resumePlan({ prior: null, findings: [{ file: "a.go" }, { file: "b.go" }], saved: [{ verdict: "CONFIRMED" }, null], judged: false, failed });
  assert.equal(p.again, 1);
  assert.equal(p.reuse(0).verdict, "CONFIRMED");
  assert.equal(p.reuse(0).file, "a.go");
});

const ARCHIVED = /^(verified|judge)\.json$|^(progress\.log)$/;

test("restoreRun: the archived run becomes the current one, and the current one is archived first", async () => {
  const work = await mkdtemp(join(tmpdir(), "rr-restore-"));
  await writeFile(join(work, "progress.log"), "current\n");
  await writeFile(join(work, "judge.json"), "{}");
  await mkdir(join(work, "archive", "20261127-161447"), { recursive: true });
  await writeFile(join(work, "archive", "20261127-161447", "progress.log"), "old\n");
  await writeFile(join(work, "archive", "20261127-161447", "verified.json"), "[]");
  const archived = [];
  await restoreRun(work, "20261127-161447", { archived: ARCHIVED, archive: async (w) => {
    archived.push(await readFile(join(w, "progress.log"), "utf8"));
    await mkdir(join(w, "archive", "20261127-161700"), { recursive: true });
  } });
  assert.deepEqual(archived, ["current\n"]);
  assert.equal(await readFile(join(work, "progress.log"), "utf8"), "old\n");
  assert.equal(existsSync(join(work, "verified.json")), true);
  assert.equal(existsSync(join(work, "judge.json")), false, "the current run's judgement is not left behind");
  assert.deepEqual((await readdir(join(work, "archive"))).sort(), ["20261127-161700"]);
});

test("restoreRun: an unknown or malformed stamp is refused", async () => {
  const work = await mkdtemp(join(tmpdir(), "rr-restore-"));
  await assert.rejects(restoreRun(work, "20261127-000000", { archived: ARCHIVED, archive: async () => {} }), /no archived run/);
  await assert.rejects(restoreRun(work, "../x", { archived: ARCHIVED, archive: async () => {} }), /no archived run/);
});

test("planIn: reads a run folder and says what a resume would do, or why it cannot, without moving anything", async () => {
  const { planIn } = await import("../src/restore.mjs");
  const failed = (v) => !v || v.verdict === "ERROR";
  const dir = await mkdtemp(join(tmpdir(), "plan-"));
  await writeFile(join(dir, "verified.json"), JSON.stringify([{ verdict: "CONFIRMED", summary: "a" }]));
  await writeFile(join(dir, "judge.json"), "{}");
  await assert.rejects(planIn(dir, failed), /nothing to resume/);
  await writeFile(join(dir, "posted.json"), "{}");
  await assert.rejects(planIn(dir, failed), /already posted/);
  const open = await mkdtemp(join(tmpdir(), "plan-"));
  await writeFile(join(open, "verified.json"), JSON.stringify([{ verdict: "ERROR", summary: "a" }, { verdict: "REFUTED", summary: "b" }]));
  assert.equal((await planIn(open, failed)).again, 1);
});
