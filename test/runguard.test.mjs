// Tests for the run guards: one live review per PR, and what the viewer calls a run that has no DONE line.
// Run with: npm test
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { liveRun } from "../src/runpid.mjs";
import { runStatus } from "../src/trace-ui.mjs";

test("liveRun: the pid of another live review of this PR, else null", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rr-pid-"));
  assert.equal(await liveRun(dir), null);
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"]);
  try {
    await writeFile(join(dir, "run.pid"), String(child.pid));
    assert.equal(await liveRun(dir), child.pid);
  } finally { child.kill(); }
  await new Promise((r) => child.on("exit", r));
  assert.equal(await liveRun(dir), null);
  await writeFile(join(dir, "run.pid"), String(process.pid));
  assert.equal(await liveRun(dir), null, "its own pid is not another run");
  await writeFile(join(dir, "run.pid"), "junk");
  assert.equal(await liveRun(dir), null);
});

test("runStatus: a live process is running, whatever the log says", () => {
  assert.equal(runStatus({ alive: true, done: "DONE ok", pid: 1, fresh: false, archived: false }), "running");
});

test("runStatus: DONE decides done, stopped or failed", () => {
  assert.equal(runStatus({ done: "DONE ok" }), "done");
  assert.equal(runStatus({ done: "DONE stopped: x" }), "stopped");
  assert.equal(runStatus({ done: "DONE failed: x" }), "failed");
});

test("runStatus: an archived run without DONE was interrupted, even with a fresh log", () => {
  assert.equal(runStatus({ done: null, pid: null, fresh: true, archived: true }), "interrupted");
});

test("runStatus: a current run without DONE is incomplete once its process is gone; an old run without a pid file falls back to the log's age", () => {
  assert.equal(runStatus({ done: null, pid: 123, alive: false, fresh: true, archived: false }), "incomplete");
  assert.equal(runStatus({ done: null, pid: null, fresh: true, archived: false }), "running");
  assert.equal(runStatus({ done: null, pid: null, fresh: false, archived: false }), "incomplete");
});
