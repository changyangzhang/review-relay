// Tests for scripts/setup.sh, the setup interview: run it in a throwaway HOME with stub gh, claude and npm,
// answer its questions on stdin, and check what it wrote. Run with: npm test
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, statSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname;

function sandbox() {
  const home = mkdtempSync(join(tmpdir(), "rr-setup-"));
  const bin = join(home, "stub-bin");
  mkdirSync(bin);
  const stub = (name, body) => { writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`); chmodSync(join(bin, name), 0o755); };
  stub("gh", `case "$*" in
  "auth status"*) exit 0;;
  "api user"*) echo tester;;
  "repo view"*) echo acme/app;;
  "api repos/acme/app"*) echo true;;
  *) exit 0;;
esac`);
  stub("claude", `case "$*" in "--version") echo "2.1.400 (Claude Code)";; "auth status"*) echo '{"loggedIn": true}';; esac`);
  stub("npm", "exit 0");
  const extras = join(home, "setup.d");
  mkdirSync(extras);
  const repo = join(home, "app");
  mkdirSync(repo);
  execFileSync("git", ["init", "-q", repo]);
  return { home, bin, repo, extras, defaults: join(home, "no-defaults.sh") };
}

function run(box, answers) {
  const r = spawnSync("bash", [join(ROOT, "scripts/setup.sh")], {
    input: answers.join("\n") + "\n",
    encoding: "utf8",
    env: { HOME: box.home, PATH: `${box.bin}:${process.env.PATH}`, SHELL: "/bin/bash", TERM: "dumb", REVIEW_RELAY_SETUP_D: box.extras, REVIEW_RELAY_SETUP_DEFAULTS: box.defaults },
  });
  return r.stdout + r.stderr;
}

// Answers in the order the interview asks them, for a fresh HOME.
const full = (box) => [
  "y",                                  // run install.sh
  "y",                                  // add ~/.local/bin to PATH in the profile
  box.repo,                             // the clone you review
  "y",                                  // REVIEW_RELAY_REPO in the profile
  "y",                                  // Jira
  "https://acme.atlassian.net",
  "1",                                  // an API token
  "me@acme.test",
  "secret-token",
  "ABC, DEF",
  "n",                                  // test the connection
  "n",                                  // database pass
  "y",                                  // Slack inbox
  "U0123",
  "C1,C2",
  "2",                                  // the Claude Code Slack plugin
  "y",                                  // hooks
  "y",                                  // load the env file from the profile
];

test("setup: a full interview writes the configs, keeps the token out of them and installs the hooks", () => {
  const box = sandbox();
  const out = run(box, full(box));
  const rr = join(box.home, ".review-relay");

  const jira = JSON.parse(readFileSync(join(rr, "jira-config.json"), "utf8"));
  assert.equal(jira.baseUrl, "https://acme.atlassian.net");
  assert.equal(jira.email, "me@acme.test");
  assert.deepEqual(jira.projectKeys, ["ABC", "DEF"]);
  assert.doesNotMatch(JSON.stringify(jira), /secret-token/);

  const env = join(rr, "env");
  assert.match(readFileSync(env, "utf8"), /^export JIRA_API_TOKEN='secret-token'$/m);
  assert.equal(statSync(env).mode & 0o777, 0o600);
  assert.doesNotMatch(out, /secret-token/);

  const inbox = JSON.parse(readFileSync(join(rr, "inbox-config.json"), "utf8"));
  assert.equal(inbox.slackUserId, "U0123");
  assert.deepEqual(inbox.channels.map((c) => c.id), ["C1", "C2"]);
  assert.equal(inbox.slackToolPrefix, "mcp__plugin_slack_slack__slack_");
  assert.equal(existsSync(join(rr, "db-config.json")), false);

  const settings = readFileSync(join(box.home, ".claude/settings.json"), "utf8");
  for (const h of ["pr-loop-arm.sh", "pr-loop-stop.sh", "pr-loop-guard.sh"]) assert.match(settings, new RegExp(h));

  const profile = readFileSync(join(box.home, ".bashrc"), "utf8");
  assert.match(profile, /\.review-relay\/env/);
  assert.match(profile, /\.local\/bin/);
  assert.match(profile, new RegExp(`^export REVIEW_RELAY_REPO="${box.repo}"$`, "m"));
  assert.match(out, /hooks: all three are in/);
  assert.doesNotMatch(out, /REST is off/, "the final check loads the saved token");
  assert.equal(out.match(/Done\. Next:/g), null, "install.sh's own footer is left out");
});

test("setup: a second run changes nothing it already did", () => {
  const box = sandbox();
  run(box, full(box));
  const before = readFileSync(join(box.home, ".bashrc"), "utf8");
  // Second run: PATH, the env line and the hooks are already in, so those are not asked again;
  // keep the Jira and Slack configs and skip the database pass.
  const out = run(box, ["y", box.repo, "n", "n", "n"]);
  assert.equal(readFileSync(join(box.home, ".bashrc"), "utf8"), before);
  const settings = JSON.parse(readFileSync(join(box.home, ".claude/settings.json"), "utf8"));
  assert.equal(settings.hooks.Stop.length, 1);
  assert.match(out, /already configured/);
});

test("setup: answering no everywhere writes no config", () => {
  const box = sandbox();
  run(box, ["n", box.repo, "n", "n", "n", "n", "n"]);
  for (const f of ["jira-config.json", "inbox-config.json", "db-config.json", "env"]) assert.equal(existsSync(join(box.home, ".review-relay", f)), false, f);
  assert.equal(existsSync(join(box.home, ".claude/settings.json")), false);
  assert.equal(existsSync(join(box.home, ".bashrc")), false);
});

test("setup: a team step in setup.d runs before the hooks, with the interview's helpers", () => {
  const box = sandbox();
  writeFileSync(join(box.extras, "team.sh"), 'step "Team"\nif yes "Team thing?" N; then write_json "$RR_HOME/team.json" \'{on: true}\'; fi\n');
  const out = run(box, ["n", box.repo, "n", "n", "n", "n", "y", "n"]);
  assert.deepEqual(JSON.parse(readFileSync(join(box.home, ".review-relay/team.json"), "utf8")), { on: true });
  assert.ok(out.indexOf("Team thing?") < out.indexOf("Hooks: the review loop"));
});

test("setup: a team's defaults file fills the answers in brackets", () => {
  const box = sandbox();
  const preset = join(box.home, "team-db.json");
  writeFileSync(preset, JSON.stringify({ engines: [{ name: "postgres", paths: ["db/**"] }] }));
  writeFileSync(box.defaults, [
    'SETUP_NAME="Acme"', `DEF_REPO="${box.repo}"`, "DEF_JIRA=Y", "DEF_JIRA_URL=https://acme.atlassian.net",
    "DEF_JIRA_HOW=2", "DEF_JIRA_KEYS=ACME", `DEF_DB_PRESET="${preset}"`, 'DEF_DB_NAME="acme"'].join("\n") + "\n");
  // Enter on every question: install, REVIEW_RELAY_REPO and the hooks default to yes, so answer those no.
  const out = run(box, ["n", "", "n", "", "", "", "", "", "n", "n"]);
  assert.match(out, /defaults for Acme/);
  const jira = JSON.parse(readFileSync(join(box.home, ".review-relay/jira-config.json"), "utf8"));
  assert.equal(jira.baseUrl, "https://acme.atlassian.net");
  assert.equal(jira.mode, "connector");
  assert.deepEqual(jira.projectKeys, ["ACME"]);
  assert.deepEqual(JSON.parse(readFileSync(join(box.home, ".review-relay/db-config.json"), "utf8")).engines[0].paths, ["db/**"]);
  assert.match(out, /repository acme\/app/);
});
