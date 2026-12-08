import test from "node:test";
import assert from "node:assert/strict";
import { answeredByTeam, readSplitting, spans, tooLong, windowStart } from "../src/inbox.mjs";
import { mcpDeny } from "../src/mcp.mjs";

const cfg = { pollHours: 12, maxPollHours: 48, retainDays: 14 };
const now = Date.UTC(2026, 10, 10, 9, 0);
const h = (n) => n * 3600;

test("windowStart: the last pollHours, or back to the previous poll so nothing in between is skipped", () => {
  assert.equal(windowStart(cfg, null, now), now / 1000 - h(12));
  assert.equal(windowStart(cfg, now - 2 * 3.6e6, now), now / 1000 - h(12));
  assert.equal(windowStart(cfg, now - 21 * 3.6e6, now), now / 1000 - h(21) - 15 * 60);
  assert.equal(windowStart(cfg, now - 40 * 3.6e6, now), now / 1000 - h(40) - 15 * 60);
  assert.equal(windowStart(cfg, now - 30 * 86400e3, now), now / 1000 - h(48));
  assert.equal(windowStart(cfg, now - 3 * 86400e3, now), now / 1000 - h(48));
});

test("spans: a long window is read in pieces of at most spanHours, oldest first", () => {
  const a = now / 1000 - h(60), b = now / 1000;
  assert.deepEqual(spans(a, b, 24), [[a, a + h(24)], [a + h(24), a + h(48)], [a + h(48), b]]);
  assert.deepEqual(spans(b - h(5), b, 24), [[b - h(5), b]]);
});

test("readSplitting: a window the model cannot fit is halved until it fits", async () => {
  const calls = [];
  const read = async (a, b) => {
    calls.push([a, b]);
    if (b - a > h(6)) throw Object.assign(new Error("Prompt is too long"), { tooLong: true });
    return { items: [a], cost: 1 };
  };
  const got = await readSplitting(read, 0, h(24));
  assert.deepEqual(got.map((p) => p.items[0]), [0, h(6), h(12), h(18)]);
  assert.equal(calls.length, 7);
});

test("readSplitting: other errors, and a window already at the minimum, are passed on", async () => {
  await assert.rejects(readSplitting(async () => { throw new Error("boom"); }, 0, h(24)), /boom/);
  const tooLong = async () => { throw Object.assign(new Error("Prompt is too long"), { tooLong: true }); };
  await assert.rejects(readSplitting(tooLong, 0, h(4)), /too long/);
});

test("tooLong: spots the context-overflow result", () => {
  assert.equal(tooLong("Prompt is too long"), true);
  assert.equal(tooLong("error_max_turns"), false);
});

test("mcpDeny: every MCP server but the one the Slack tools come from is denied, by its tool-name form", () => {
  const names = ["claude.ai Slack", "claude.ai Figma", "claude.ai Team P&P Tracing", "plugin:slack:slack"];
  assert.deepEqual(mcpDeny(names, "mcp__claude_ai_Slack__slack_"),
    ["mcp__claude_ai_Figma", "mcp__claude_ai_Team_P_P_Tracing", "mcp__plugin_slack_slack"]);
  assert.deepEqual(mcpDeny(names, "mcp__plugin_slack_slack__slack_"),
    ["mcp__claude_ai_Slack", "mcp__claude_ai_Figma", "mcp__claude_ai_Team_P_P_Tracing"]);
});

test("mcpDeny: several tool prefixes keep each of their servers", () => {
  const names = ["claude.ai Atlassian MCP", "atlassian", "claude.ai Figma"];
  assert.deepEqual(mcpDeny(names, ["mcp__atlassian__", "mcp__claude_ai_Atlassian_MCP__"]), ["mcp__claude_ai_Figma"]);
});

test("answeredByTeam: a group ask is done once a colleague approved and no team request is left; a personal ask is not", () => {
  const group = { pinged: "user_group" }, you = { pinged: "you" }, dm = { pinged: "dm" };
  const pr = { reviewDecision: "APPROVED", author: { login: "alice" }, reviewRequests: [] };
  const colleague = [{ state: "APPROVED", user: { login: "bob", type: "User" } }];
  assert.equal(answeredByTeam(pr, [group, group], colleague), true);
  assert.equal(answeredByTeam(pr, [group, you], colleague), false);
  assert.equal(answeredByTeam(pr, [dm], colleague), false);
  assert.equal(answeredByTeam({ ...pr, reviewDecision: "REVIEW_REQUIRED" }, [group], colleague), false);
  assert.equal(answeredByTeam({ ...pr, reviewDecision: "" }, [group], colleague), false);
});

test("answeredByTeam: a bot's approval is not the team's answer", () => {
  const pr = { reviewDecision: "APPROVED", author: { login: "alice" }, reviewRequests: [] };
  const group = [{ pinged: "user_group" }];
  assert.equal(answeredByTeam(pr, group, [{ state: "APPROVED", user: { login: "review-bot[bot]", type: "Bot" } }]), false);
  assert.equal(answeredByTeam(pr, group, [{ state: "APPROVED", user: { login: "some-app[bot]" } }]), false);
  assert.equal(answeredByTeam(pr, group, [{ state: "APPROVED", user: { login: "alice", type: "User" } }]), false, "the author's own");
  assert.equal(answeredByTeam(pr, group, [{ state: "COMMENTED", user: { login: "bob", type: "User" } }]), false);
  assert.equal(answeredByTeam(pr, group, []), false);
});

test("answeredByTeam: a team review request still open means another group has not reviewed yet", () => {
  const colleague = [{ state: "APPROVED", user: { login: "bob", type: "User" } }];
  const pr = { reviewDecision: "APPROVED", author: { login: "alice" },
    reviewRequests: [{ __typename: "Team", name: "backend", slug: "org/backend" }] };
  assert.equal(answeredByTeam(pr, [{ pinged: "user_group" }], colleague), false);
  // A pending request for one person is not a group's.
  assert.equal(answeredByTeam({ ...pr, reviewRequests: [{ __typename: "User", login: "carol" }] }, [{ pinged: "user_group" }], colleague), true);
});

test("answeredByTeam: only a pending request for one of your own teams keeps the ask open", () => {
  const colleague = [{ state: "APPROVED", user: { login: "bob", type: "User" } }];
  const group = [{ pinged: "user_group" }];
  const pr = (slug) => ({ reviewDecision: "APPROVED", author: { login: "alice" }, reviewRequests: [{ __typename: "Team", slug }] });
  const mine = new Set(["org/backend"]);
  assert.equal(answeredByTeam(pr("org/backend"), group, colleague, mine), false, "your team has not reviewed yet");
  assert.equal(answeredByTeam(pr("org/review-bots"), group, colleague, mine), true, "another team's request, e.g. a bot's");
  assert.equal(answeredByTeam(pr("Org/Backend"), group, colleague, mine), false, "slugs compare without case");
  assert.equal(answeredByTeam(pr("org/review-bots"), group, colleague, null), false, "teams unknown: any team request counts");
});

test("ignoreSenders drops a sender's messages, by name and case-insensitively, in DMs and channels", async () => {
  const { ignoredSender } = await import("../src/inbox.mjs");
  const cfg = { ignoreSenders: ["Review Bot"] };
  assert.equal(ignoredSender(cfg, { kind: "dm", conversation: "review bot", from: "review bot" }), true);
  assert.equal(ignoredSender(cfg, { kind: "channel", conversation: "team-prs", from: "Review Bot" }), true);
  assert.equal(ignoredSender(cfg, { kind: "dm", conversation: "Alex Smith", from: "Alex Smith" }), false);
  assert.equal(ignoredSender({}, { kind: "dm", conversation: "review bot", from: "review bot" }), false);
});
