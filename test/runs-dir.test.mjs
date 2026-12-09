import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runsFor, repoContext, slug, runsDir, repoDir } from "../src/config.mjs";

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

test("the viewer's repositories: runs/ and each repos/<owner>/<name>/runs, with the checkout their runs recorded", async () => {
  const { knownRepos } = await import("../src/config.mjs");
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const home = mkdtempSync(join(tmpdir(), "rr-"));
  mkdirSync(join(home, "runs"), { recursive: true }); writeFileSync(join(home, "runs", ".repo"), "acme/app\n");
  mkdirSync(join(home, "repos", "me", "side", "runs"), { recursive: true });
  writeFileSync(join(home, "repos", "me", "side", "runs", ".checkout"), "/src/side\n");
  mkdirSync(join(home, "repos", "me", "old", "runs"), { recursive: true });
  const repos = knownRepos({ home, current: { slug: "acme/app", path: "/src/app", runs: join(home, "runs") } });
  assert.deepEqual(repos.map((r) => [r.slug, r.path]), [["acme/app", "/src/app"], ["me/old", null], ["me/side", "/src/side"]]);
});

test("inside a repository's context, slug, run folder and checkout are that repository's", () => {
  repoContext.run({ slug: "me/side", path: "/src/side", runs: "/h/repos/me/side/runs", env: {} }, () => {
    assert.deepEqual([slug(), runsDir(), repoDir()], ["me/side", "/h/repos/me/side/runs", "/src/side"]);
  });
});
