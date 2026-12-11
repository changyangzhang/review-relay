// Which Claude account a stage uses, worked out the way Claude Code does: settings env over the process env, else the
// claude.ai login. Never the key itself. Run with: npm test
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { claudeAccount } from "../src/account.mjs";

function home({ settings, login } = {}) {
  const h = mkdtempSync(join(tmpdir(), "acct-")), repo = join(h, "repo");
  mkdirSync(join(h, ".claude")); mkdirSync(join(repo, ".claude"), { recursive: true });
  if (settings) writeFileSync(join(h, ".claude", "settings.json"), JSON.stringify(settings));
  if (login) writeFileSync(join(h, ".claude.json"), JSON.stringify({ oauthAccount: login }));
  return { h, repo };
}

test("a gateway token in user settings wins over the login, and the key itself never shows", () => {
  const { h, repo } = home({ settings: { env: { ANTHROPIC_BASE_URL: "https://gw.example.net/anthropic", ANTHROPIC_AUTH_TOKEN: "secret-token-123" } },
    login: { organizationName: "Org A", emailAddress: "me@a.example" } });
  const a = claudeAccount({ home: h, cwd: repo, sources: ["user", "project", "local"], env: {} });
  assert.equal(a.kind, "gateway");
  assert.equal(a.host, "gw.example.net");
  assert.equal(a.via, "ANTHROPIC_AUTH_TOKEN");
  assert.match(a.from, /user settings/);
  assert.match(a.key, /^[0-9a-f]{8}$/);
  assert.doesNotMatch(JSON.stringify(a), /secret-token-123/);
});

test("project settings override user settings; the process env is the base", () => {
  const { h, repo } = home({ settings: { env: { ANTHROPIC_AUTH_TOKEN: "u" } } });
  writeFileSync(join(repo, ".claude", "settings.json"), JSON.stringify({ env: { ANTHROPIC_API_KEY: "p", ANTHROPIC_AUTH_TOKEN: "" } }));
  const a = claudeAccount({ home: h, cwd: repo, sources: ["user", "project"], env: { ANTHROPIC_BASE_URL: "https://x.example" } });
  assert.equal(a.via, "ANTHROPIC_API_KEY"); assert.match(a.from, /project settings/); assert.equal(a.host, "x.example");
  const e = claudeAccount({ home: h, cwd: repo, sources: [], env: { ANTHROPIC_API_KEY: "k" } });
  assert.equal(e.kind, "api key"); assert.equal(e.host, "api.anthropic.com"); assert.match(e.from, /environment/);
});

test("without a key it is the claude.ai login; settings a stage skips do not count", () => {
  const { h, repo } = home({ settings: { env: { ANTHROPIC_AUTH_TOKEN: "t" } }, login: { organizationName: "Org A", emailAddress: "me@a.example", billingType: "team" } });
  const a = claudeAccount({ home: h, cwd: repo, sources: [], env: {} });
  assert.equal(a.kind, "login"); assert.equal(a.org, "Org A"); assert.equal(a.email, "me@a.example");
  const none = claudeAccount({ home: home().h, cwd: repo, sources: [], env: {} });
  assert.equal(none.kind, "none");
});

test("Bedrock or Vertex in the env is a cloud account", () => {
  const { h, repo } = home();
  assert.equal(claudeAccount({ home: h, cwd: repo, sources: [], env: { CLAUDE_CODE_USE_BEDROCK: "1", AWS_REGION: "eu-north-1" } }).kind, "cloud");
});
