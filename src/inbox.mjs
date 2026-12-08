// Review inbox: the PRs people have asked you to review on Slack, checked against GitHub.
//
//   poll()  asks Claude (through your own Slack connection) to read your DMs and the configured
//           channels for PR links, and saves what it found to runs/_inbox/slack.json.
//   rows()  joins that list with GitHub right now: open PRs not by you that you have not
//           approved at their current head, and whether the review pipeline has seen them.
//
// Polling is a button, not a timer: each poll is a model call, so it costs about as much as one
// small review stage. Nothing here sends, reacts to or changes anything on Slack or GitHub; the
// Slack tools the poll may use are read-only and the others are denied.

import { query } from "@anthropic-ai/claude-agent-sdk";
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { HOME_DIR, REPO, slug } from "./config.mjs";
import { sessionSettings } from "./session-settings.mjs";
import { mcpDeny, remember, seenServers } from "./mcp.mjs";

const sh = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));

// Personal settings live in ~/.review-relay/inbox-config.json (see config/inbox-config.example.json).
// Without a slackUserId the inbox is simply switched off.
const DEFAULTS = {
  slackUserId: "",
  mentionGroups: [],      // Slack user groups that mean "you": [{ "id": "S0123", "name": "my-team" }]
  channels: [],           // channels where review requests are posted: [{ "id": "C0123", "name": "team-prs" }]
  ignoreSenders: [],      // senders whose messages are never an ask, such as a bot that DMs every review request: ["Some Bot"]
  pollHours: 12,          // how far back one poll reads at least; it reaches back to the previous poll when that was longer ago
  maxPollHours: 48,       // but never further than this: after a longer break the hours before it are not read
  retainDays: 14,         // how long a found ask stays in the inbox
  pollModel: "claude-haiku-4-5-20251001",
  spanHours: 24,          // a longer window is read in pieces of at most this many hours, so one call stays within the model's context
  // Prefix of the Slack tools your Claude Code exposes. claude.ai's connector is the default;
  // the Slack plugin uses "mcp__plugin_slack_slack__slack_".
  slackToolPrefix: "mcp__claude_ai_Slack__slack_",
  // Emoji put on the Slack message that asked for the review when you click Start review, Post
  // review and Approve in the viewer. `false` turns reactions off.
  reactions: { start: "eyes", approve: "white_check_mark", comment: "comment_add" },
};

// A message from a sender in ignoreSenders, matched by display name and ignoring case, is not an ask.
export function ignoredSender(cfg, item) {
  const names = new Set((cfg.ignoreSenders ?? []).map((n) => String(n).trim().toLowerCase()));
  return names.has(String(item.from ?? "").trim().toLowerCase());
}

export async function loadConfig() {
  const file = process.env.REVIEW_RELAY_INBOX_CONFIG ?? join(HOME_DIR, "inbox-config.json");
  const user = JSON.parse(await readFile(file, "utf8").catch(() => "{}"));
  return { ...DEFAULTS, ...user };
}

const slackRead = (cfg) => ["search_public_and_private", "read_channel"].map((t) => `${cfg.slackToolPrefix}${t}`);
const slackDeny = (cfg) => ["send_message", "send_message_draft", "schedule_message", "create_canvas", "add_reaction"]
  .map((t) => `${cfg.slackToolPrefix}${t}`);

const SCHEMA = {
  type: "object",
  required: ["items"],
  properties: {
    items: {
      type: "array",
      items: {
        type: "object",
        required: ["kind", "conversation", "channel_id", "from", "ts", "text", "prs"],
        properties: {
          kind: { type: "string", enum: ["dm", "group_dm", "channel"] },
          conversation: { type: "string", description: "the other person, the group of people, or the channel name" },
          channel_id: { type: "string" },
          from: { type: "string", description: "the sender's display name as the Slack tool shows it, never a user ID" },
          ts: { type: "string", description: "Slack Message_ts, e.g. 1792662088.105969" },
          permalink: { type: "string" },
          text: { type: "string", description: "the message, shortened to at most 240 characters" },
          prs: { type: "array", items: { type: "integer" }, description: "PR numbers linked in the message" },
          pinged: { type: "string", enum: ["dm", "group", "you", "user_group"], description: "how it reached you" },
        },
      },
    },
  },
};

const COMMON = (cfg, after, until) => `You may only read Slack: never send, react or draft anything. I am Slack user ${cfg.slackUserId}. Only PR links of the form https://github.com/${slug()}/pull/<number> count; ignore other repositories and other links. The window is Unix time ${after} to ${until} (about ${Math.max(1, Math.round((until - after) / 3600))} hours). Ignore anything outside it.

For every kept message that links at least one PR, return one item. Use the Message_ts, the Channel ID and the Permalink exactly as the Slack tool shows them, and write sender names as display names (for example "Alex Smith"), never as user IDs. Put the PR numbers from the links in prs. Shorten text to at most 240 characters. Skip messages without a PR link and any message written by me (${cfg.slackUserId})${cfg.ignoreSenders?.length ? `, and any message from ${cfg.ignoreSenders.map((n) => `"${n}"`).join(", ")}` : ""}. Never answer from memory: you must call the Slack tool first, and an empty list is only correct if the tool really returned nothing.`;

const dmPrompt = (cfg, after, until) => `${COMMON(cfg, after, until)}

Task: direct messages and group DMs. Call slack_search_public_and_private with keywords ["github.com/${slug()}/pull"], channel_types "im,mpim", after "${after}", before "${until}", sort "timestamp", response_format "detailed", include_context false, limit 20. Follow the cursor for up to 5 pages, stopping once results are older than the window. kind is "dm" for a one-to-one chat and "group_dm" for a group (conversation = the other people's names); pinged is "dm" or "group".`;

const channelPrompt = (cfg, after, until, ch) => `${COMMON(cfg, after, until)}

Task: the channel ${ch.name} (${ch.id}). Call slack_read_channel with channel_id "${ch.id}", oldest "${after}", latest "${until}", limit 30, response_format "detailed"; follow the cursor while there are older messages inside the window. Keep a message only if it was written by someone else AND it mentions one of these user groups: ${cfg.mentionGroups.map((g) => `<!subteam^${g.id}> (${g.name})`).join(", ")}, or mentions me directly as <@${cfg.slackUserId}>. kind is "channel", conversation is "${ch.name}", pinged is "user_group" or "you".`;

// The model tends to skip parts of a long multi-part job and still answer "nothing found", which
// looks exactly like an empty inbox. So each source is its own small query, and one only counts
// if the Slack tool it was meant to use was really called; otherwise it is retried once.
async function part(cfg, prompt, needTool) {
  let last = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try { last = await collectOnce(cfg, prompt, needTool); } catch (e) {
      if (attempt === 1 && e.tooLong && e.learned) continue;   // it met servers it did not deny yet
      throw e;
    }
    if (last.calls > 0) return last;
  }
  throw new Error(`the model never called ${needTool} (${last.text.slice(0, 160) || "no explanation"})`);
}

// Where a poll starts reading, in Unix seconds: the last pollHours, or back to a few minutes before the
// previous poll if that was longer ago, so no hours are skipped between polls. Never past maxPollHours.
export function windowStart(cfg, lastFetchedAt, now = Date.now()) {
  const nowS = now / 1000;
  const base = nowS - cfg.pollHours * 3600;
  const fromLast = lastFetchedAt ? lastFetchedAt / 1000 - 15 * 60 : base;
  const cap = Math.min(cfg.maxPollHours * 3600, cfg.retainDays * 86400);
  return Math.floor(Math.max(nowS - cap, Math.min(base, fromLast)));
}

// [after, until] in pieces of at most `hours`, oldest first.
export function spans(after, until, hours) {
  const out = [];
  for (let a = after; a < until; a += hours * 3600) out.push([a, Math.min(until, a + hours * 3600)]);
  return out;
}

export const tooLong = (text) => /prompt is too long/i.test(String(text));

// Reads [after, until] with read(); when a busy stretch still does not fit in the model's
// context, it is halved and each half read on its own, down to minSpan seconds.
export async function readSplitting(read, after, until, minSpan = 3600) {
  try { return [await read(after, until)]; } catch (e) {
    if (!e.tooLong || until - after <= minSpan) throw e;
    const mid = Math.floor((after + until) / 2);
    return [...await readSplitting(read, after, mid, minSpan), ...await readSplitting(read, mid, until, minSpan)];
  }
}

async function collect(cfg, after) {
  const until = Math.floor(Date.now() / 1000);
  const sources = [{ label: "direct messages", tool: "slack_search_public_and_private", prompt: (a, b) => dmPrompt(cfg, a, b) },
    ...cfg.channels.map((ch) => ({ label: `channel ${ch.name}`, tool: "slack_read_channel", prompt: (a, b) => channelPrompt(cfg, a, b, ch) }))];
  const parts = (await Promise.all(sources.map(async (s) => {
    const got = [];
    try {
      for (const [a, b] of spans(after, until, cfg.spanHours)) got.push(...await readSplitting((x, y) => part(cfg, s.prompt(x, y), s.tool), a, b));
    } catch (e) { throw new Error(`${s.label}: ${e.message}`); }
    return got;
  }))).flat();
  return { items: parts.flatMap((p) => p.items), cost: parts.reduce((a, p) => a + p.cost, 0) };
}

async function collectOnce(cfg, prompt, needTool) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 5 * 60_000);
  let out = null, cost = 0, failure = null, calls = 0, text = "", learned = false;
  const deny = mcpDeny([...await seenServers()], cfg.slackToolPrefix);
  try {
    for await (const msg of query({
      prompt,
      options: {
        cwd: REPO,
        model: cfg.pollModel,
        maxTurns: 30,
        maxBudgetUsd: 1,
        settingSources: ["user"], settings: sessionSettings(),
        tools: [],                          // no Bash, no file access
        allowedTools: slackRead(cfg),
        disallowedTools: [...slackDeny(cfg), ...deny],
        persistSession: false,              // a poll is not a conversation worth resuming
        permissionMode: "dontAsk",          // anything not allowed above is refused, not asked
        outputFormat: { type: "json_schema", schema: SCHEMA },
        abortController: ac,
      },
    })) {
      if (msg.type === "system" && msg.subtype === "init") learned = await remember((msg.mcp_servers ?? []).map((s) => s.name));
      if (msg.type === "assistant") {
        for (const b of Array.isArray(msg.message?.content) ? msg.message.content : []) {
          if (b.type === "tool_use" && b.name.endsWith(needTool)) calls++;
          if (b.type === "text") text += b.text + " ";
        }
      }
      if (msg.type !== "result") continue;
      cost = msg.total_cost_usd ?? 0;
      if (msg.subtype !== "success" || msg.is_error) {
        const why = String(msg.result ?? "").slice(0, 300);
        failure = msg.subtype === "success" ? why || "the poll failed" : `${msg.subtype}: ${why}`;
        break;
      }
      out = msg.structured_output ?? tryJSON(msg.result);
    }
  } finally { clearTimeout(timer); }
  if (failure) throw Object.assign(new Error(failure), { tooLong: tooLong(failure), learned });
  if (!out || !Array.isArray(out.items)) throw new Error("the poll returned no usable list");
  return { items: out.items, cost, calls, text };
}
function tryJSON(t) {
  try { return JSON.parse(String(t).replace(/^```(?:json)?\s*|\s*```$/g, "")); } catch { return null; }
}

// An ask sent to a whole user group is answered once a colleague has approved (GitHub's own review rules say
// APPROVED) and no request is left for one of your teams. A bot's approval, such as an AI approver's, is not an
// answer, and your team's request still open means your group has not reviewed yet; another team's request (a bot's
// team, say) does not keep it. `reviews` is the REST list, whose user.type tells a bot apart. `myTeams` is a set of
// lower-case "org/slug"; null when unknown, and then every team request counts. A DM, a group DM or a direct
// mention stays until you review it yourself.
const isBot = (u) => u?.type === "Bot" || /\[bot\]$/.test(u?.login ?? "");
export const answeredByTeam = (pr, sources, reviews = [], myTeams = null) =>
  pr.reviewDecision === "APPROVED" && sources.every((s) => s.pinged === "user_group") &&
  !(pr.reviewRequests ?? []).some((r) => (r.__typename === "Team" || r.slug) && (!myTeams || myTeams.has(String(r.slug).toLowerCase()))) &&
  reviews.some((r) => r.state === "APPROVED" && !isBot(r.user) && r.user?.login !== pr.author?.login);

export function createInbox(runs, runInfo) {
  const dir = join(runs, "_inbox");
  const f = (n) => join(dir, n);
  const readJ = async (p, d) => { try { return JSON.parse(await readFile(p, "utf8")); } catch { return d; } };
  const poller = { running: false, startedAt: null, error: null, lastCost: null };
  let me = null;
  const cache = new Map();   // pr -> { at, info }  (GitHub lookups, 60s)

  let teams;   // your GitHub teams as lower-case "org/slug", or null when gh cannot list them
  async function myTeams() {
    if (teams !== undefined) return teams;
    try {
      const { stdout } = await sh("gh", ["api", "user/teams", "--paginate", "--jq", ".[] | .organization.login + \"/\" + .slug"], { cwd: REPO });
      teams = new Set(stdout.split("\n").filter(Boolean).map((t) => t.toLowerCase()));
    } catch { teams = null; }
    return teams;
  }

  async function login() { return (me ??= (await sh("gh", ["api", "user", "--jq", ".login"], { cwd: REPO })).stdout.trim()); }

  async function ghPR(n) {
    const hit = cache.get(n);
    if (hit && Date.now() - hit.at < 60_000) return hit.info;
    let info = null;
    try {
      const { stdout } = await sh("gh", ["pr", "view", String(n), "--json",
        "number,title,author,state,isDraft,headRefOid,url,reviews,reviewDecision,reviewRequests,updatedAt"], { cwd: REPO, maxBuffer: 16 * 1024 * 1024 });
      info = JSON.parse(stdout);
    } catch { /* not in this repo, or gone */ }
    cache.set(n, { at: Date.now(), info });
    return info;
  }

  // The REST review list, only for a group ask GitHub counts as approved: it says which reviewer is a bot.
  async function restReviews(n) {
    try {
      const { stdout } = await sh("gh", ["api", `repos/{owner}/{repo}/pulls/${n}/reviews`, "--paginate"], { cwd: REPO, maxBuffer: 16 * 1024 * 1024 });
      return JSON.parse(stdout.replace(/\]\s*\[/g, ","));
    } catch { return []; }
  }

  async function poll() {
    if (poller.running) return;
    poller.running = true; poller.startedAt = Date.now(); poller.error = null;
    try {
      const cfg = await loadConfig();
      if (!cfg.slackUserId) throw new Error("the Slack inbox is not configured: copy config/inbox-config.example.json to ~/.review-relay/inbox-config.json and fill in your Slack user id");
      const prevText = await readFile(f("slack.json"), "utf8").catch(() => null);
      const prev = prevText ? JSON.parse(prevText) : null;
      const after = windowStart(cfg, prev?.fetchedAt);
      const { items: found, cost } = await collect(cfg, after);
      await mkdir(dir, { recursive: true });
      if (prevText) await writeFile(f("slack.prev.json"), prevText);
      // A poll reads only its window, so what it finds is merged into what is already
      // saved (newest copy of a message wins) and anything older than retainDays drops out.
      const key = (i) => `${i.channel_id}:${i.ts}`;
      const merged = new Map((prev?.items ?? []).map((i) => [key(i), i]));
      let added = 0;
      for (const i of found) { if (!merged.has(key(i))) added++; merged.set(key(i), i); }
      const cutoff = Date.now() / 1000 - cfg.retainDays * 86400;
      const items = [...merged.values()].filter((i) => parseFloat(i.ts) >= cutoff && !ignoredSender(cfg, i));
      // Only when the previous poll was longer ago than maxPollHours are some hours in between never read.
      const gapHours = prev?.fetchedAt ? Math.max(0, Math.round((after - prev.fetchedAt / 1000) / 3600)) : 0;
      const windowHours = Math.round((Date.now() / 1000 - after) / 3600);
      await writeFile(f("slack.json"), JSON.stringify({ fetchedAt: Date.now(), pollHours: cfg.pollHours, maxPollHours: cfg.maxPollHours, windowHours, retainDays: cfg.retainDays,
        items, cost, found: found.length, added, gapHours }, null, 2));
      poller.lastCost = cost;
    } catch (e) { poller.error = String(e.message ?? e).slice(0, 400); }
    finally { poller.running = false; }
  }

  async function rows() {
    const data = await readJ(f("slack.json"), null);
    const dismissed = await readJ(f("dismissed.json"), {});
    const status = { ...poller, fetchedAt: data?.fetchedAt ?? null, pollHours: data?.pollHours ?? null, retainDays: data?.retainDays ?? data?.lookbackDays ?? null,
      maxPollHours: data?.maxPollHours ?? null, found: data?.found ?? null, added: data?.added ?? null, gapHours: data?.gapHours ?? 0, windowHours: data?.windowHours ?? null };
    if (!data) return { status, rows: [] };
    const mine = await login();
    const byPR = new Map(), cfg = await loadConfig();
    for (const it of data.items.filter((i) => !ignoredSender(cfg, i))) {
      for (const n of it.prs ?? []) {
        if (!byPR.has(n)) byPR.set(n, []);
        byPR.get(n).push(it);
      }
    }
    const out = [];
    await Promise.all([...byPR.entries()].map(async ([n, src]) => {
      const pr = await ghPR(n);
      if (!pr || pr.state !== "OPEN" || pr.author?.login === mine) return;
      const sources = src.slice().sort((a, b) => parseFloat(b.ts) - parseFloat(a.ts));
      const latestTs = parseFloat(sources[0].ts);
      if (pr.reviewDecision === "APPROVED" && sources.every((s) => s.pinged === "user_group") &&
        answeredByTeam(pr, sources, await restReviews(n), await myTeams())) return;
      const myReviews = (pr.reviews ?? []).filter((r) => r.author?.login === mine && ["APPROVED", "CHANGES_REQUESTED", "COMMENTED"].includes(r.state))
        .sort((a, b) => new Date(a.submittedAt) - new Date(b.submittedAt));
      const last = myReviews.at(-1);
      const reasons = [];
      if (!last) reasons.push("you have not reviewed it");
      else {
        const lastAt = new Date(last.submittedAt).getTime() / 1000;
        const newCommits = last.commit?.oid && last.commit.oid !== pr.headRefOid;
        if (last.state === "APPROVED" && !newCommits) return;                      // done
        if (newCommits) reasons.push(last.state === "APPROVED" ? "your approval is out of date: new commits" : "new commits since your review");
        else if (latestTs > lastAt) reasons.push("asked again after your review");
        else return;                                                                  // reviewed, nothing new
      }
      if (dismissed[n] && dismissed[n] >= latestTs) return;
      out.push({ pr: n, title: pr.title, author: pr.author?.login, url: pr.url, draft: pr.isDraft, reasons, mine: last ? last.state : null,
        latestTs, sources: sources.slice(0, 4), run: await runInfo(String(n)) });
    }));
    out.sort((a, b) => b.latestTs - a.latestTs);
    return { status, rows: out };
  }

  async function dismiss(n) {
    const data = await readJ(f("slack.json"), null);
    const ts = Math.max(0, ...(data?.items ?? []).filter((i) => (i.prs ?? []).includes(n)).map((i) => parseFloat(i.ts)));
    const d = await readJ(f("dismissed.json"), {});
    d[n] = ts || Date.now() / 1000;
    await mkdir(dir, { recursive: true });
    await writeFile(f("dismissed.json"), JSON.stringify(d));
  }

  // ---- reacting on Slack -------------------------------------------------------------------
  // Only the three viewer buttons call this, one reaction each, on the newest Slack message that
  // asked you to review that PR. It is the one place the inbox writes to Slack: a separate small
  // query that may use add_reaction and nothing else. Adding a reaction twice is harmless, and each
  // (PR, action, message) is recorded in reactions.json so a repeat click does not call Slack again.
  const reacting = new Map();   // "pr:kind" -> status, for the page to poll
  async function react(pr, kind) {
    const key = `${pr}:${kind}`;
    const set = (v) => { reacting.set(key, { ...v, t: Date.now() }); return v; };
    try {
      const cfg = await loadConfig();
      if (cfg.reactions === false || !cfg.slackUserId) return set({ status: "skipped", why: "Slack reactions are off" });
      const emoji = { start: "eyes", approve: "white_check_mark", comment: "comment_add", ...(cfg.reactions || {}) }[kind];
      if (!emoji || !/^[\w+\-]{1,64}$/.test(emoji)) return set({ status: "skipped", why: "no emoji configured" });
      const data = await readJ(f("slack.json"), null);
      const item = (data?.items ?? []).filter((i) => (i.prs ?? []).includes(Number(pr)) && i.channel_id && i.ts)
        .sort((a, b) => parseFloat(b.ts) - parseFloat(a.ts))[0];
      if (!item) return set({ status: "skipped", why: "no Slack message asked for this PR" });
      const done = await readJ(f("reactions.json"), {});
      if (done[`${key}:${item.ts}`]) return set({ status: "ok", emoji, already: true, where: item.conversation });
      set({ status: "pending", emoji, where: item.conversation });
      if (process.env.REVIEW_RELAY_DRY_RUN === "1") return set({ status: "ok", emoji, dryRun: true, where: item.conversation });
      const tool = `${cfg.slackToolPrefix}add_reaction`;
      let called = 0, failed = null, said = "", tools = [];
      for (let attempt = 1; attempt <= 2 && !called; attempt++) {
      failed = null;
      for await (const msg of query({
        prompt: `Call ${tool} exactly once with channel_id "${item.channel_id}", message_ts "${item.ts}" and emoji "${emoji}". Do nothing else, and answer "done" afterwards.`,
        options: {
          cwd: REPO, model: cfg.pollModel, maxTurns: 4, maxBudgetUsd: 0.25,
          settingSources: ["user"], settings: sessionSettings(), tools: [], allowedTools: [tool],
          disallowedTools: slackDeny(cfg).filter((t) => t !== tool),
          permissionMode: "dontAsk", persistSession: false,
        },
      })) {
        if (msg.type === "assistant") for (const b of Array.isArray(msg.message?.content) ? msg.message.content : []) { if (b.type === "text") said += b.text + " "; if (b.type === "tool_use") { tools.push(b.name); if (b.name.endsWith("add_reaction")) called++; } }
        if (msg.type === "user") for (const b of Array.isArray(msg.message?.content) ? msg.message.content : []) if (b.type === "tool_result" && b.is_error) failed = String(Array.isArray(b.content) ? b.content.map((x) => x.text ?? "").join(" ") : b.content).slice(0, 200);
        if (msg.type === "result" && (msg.subtype !== "success" || msg.is_error)) failed = failed ?? `${msg.subtype}`;
      }
      }   // a small model sometimes answers without calling the tool; one retry, as the poll does
      if (!called) throw new Error(`the model never called add_reaction (${said.replace(/\s+/g, " ").slice(0, 160) || "no explanation"}; tools tried: ${tools.join(", ") || "none"})`);
      if (failed) throw new Error(failed);
      done[`${key}:${item.ts}`] = { emoji, at: Date.now(), channel_id: item.channel_id };
      await mkdir(dir, { recursive: true });
      await writeFile(f("reactions.json"), JSON.stringify(done, null, 1));
      return set({ status: "ok", emoji, where: item.conversation });
    } catch (e) { return set({ status: "failed", error: String(e.message ?? e).slice(0, 200) }); }
  }
  const reactionStatus = (pr) => Object.fromEntries([...reacting].filter(([k]) => k.startsWith(`${pr}:`)).map(([k, v]) => [k.split(":")[1], v]));

  // After you approve, post or start something, drop the cached GitHub state so the inbox is current.
  const invalidate = (n) => { cache.delete(Number(n)); cache.delete(String(n)); };

  return { poll, rows, dismiss, react, reactionStatus, invalidate, status: () => poller };
}
