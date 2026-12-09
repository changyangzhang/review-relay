import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runsFor } from "../src/config.mjs";

test("runs/ belongs to the first repository reviewed; another repository's PR numbers get their own folder", () => {
  const home = mkdtempSync(join(tmpdir(), "rr-")), env = {};
  assert.equal(runsFor("acme/app", { home, env }), join(home, "runs"));
  assert.equal(readFileSync(join(home, "runs", ".repo"), "utf8").trim(), "acme/app");
  assert.equal(runsFor("Acme/App", { home, env }), join(home, "runs"));
  assert.equal(runsFor("me/side-project", { home, env }), join(home, "repos", "me", "side-project", "runs"));
});

test("REVIEW_RELAY_RUNS is one folder for every repository", () => {
  assert.equal(runsFor("me/side-project", { home: "/h", env: { REVIEW_RELAY_RUNS: "/r" } }), "/r");
});
