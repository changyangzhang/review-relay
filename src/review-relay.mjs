#!/usr/bin/env node
// Single-PR review pipeline, orchestrated in code.
//
//   review-relay 1234 --effort high
//
//   review ─> verify (one query per finding) ─┬─> draft ─> confirm? ─> post
//                                             └─> judge ─> confirm? ─> approve
//
//   lesson ─> HTML page on disk        (runs alongside review; feeds nothing)
//   architecture ─> draft (lines under "Findings") + judge   (beside review; not verified)
//
// --effort <process> runs the same stages under a named process (src/process.mjs): its own light review and
// checklist instead of the code review, then judge (one of the process's outcomes) before draft.
//
// Nothing reaches GitHub without an explicit y at one of the two gates.

import { query } from "@anthropic-ai/claude-agent-sdk";
import { copyFile, mkdir, readdir, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { basename, dirname, join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import {
  reviewPrompt, learnPrompt, dbPrompt, lifecyclePrompt, requirementsPrompt, architecturePrompt, planArchitecturePrompt, verifyPrompt, groupVerifyPrompt, draftPrompt, judgePrompt, approvalPrompt, setStackScope, setReviewer, fixCheckPrompt,
  processReviewPrompt, processJudgePrompt, processDraftPrompt,
} from "./stages.mjs";
import { processFor, checkEffort, approveAllowed, requireOutcome, normalizeChecklist } from "./process.mjs";
import { emit, hooksFor, recordMessage, setTraceFile } from "./trace.mjs";
import { loadDbConfig, classify, fetchPrFiles } from "./db.mjs";
import { claudeAccount } from "./account.mjs";
import { lifecycleSignals } from "./lifecycle.mjs";
import { jiraForRun, flagQuotes } from "./jira.mjs";
import { requirementsFindings, coverageNotes } from "./requirements.mjs";
import { loadArchitectureConfig, architectureNeeded, keepGrounded, architectureNotes, planReview } from "./architecture.mjs";
import { loadEffortConfig, pickEffort } from "./effort.mjs";
import { withSource, tagDraftSources, postable } from "./sources.mjs";
import { REPO, runsDir, HOME_DIR, ARCHITECTURE_MODE, slug, prUrl, openPath } from "./config.mjs";
import { stageOptions } from "./sdk-options.mjs";
import { draftChecked, needsDraft, splitVerdicts, stillPresent, settleRecommendation } from "./verdicts.mjs";
import { carriedFindings, earlierConcerns, applyFixCheck, reusable } from "./carry.mjs";
import { splitForVerify, mergeGrouped, needsOwnCheck, deltaPlan, requirementsCarried } from "./scope.mjs";
import { liveRun, livePidSync } from "./runpid.mjs";
import { planIn, restoreRun } from "./restore.mjs";
import { blameAt, filesFromDiff, gatherRelated, introducedBy, stackBelow } from "./related.mjs";
import { gatherPrState, renderPrState } from "./prstate.mjs";
import { DEFAULT_MODEL, loadModelConfig, modelFor } from "./models.mjs";
import { englishPage } from "./lesson-lang.mjs";
import { headerLines } from "./progress-header.mjs";

const sh = promisify(execFile);
let MODEL = DEFAULT_MODEL;
// Per-stage overrides of MODEL (model-config.json), read at the first stage so a warning lands in progress.log.
let MODEL_CONFIG = null;
function stageModel(name) {
  if (!MODEL_CONFIG) {
    MODEL_CONFIG = loadModelConfig();
    if (MODEL_CONFIG.warning) progress(`  warning: ${MODEL_CONFIG.warning}`);
  }
  return modelFor(name, MODEL, MODEL_CONFIG);
}
const HEARTBEAT_MS = 30_000;

// Progress goes to stderr and, once the run directory exists, to runs/<pr>/progress.log —
// the file a caller without a terminal (the /review-relay skill) tails to show live status.
let LOG = null;
let pendingLesson = Promise.resolve();
let pendingDb = Promise.resolve();
let pendingLife = Promise.resolve();
let pendingReq = Promise.resolve();
let pendingArch = Promise.resolve();
function progress(line) {
  process.stderr.write(line + "\n");
  if (LOG) appendFileSync(LOG, line + "\n");
}
const runDir = (num) => join(runsDir(), String(num));
const DB_CONFIG_FILE = process.env.REVIEW_RELAY_DB_CONFIG ?? join(HOME_DIR, "db-config.json");
const JIRA_CONFIG_FILE = process.env.REVIEW_RELAY_JIRA_CONFIG ?? join(HOME_DIR, "jira-config.json");
const EFFORT_CONFIG_FILE = process.env.REVIEW_RELAY_EFFORT_CONFIG ?? join(HOME_DIR, "effort-config.json");
const ARCHITECTURE_CONFIG_FILE = process.env.REVIEW_RELAY_ARCHITECTURE_CONFIG ?? join(HOME_DIR, "architecture-config.json");


// A process is read once per run, so a config edited (or a branch switched) while the run goes cannot change it halfway.
const processes = new Map();
function runProcess(effort) {
  if (!processes.has(effort)) processes.set(effort, processFor(effort));
  return processes.get(effort);
}
const sdkEffort = (effort) => runProcess(effort)?.effort ?? effort;

// ---- stop control ----------------------------------------------------------------------
// The trace viewer asks for a stop by appending a line to runs/<pr>/control.jsonl; this process
// polls the file. Stopping a step also stops what depends on it: review -> the verifiers, draft
// and judge; one verifier -> draft and judge (its siblings finish, they are not after it).
// lesson, draft and judge have nothing after them.
class StoppedError extends Error {}
const active = new Map();        // stage name -> AbortController
const stoppedStages = new Set();
const cancelled = new Set();     // stage kinds that must not start any more
let runStopped = false;
const kindOf = (name) => name.split(" ")[0];
const DOWNSTREAM = { review: ["verify", "draft", "judge"], verify: ["draft", "judge"] };

function cancelDownstream(name, why) {
  for (const k of DOWNSTREAM[kindOf(name)] ?? []) {
    if (cancelled.has(k)) continue;
    cancelled.add(k);
    progress(`  ${k} cancelled (${why})`);
    emit({ stage: k, kind: "cancelled", why });
  }
}
function requestStop(target) {
  emit({ kind: "stop_requested", target });
  progress(`  stop requested: ${target}`);
  if (target === "run") {
    runStopped = true;
    for (const [name, ac] of active) { stoppedStages.add(name); ac.abort(); }
    return;
  }
  const ac = active.get(target);
  if (ac) { stoppedStages.add(target); ac.abort(); }
}
function startControl(file) {
  let seen = 0;
  const timer = setInterval(async () => {
    const lines = (await readFile(file, "utf8").catch(() => "")).split("\n").filter(Boolean);
    for (const line of lines.slice(seen)) { try { requestStop(JSON.parse(line).target); } catch { /* bad line */ } }
    seen = lines.length;
  }, 1000);
  timer.unref();
}

function parseArgs(argv) {
  const [target, ...rest] = argv;
  if (!target) throw new Error(
    "usage: review-relay <pr-number|url> [--effort auto|low|medium|high|xhigh|max|<process>] [--model claude-opus-5-5] [--learn] [--stack] [--full]\n" +
    "       review-relay post <pr-number>      post the draft from a previous run\n" +
    "       review-relay approve <pr-number> [--body \"...\"]   approve with the text matching what was posted\n" +
    "       review-relay threads <pr-number>   print the existing discussion the verifiers see\n" +
    "       review-relay lesson <pr-number>    build only the pr-learn page for a PR that already has a run\n" +
    "       review-relay resume <pr-number> [--from <stamp>]   finish a run cut off after review: failed verifiers again, then draft and judge\n" +
    "       review-relay draft <pr-number>     write the GitHub review a review-loop run skipped\n" +
    "       review-relay architecture <pr-number>   run the architecture pass on a finished run, then draft and judge again\n" +
    "       review-relay plan <file> [--base <ref>] [--id <name>] [--effort <e>] [--model <id>]   the architecture pass on a plan, before any code\n" +
    "       review-relay trace [pr-number] [--port 7878] [--no-open]   history and live trace viewer");
  const opts = { effort: "auto", model: DEFAULT_MODEL, learn: false, stack: false, full: false };
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--effort") {
      opts.effort = checkEffort(rest[++i]);
    } else if (rest[i] === "--model") {
      opts.model = rest[++i];
      if (!opts.model) throw new Error("--model needs a value");
    } else if (rest[i] === "--learn" || rest[i] === "-learn") {
      // The lesson page costs about as much as the review itself, so it is opt-in.
      opts.learn = true;
    } else if (rest[i] === "--full") {
      opts.full = true;     // a re-run reviews the whole PR again, not only the commits since the last run
    } else if (rest[i] === "--stack") {
      opts.stack = true;    // a stacked PR is reviewed with every PR below it, against the default branch
    } else if (rest[i] === "--no-learn") {
      opts.learn = false;   // the old default; still accepted so existing callers do not break
    } else throw new Error(`unknown flag ${rest[i]}`);
  }
  const num = /^\d+$/.test(target) ? target : target.match(/\/pull\/(\d+)/)?.[1];
  if (!num) throw new Error(`cannot read a PR number out of ${target}`);
  return { num, ...opts };
}

// Runs one agent and returns the JSON it wrote. File handoff rather than parsing stdout:
// the result text is prose and drifts, a file either parses or it does not.
async function stage(name, prompt, outFile, { effort, maxTurns = 60 } = {}) {
  if (runStopped || cancelled.has(kindOf(name))) throw new StoppedError(`${name} did not start: stopped`);
  const started = Date.now();
  const ac = new AbortController();
  active.set(name, ac);
  progress(`  ${name} started`);
  const model = stageModel(name);
  // Which Claude account this session uses, as its settings resolve it (the viewer's Settings tab); never the key.
  emit({ stage: name, kind: "stage_start", effort, maxTurns, model, account: claudeAccount({ cwd: REPO, sources: ["user", "project", "local"] }) });
  let turns = 0, cost = 0, failure = null, used = [], claudeCode = null;
  // Most of the work happens in subagents (a forked /code-review, its finder agents), whose
  // tool calls never appear in this stream — only their task_progress totals do.
  const subagentTools = new Map();
  let ownTools = 0, latest = "", lastBeat = Date.now();
  try {
  for await (const msg of query({
    // A slash command only expands when it is the very first character of the prompt.
    prompt: prompt.trimStart(),
    // A process name is not an SDK effort: it runs at the effort its config names.
    options: stageOptions({ cwd: REPO, model, effort: sdkEffort(effort), maxTurns, hooks: hooksFor(name), abortController: ac }),
  })) {
    recordMessage(name, msg);
    if (msg.type === "system" && msg.subtype === "init") claudeCode = msg.claude_code_version ?? null;
    if (msg.type === "system" && msg.subtype === "task_progress") {
      subagentTools.set(msg.task_id, msg.usage?.tool_uses ?? 0);
      latest = msg.summary || msg.last_tool_name || msg.description || latest;
    } else if (msg.type === "assistant") {
      for (const block of msg.message?.content ?? []) {
        if (block.type === "tool_use") { ownTools++; latest = block.name; }
      }
    }
    if (Date.now() - lastBeat >= HEARTBEAT_MS) {
      lastBeat = Date.now();
      const calls = ownTools + [...subagentTools.values()].reduce((a, b) => a + b, 0);
      const mins = ((Date.now() - started) / 60_000).toFixed(1);
      progress(`  ${name} … ${mins}m · ${calls} tool calls · ${subagentTools.size} subagent(s) · ${String(latest).replace(/\s+/g, " ").slice(0, 90)}`);
    }
    if (msg.type !== "result") continue;
    turns = msg.num_turns ?? 0;
    cost = msg.total_cost_usd ?? 0;
    // What actually ran, which can differ from what was asked if a managed policy overrides it.
    used = Object.keys(msg.modelUsage ?? {});
    // subtype 'success' can still carry is_error when the turn died on an API error.
    if (msg.subtype !== "success" || msg.is_error) {
      failure = `${msg.subtype}${msg.result ? `: ${String(msg.result).slice(0, 300)}` : ""}`;
    }
  }
  } catch (err) {
    // An abort we asked for ends the stream with an error; anything else is a real failure.
    if (!stoppedStages.has(name)) throw err;
  } finally {
    active.delete(name);
    // The exact prompt and the Claude Code version that ran it, so scripts/evals can replay this stage later and
    // tell when a slash command such as /code-review came from a different version.
    if (LOG) appendFileSync(join(dirname(LOG), "prompts.jsonl"), JSON.stringify({ stage: name, model, effort, maxTurns, out: outFile, claudeCode, prompt }) + "\n");
  }
  const secs = Math.round((Date.now() - started) / 1000);
  if (stoppedStages.has(name)) {
    emit({ stage: name, kind: "stage_end", ok: false, stopped: true, secs, turns, cost, models: used });
    progress(`  ${name} STOPPED (${secs}s)`);
    cancelDownstream(name, `${name.split(" ").slice(0, 2).join(" ")} was stopped`);
    throw new StoppedError(`${name} was stopped`);
  }
  emit({ stage: name, kind: "stage_end", ok: !failure, secs, turns, cost, models: used, claudeCode: claudeCode ?? undefined, error: failure ?? undefined });
  if (failure) {
    progress(`  ${name} FAILED (${secs}s)`);
    throw new Error(`${name}: ${failure}`);
  }
  try {
    const parsed = JSON.parse(await readFile(outFile, "utf8"));
    progress(`  ${name} ok (${secs}s, ${turns} turns, $${cost.toFixed(2)}, ${used.join("+") || "model unknown"})`);
    return parsed;
  } catch (err) {
    progress(`  ${name} FAILED (${secs}s)`);
    throw new Error(`${name} wrote no usable JSON at ${outFile}: ${err.message}`);
  }
}

// Returns null when there is nobody to ask — run from a skill or a pipe, stdin is not a
// TTY and readline would read EOF, which looks exactly like a deliberate "no". A gate that
// cannot tell refusal from absence is not a gate, so it declines to guess.
async function confirm(question) {
  if (!process.stdin.isTTY) return null;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question(`${question} [y/N] `)).trim().toLowerCase();
  rl.close();
  return answer === "y" || answer === "yes";
}

async function postReview(num, work) {
  const f = (n) => join(work, n);
  const draft = JSON.parse(await readFile(f("draft.json"), "utf8").catch(() => {
    throw new Error(`#${num}'s last run drafted nothing to post: no findings survived verification, or it was a review-loop run, ` +
      `which skips the draft (review-relay draft ${num} writes one).`);
  }));
  await writeFile(f("payload.json"), JSON.stringify({ body: draft.body, event: "COMMENT", comments: (draft.comments ?? []).map(postable) }));
  const { stdout } = await sh("gh", ["api", `repos/${slug()}/pulls/${num}/reviews`,
    "--method", "POST", "--input", f("payload.json"), "--jq", ".html_url"], { cwd: REPO });
  await writeFile(f("posted.json"), JSON.stringify({ url: stdout.trim(), t: Date.now(), comments: draft.comments?.length ?? 0 }));
  return stdout.trim();
}

// Every inline thread and non-empty review body on the PR, as one compact text block. Fetched
// once by the driver and handed to every verifier, so dropping repeats does not depend on
// each agent remembering to look — and all of them judge against the same snapshot.
async function fetchDiscussion(num, me = null) {
  const clip = (t) => String(t ?? "").replace(/\s+/g, " ").trim().slice(0, 500);
  // GraphQL, not REST: only reviewThreads carries isResolved / isOutdated, and without them a
  // thread someone resolved with one click reads exactly like one that was fixed.
  const query = `query($n: Int!) { repository(owner: ${JSON.stringify(slug().split("/")[0])}, name: ${JSON.stringify(slug().split("/")[1])}) { pullRequest(number: $n) {
    reviewThreads(first: 100) { nodes { isResolved isOutdated path line originalLine
      comments(first: 30) { nodes { databaseId author { login } createdAt body } } } } } } }`;
  const { stdout: raw } = await sh("gh", ["api", "graphql", "-f", `query=${query}`, "-F", `n=${num}`],
    { cwd: REPO, maxBuffer: 64 * 1024 * 1024 });
  const threadNodes = JSON.parse(raw).data.repository.pullRequest.reviewThreads.nodes;

  const { stdout: reviewLines } = await sh("gh", ["api", `repos/${slug()}/pulls/${num}/reviews`, "--paginate",
    "--jq", '.[] | select(.body != "") | {id, user: .user.login, state, body}'], { cwd: REPO, maxBuffer: 64 * 1024 * 1024 });
  const reviews = reviewLines.split("\n").filter(Boolean).map((line) => JSON.parse(line));
  // The description is where an author says what the PR deliberately does not do (schema
  // only, follow-up PR, known limitation). Kept long: that scoping is easy to clip away.
  const { stdout: description } = await sh("gh", ["pr", "view", String(num), "--json", "body", "--jq", ".body"],
    { cwd: REPO, maxBuffer: 16 * 1024 * 1024 });

  const stateOf = (t) => {
    const replies = t.comments.nodes.length - 1;
    if (!t.isResolved) return "open";
    if (t.isOutdated) return "resolved; the commented lines have changed since";
    return replies > 0 ? "resolved after discussion" : "resolved without a reply, on lines unchanged since";
  };
  const blocks = [];
  if (description.trim()) blocks.push(`[description] written by the PR author\n${description.trim().slice(0, 6000)}`);
  for (const t of threadNodes) {
    const posts = t.comments.nodes;
    if (!posts.length) continue;
    const replies = posts.length - 1;
    blocks.push([`[thread ${posts[0].databaseId}] ${t.path}:${t.line ?? t.originalLine} · ${stateOf(t)} · ${replies} repl${replies === 1 ? "y" : "ies"}`,
      ...posts.map((c, i) => `  ${c.author?.login ?? "ghost"}${me && c.author?.login === me ? " (this reviewer)" : ""}${i ? " (reply)" : ""}` +
        `${c.createdAt ? ` · ${c.createdAt.slice(0, 10)}` : ""}: ${clip(c.body)}`)].join("\n"));
  }
  for (const r of reviews) blocks.push(`[review ${r.id}] ${r.user}, ${r.state}: ${clip(r.body)}`);
  return { text: blocks.join("\n\n"), threads: threadNodes.length, reviews: reviews.length, description: Boolean(description.trim()), body: description.trim() };
}

// A re-run of the same PR used to overwrite the only copy of the previous one. Copy it to
// archive/<time of its last write>/ first, so `review-relay trace` can show how a PR's review
// changed between runs. Only files a run writes are copied; the archive never nests.
const ARCHIVED = /^(findings|verified|draft|draft\.original|judge|approval|payload|posted|approved|lesson|db|jira|requirements|architecture|lifecycle|checklist|pr-state|related|stack|fix-check|verify-.*)\.json$|^(progress\.log|trace\.jsonl|prompts\.jsonl|discussion\.txt|jira\.txt|related\.txt)$/;
// A lesson built on request writes into the previous run's files, so archive them only after it ends.
async function waitForLesson(work) {
  for (let told = false; ; told = true) {
    if (!livePidSync(join(work, "lesson.pid"))) return;
    if (!told) console.error("waiting for the previous run's lesson page to finish before starting…");
    await new Promise((r) => setTimeout(r, 2000));
  }
}

// The archived runs of this PR, newest first (archivePreviousRun has just copied the last one there): their verdicts
// and architecture concerns, so what an earlier run found and argued is checked again, not lost.
async function archivedRuns(work, max = 6) {
  const stamps = (await readdir(join(work, "archive")).catch(() => [])).filter((d) => /^\d{8}-\d{6}$/.test(d)).sort().reverse();
  return Promise.all(stamps.slice(0, max).map(async (stamp) => ({ stamp,
    head: HEADER.exec(headerLines(await readFile(join(work, "archive", stamp, "progress.log"), "utf8").catch(() => "")).meta)?.[1] ?? null,
    verified: await readJSONFile(join(work, "archive", stamp, "verified.json")),
    architecture: await readJSONFile(join(work, "archive", stamp, "architecture.json")) })));
}

// Whether this run reviews only the commits since the last run that got through verify. The last head is read from
// that run's header (ten characters), so it is resolved in the clone first; a commit the clone lacks is fetched.
async function deltaFor({ num, head, earlier, prFiles, full, stack }) {
  const git = (a) => sh("git", a, { cwd: REPO, maxBuffer: 64 * 1024 * 1024 }).then((r) => r.stdout.trim());
  const short = earlier.find((r) => r.head && Array.isArray(r.verified))?.head ?? null;
  const base = { head, full, stack, prLines: 0, deltaFiles: [], deltaLines: 0, isAncestor: false };
  if (!short || full || stack) return deltaPlan({ ...base, lastHead: short });
  if (!Array.isArray(prFiles)) return { run: false, reason: "could not read the PR's files" };
  if (!objectExists(head, "")) await git(["fetch", "--quiet", "origin", `pull/${num}/head`]).catch(() => {});
  const lastHead = await git(["rev-parse", "--verify", "--quiet", `${short}^{commit}`]).catch(() => null);
  if (!lastHead) return deltaPlan({ ...base, lastHead: short });
  const isAncestor = await git(["merge-base", "--is-ancestor", lastHead, head]).then(() => true, () => false);
  const paths = prFiles.map((x) => x.path);
  let deltaFiles = [], deltaLines = 0;
  if (isAncestor && paths.length) {
    for (const line of (await git(["diff", "--numstat", lastHead, head, "--", ...paths])).split("\n").filter(Boolean)) {
      const [a, d, path] = line.split("\t");
      deltaFiles.push(path);
      deltaLines += (Number(a) || 0) + (Number(d) || 0);
    }
  }
  const prLines = prFiles.reduce((n, x) => n + (x.additions || 0) + (x.deletions || 0), 0);
  return deltaPlan({ ...base, lastHead, isAncestor, prLines, deltaFiles, deltaLines });
}

async function archivePreviousRun(work) {
  let last;
  try {
    last = await stat(join(work, "progress.log"));
  } catch { return; }
  if (!last.size) return;
  const d = last.mtime;
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  const dest = join(work, "archive", stamp);
  await mkdir(dest, { recursive: true });
  for (const name of await readdir(work)) {
    if (ARCHIVED.test(name)) await copyFile(join(work, name), join(dest, name)).catch(() => {});
  }
}

// The approval body must only talk about what the author can see, so it depends on whether
// this run's draft was posted. Without a draft the judge saw no new findings and its
// reasoning stands as is.
async function approvalBody(work) {
  const read = (n) => readFile(join(work, n), "utf8").then(JSON.parse, () => null);
  const [approval, judge, draft, posted] = await Promise.all(
    ["approval.json", "judge.json", "draft.json", "posted.json"].map(read));
  if (!judge) throw new Error(`no judgement in ${work}; run the review first`);
  if (!draft) return judge.reasoning;
  if (!approval) throw new Error("this run has a draft but no approval.json, so the judge's reasoning could " +
    "mention findings that were never posted. Pass the text yourself: review-relay approve <n> --body \"...\"");
  return posted ? approval.if_posted : approval.if_not_posted;
}

async function approvePR(num, work, body) {
  body ??= await approvalBody(work);
  await sh("gh", ["pr", "review", num, "--approve", "--body", body], { cwd: REPO });
  await writeFile(join(work, "approved.json"), JSON.stringify({ t: Date.now(), body }));
  return body;
}

async function main() {
  const { num, effort: asked, model, learn, stack, full } = parseArgs(process.argv.slice(2));
  MODEL = model;
  const url = prUrl(num);
  const work = runDir(num);
  await mkdir(work, { recursive: true });
  const f = (n) => join(work, n);
  // A previous run's draft or judgement must never be mistaken for this run's: `review-relay
  // post` reads draft.json, and a run that drafts nothing would otherwise leave the old one.
  await waitForLesson(work);
  const other = await liveRun(work);
  if (other) throw new Error(`#${num} already has a review running (pid ${other}); stop it in the viewer or wait for it to finish`);
  await archivePreviousRun(work);
  const earlier = await archivedRuns(work);
  for (const name of await readdir(work)) {
    if (/^(findings|verified|draft|draft\.original|judge|approval|payload|posted|approved|lesson|jira|requirements|architecture|lifecycle|checklist|pr-state|related|stack|fix-check|verify-.*)\.json$|^(jira\.txt|related\.txt|lesson-output\.log|prompts\.jsonl)$/.test(name)) await rm(f(name));
  }
  LOG = f("progress.log");
  writeFileSync(LOG, "");
  writeFileSync(f("trace.jsonl"), "");
  writeFileSync(f("control.jsonl"), "");
  writeFileSync(f("run.pid"), String(process.pid));
  startControl(f("control.jsonl"));
  // A SIGTERM (the viewer's last resort, or a plain kill) stops cleanly instead of vanishing.
  process.on("SIGTERM", () => {
    requestStop("run");
    setTimeout(() => { if (LOG) progress("DONE stopped: terminated"); rm(f("run.pid"), { force: true }).finally(() => process.exit(0)); }, 4000);
  });
  setTraceFile(f("trace.jsonl"));
  // Who started this run: REVIEW_RELAY_TRIGGER (the viewer sets it), or the review-loop guard hook, which
  // leaves a short-lived marker just before Claude runs `review-relay <n>` inside an armed loop.
  let trigger = process.env.REVIEW_RELAY_TRIGGER || null;
  if (!trigger) {
    const marker = join(homedir(), ".claude/state", `pr-loop-trigger-${num}.json`);
    try { if (Date.now() - JSON.parse(readFileSync(marker, "utf8")).t < 180_000) trigger = "hook"; } catch { /* no marker */ }
    await rm(marker, { force: true }).catch(() => {});
  }
  const { stdout } = await sh("gh", ["pr", "view", num, "--json", "headRefOid,baseRefOid,title,author,headRefName", "--jq",
    '"\\(.headRefOid)\\t\\(.baseRefOid)\\t\\(.author.login)\\t\\(.headRefName)\\t\\(.title)"'], { cwd: REPO });
  const [head, base, author, branch, ...titleParts] = stdout.trim().split("\t");
  const title = titleParts.join("\t");
  let stackNote = null;
  const stackRun = stack ? await stackScope(num, head, base).catch((e) => { stackNote = `could not read the stack (${e.message})`; return null; }) : null;
  if (stack && !stackRun && !stackNote) stackNote = "the PR is based on the default branch already";
  if (stackRun) {
    const { files, ...saved } = stackRun;
    const scope = { ...saved, head, self: num, files: files.length };
    setStackScope(scope);
    await writeFile(f("stack.json"), JSON.stringify(scope, null, 2));
  }
  const prFiles = stackRun ? stackRun.files : await fetchPrFiles(sh, REPO, slug(), num).catch((e) => e);
  const proc = runProcess(asked);
  let effort = asked, effortNote = proc ? `  process ${proc.name}: ${proc.label} (effort ${proc.effort})` : null;
  if (asked === "auto") {
    try {
      if (prFiles instanceof Error) throw prFiles;
      const pick = pickEffort(prFiles, await loadEffortConfig(EFFORT_CONFIG_FILE));
      effort = pick.effort;
      effortNote = `  effort auto -> ${effort} (${pick.reason})`;
    } catch (e) { effort = "medium"; effortNote = `  effort auto -> medium (could not size the change: ${e.message})`; }
  }
  emit({ kind: "run_start", pr: num, effort, effortAsked: asked, model, trigger: trigger ?? "cli",
    ...(stackRun ? { stack: stackRun.prs.map((p) => p.number).reverse() } : {}) });
  // Who is reviewing: their own posts are never held against the author.
  const me = await sh("gh", ["api", "user", "--jq", ".login"], { cwd: REPO }).then((r) => r.stdout.trim() || null, () => null);
  setReviewer(me);
  const discussion = await fetchDiscussion(num, me);
  await writeFile(f("discussion.txt"), discussion.text);
  // CI and the review history as they are now: the judge decides on this, not on what happens later.
  await writeFile(f("pr-state.json"), JSON.stringify(await gatherPrState({ sh: (c, a) => sh(c, a, { cwd: REPO, maxBuffer: 64 * 1024 * 1024 }), slug: slug(), num }), null, 2));
  progress(`#${num} ${title}\n  ${author} · ${head.slice(0, 10)} · effort ${effort} · ${model}`);
  if (effortNote) progress(effortNote);
  progress(`  existing discussion: ${discussion.description ? "description, " : "no description, "}${discussion.threads} thread(s), ${discussion.reviews} review bod${discussion.reviews === 1 ? "y" : "ies"}`);
  if (stackNote) progress(`  --stack: ${stackNote}, so #${num} is reviewed alone`);
  if (stackRun) {
    progress(`  stack: ${[...stackRun.prs].reverse().map((p) => `#${p.number}${p.state === "OPEN" ? "" : ` (${p.state.toLowerCase()})`}`).join(" ← ")} ← #${num}, ` +
      `reviewed against ${stackRun.defaultBranch} from ${stackRun.mergeBase.slice(0, 10)} (${prFiles.length} files)` +
      (stackRun.reachesDefault ? "" : `; the bottom base belongs to no PR`));
  }
  // The PRs this one names or is stacked on: their labels and discussion go to the judge, and their commits tell
  // which PR wrote the line a finding is on.
  const related = await gatherRelated({ sh: (c, a) => sh(c, a, { cwd: REPO, maxBuffer: 64 * 1024 * 1024 }), slug: slug(), self: num,
    title, body: discussion.body, extra: stackRun?.prs.map((p) => p.number) ?? [], me }).catch(() => ({ prs: [], text: "", commitPr: new Map() }));
  if (related.prs.length) {
    await writeFile(f("related.json"), JSON.stringify(related.prs.map(({ commits, posts, ...p }) => ({ ...p, commits: commits.length, posts: posts.length })), null, 2));
    await writeFile(f("related.txt"), related.text);
    progress(`  related PRs: ${related.prs.map((p) => `#${p.number} (${p.state.toLowerCase()}${p.labels.length ? `; ${p.labels.join(", ")}` : ""})`).join(", ")}`);
  }

  // Optional: the Jira issue(s) the PR links. Plain code, or one small connector query as a fallback;
  // a problem here never stops the review. The text goes to the requirements stage and the judge, not
  // to the reviewer or the draft (the draft is what gets posted on GitHub). The reviewer does not need
  // it, so the review starts without waiting for it; a connector read can take a minute or more.
  const pendingJira = jiraForRun({ file: JIRA_CONFIG_FILE, sources: [title, branch, discussion.body, ...(stackRun ? related.prs.map((p) => p.title) : [])], dir: work, progress });

  // A re-run after new commits reviews only those commits (scope.mjs). The database and architecture gates then look at
  // the files those commits changed, and the requirements pass is skipped when the ticket is as the last run read it.
  const delta = await deltaFor({ num, head, earlier, prFiles, full, stack: Boolean(stackRun) }).catch((e) => ({ run: false, reason: `could not tell (${e.message})` }));
  progress(`  scope: ${delta.run ? delta.reason : `the whole PR${earlier.length ? ` (${delta.reason})` : ""}`}`);
  emit({ kind: "scope", delta: delta.run ? { from: delta.from, files: delta.files.length } : null, reason: delta.reason });
  const scopedFiles = delta.run && Array.isArray(prFiles) ? prFiles.filter((x) => delta.files.includes(x.path)) : prFiles;
  // The run the delta starts from (deltaFor picks it the same way), with its ticket text and requirements result.
  const lastRun = delta.run ? earlier.find((r) => r.head && Array.isArray(r.verified)) : null;
  const lastReq = lastRun ? Promise.all(["jira.txt", "requirements.json"].map((n) => readFile(join(work, "archive", lastRun.stamp, n), "utf8").catch(() => null)))
    .then(([ticket, req]) => { let parsed = null; try { parsed = req ? JSON.parse(req) : null; } catch { parsed = null; } return { ticket, req: parsed }; })
    : Promise.resolve({ ticket: null, req: null });

  // 1. Review and lesson page are independent, so they run together.
  progress(learn ? "review + lesson" : "review");
  // The lesson feeds nothing downstream, so only the review gates verification. It is
  // awaited just before DONE, so DONE still means every stage has finished.
  pendingLesson = learn
    ? stage("lesson", learnPrompt(url, f("lesson.json")), f("lesson.json"), { effort: "medium" })
        .then(async (l) => {
          // Opened as soon as it exists, so it can be read while the review is still running.
          // Only the English page: it links to the page in the profile's second language, if there is one.
          if (l?.page) {
            const page = join(dirname(l.page), englishPage(l.page));
            openPath(page);
            progress(`  lesson page opened: ${page}`);
          }
        })
        .catch((e) => progress(e instanceof StoppedError
          ? (runStopped ? "  lesson stopped" : "  lesson stopped (review unaffected)")
          : `  lesson failed (review unaffected): ${e.message}`))
    : Promise.resolve();
  // The database pass runs beside the review, but only for a PR that touches a database; the gate
  // is plain code (changed paths and added lines), so other PRs pay nothing for it.
  let dbPlan = { engines: [] };
  try {
    if (prFiles instanceof Error) throw prFiles;
    dbPlan = classify(scopedFiles, await loadDbConfig(DB_CONFIG_FILE));
    progress(dbPlan.engines.length
      ? `  database: ${dbPlan.engines.map((e) => `${e.name} (${e.files.length} file${e.files.length === 1 ? "" : "s"})`).join(", ")}`
      : "  database: no database changes");
  } catch (e) { progress(`  database check skipped: ${e.message}`); }
  pendingDb = dbPlan.engines.length
    ? stage("db", dbPrompt(url, head, dbPlan, f("db.json")), f("db.json"), { effort, maxTurns: 80 })
        .catch((e) => { progress(e instanceof StoppedError ? "  db stopped (review unaffected)" : `  db failed (review unaffected): ${e.message}`); return null; })
    : Promise.resolve(null);
  // The lifecycle pass runs beside the review, but only when the change starts long-lived work (a goroutine, a ticker,
  // a subscription, a listener, a loop); the gate is plain code on the added lines, so other PRs pay nothing for it.
  let lifePlan = { run: false };
  try {
    if (prFiles instanceof Error) throw prFiles;
    lifePlan = lifecycleSignals(scopedFiles);
    progress(lifePlan.run ? `  lifecycle: ${lifePlan.signals.join(", ")} in ${lifePlan.files.length} file(s)` : "  lifecycle: no long-lived work");
  } catch (e) { progress(`  lifecycle check skipped: ${e.message}`); }
  pendingLife = lifePlan.run
    ? stage("lifecycle", lifecyclePrompt(url, head, lifePlan, f("lifecycle.json")), f("lifecycle.json"), { effort, maxTurns: 80 })
        .catch((e) => { progress(e instanceof StoppedError ? "  lifecycle stopped (review unaffected)" : `  lifecycle failed (review unaffected): ${e.message}`); return null; })
    : Promise.resolve(null);
  // The requirements pass runs beside the review, but only when a Jira issue was read: a session of its own that
  // compares the change with the ticket. Its findings join the review's and are verified like any other.
  pendingReq = pendingJira.then(async (jira) => requirementsCarried({ delta, ticket: jira?.text, lastTicket: (await lastReq).ticket, lastRequirements: (await lastReq).req })
    ? (progress("  requirements skipped: the last run compared the same ticket with this PR, and its confirmed gaps are carried"), null)
    : jira?.text
    ? stage("requirements", requirementsPrompt(url, head, jira.text, discussion.text, f("requirements.json")), f("requirements.json"), { effort, maxTurns: 40 })
        .catch((e) => { progress(e instanceof StoppedError ? "  requirements stopped (review unaffected)" : `  requirements failed (review unaffected): ${e.message}`); return null; })
    : (jira && progress(`  requirements skipped: ${jira.keys.length ? "no Jira issue could be read" : "no Jira key in the PR"}`), null));
  // The architecture pass runs beside the review when the change is likely to carry a design decision (high
  // effort, a contract or manifest, a new package, a big change). It is not verified: concerns whose refs do not
  // exist at the head are dropped here, and the rest go to the draft (one line each under "Findings") and the judge.
  pendingArch = (async () => {
    let plan;
    try {
      if (prFiles instanceof Error) throw prFiles;
      const cfg = await loadArchitectureConfig(ARCHITECTURE_CONFIG_FILE);
      if (ARCHITECTURE_MODE) cfg.mode = ARCHITECTURE_MODE;
      if (proc && proc.architecture !== "auto") cfg.mode = proc.architecture;
      // Without the base commit in the clone, no directory can be called new.
      const baseKnown = objectExists(base, "");
      plan = architectureNeeded(scopedFiles, sdkEffort(effort), cfg, { dirExists: (d) => !baseKnown || objectExists(base, d) });
    } catch (e) { plan = { run: false, reason: `could not check: ${e.message}` }; }
    if (!plan.run) {
      progress(`  architecture skipped: ${plan.reason}`);
      await writeFile(f("architecture.json"), JSON.stringify({ skipped: plan.reason }, null, 2));
      return null;
    }
    progress(`  architecture: ${plan.reason}`);
    try {
      const raw = await stage("architecture", architecturePrompt(url, head, f("architecture.json"), earlierConcerns(earlier)), f("architecture.json"), { effort, maxTurns: 60 });
      return await groundArchitecture(raw, head, work, num);
    } catch (e) {
      progress(e instanceof StoppedError ? "  architecture stopped (review unaffected)" : `  architecture failed (review unaffected): ${e.message}`);
      return null;
    }
  })();
  const review = proc
    ? await processReview(proc, { url, head, f, jira: await pendingJira, effort })
    : await stage("review", reviewPrompt(url, effort, f("findings.json"), delta.run ? { from: delta.from, head, files: delta.files } : null), f("findings.json"), { effort, maxTurns: 120 });
  const jira = await pendingJira;
  const dbOut = await pendingDb;
  const dbFindings = withSource((dbOut?.findings ?? []).map((x) => ({ ...x, category: x.category || "db" })), "db");
  const lifeOut = await pendingLife;
  const lifeFindings = withSource((lifeOut?.findings ?? []).map((x) => ({ ...x, category: x.category || "lifecycle" })), "lifecycle");
  const reqOut = await pendingReq;
  const reqFindings = withSource(requirementsFindings(reqOut), "jira");
  const archOut = await pendingArch;
  const fresh = [...withSource(review.findings, "review"), ...dbFindings, ...lifeFindings, ...reqFindings];
  // Each carried finding's verifier sees this run's own findings, so one that a finder raised again in other words is a
  // DUPLICATE rather than a second point.
  const others = fresh.map((x) => `${x.file}:${x.line} ${String(x.summary ?? "").slice(0, 160)}`);
  // A verdict made where the finding's file has not changed since is reused as it is; the rest are verified again.
  const changedSince = (from) => { try { return execFileSync("git", ["diff", "--name-only", from, head], { cwd: REPO, encoding: "utf8" }).split("\n").filter(Boolean); } catch { return null; } };
  // A delta run's finder is told the carried findings are checked separately, so none may be dropped there.
  const carried = carriedFindings(earlier, fresh, delta.run ? Infinity : 8).map(({ process: _p, ...x }) => {
    const c = { ...(proc ? { ...x, process: proc.name } : x), carried: { ...x.carried, others } };
    return reusable(c, head, changedSince) ? { ...c, carried: { ...c.carried, reused: true } } : c;
  });
  const findings = await introducedBy([...fresh, ...carried],
    blameAt((c, a) => sh(c, a, { cwd: REPO }), head), related.commitPr);
  await writeFile(f("findings.json"), JSON.stringify({ ...review, findings }, null, 2));
  const fromRelated = findings.filter((x) => x.introduced_by).length;
  if (fromRelated) progress(`  ${fromRelated} finding(s) on lines written in a related PR`);
  if (dbFindings.length) progress(`  db pass added ${dbFindings.length} finding(s)`);
  if (lifeFindings.length) progress(`  lifecycle pass added ${lifeFindings.length} finding(s)`);
  if (reqOut) progress(`  requirements pass: ${reqFindings.length} finding(s)`);
  if (carried.length) {
    const kept = carried.filter((x) => x.carried.reused).length;
    progress(`  carried over ${carried.length} finding(s) earlier runs confirmed (${[...new Set(carried.map((x) => x.carried.run))].join(", ")}): ` +
      `${kept} kept as verified (file unchanged since), ${carried.length - kept} to verify again`);
  }
  // A kept verdict is written like a verifier's answer, so a resume reuses it too.
  await Promise.all(findings.map((x, i) => x.carried?.reused ? writeFile(f(`verify-${i}.json`), JSON.stringify(x.carried.held, null, 2)) : null));
  const reuse = (i) => findings[i].carried?.reused ? { ...findings[i], ...findings[i].carried.held } : null;
  return decide({ num, url, head, work, effort, discussion, jira, dbOut, reqOut, archOut, findings, reuse, trigger });
}

// --stack: a PR based on another PR's branch is reviewed with every PR below it, against the default branch. Null when
// the PR is based on the default branch already. The files come from git, in GitHub's file-list shape. It writes no
// progress line: it runs before the run's header, which must stay the log's first two lines.
async function stackScope(num, head, base) {
  const run = (c, a) => sh(c, a, { cwd: REPO, maxBuffer: 128 * 1024 * 1024 });
  const defaultBranch = (await run("gh", ["repo", "view", slug(), "--json", "defaultBranchRef", "--jq", ".defaultBranchRef.name"])).stdout.trim();
  if (base === defaultBranch) return null;
  const below = await stackBelow({ sh: run, slug: slug(), base, defaultBranch });
  if (!objectExists(head, "")) await run("git", ["fetch", "--quiet", "origin", `pull/${num}/head`]).catch(() => {});
  await run("git", ["fetch", "--quiet", "origin", defaultBranch]).catch(() => {});
  const mergeBase = (await run("git", ["merge-base", `origin/${defaultBranch}`, head])).stdout.trim();
  const files = filesFromDiff((await run("git", ["diff", "--numstat", mergeBase, head])).stdout, (await run("git", ["diff", mergeBase, head])).stdout);
  return { defaultBranch, mergeBase, prs: below.prs, reachesDefault: below.reachesDefault, files };
}

// The process's own review: a checklist and a light read of the change instead of the code review. Its stage is
// named after the process, and stopping it stops what comes after, like the review. Blocking findings come first
// and the list is cut at the process's maxFindings; each is marked so its verifier asks the process questions.
async function processReview(proc, { url, head, f, jira, effort }) {
  DOWNSTREAM[proc.name] = DOWNSTREAM.review;
  const out = await stage(proc.name, processReviewPrompt(url, head, proc, f("findings.json"), jira?.text, prStateText(dirname(f("x")))), f("findings.json"), { effort, maxTurns: 80 });
  const findings = (Array.isArray(out.findings) ? out.findings : [])
    .map((x) => ({ ...x, blocking: x.blocking === true || x.blocking === "true", process: proc.name }))
    .sort((a, b) => Number(b.blocking) - Number(a.blocking)).slice(0, proc.maxFindings);
  const checklist = normalizeChecklist(proc, out.checklist);
  await writeFile(f("checklist.json"), JSON.stringify(checklist, null, 2));
  const mark = { met: "✓", partial: "~", missing: "✗", "n/a": "-", unknown: "?" };
  progress(`  checklist: ${checklist.map((c) => `${mark[c.status]} ${c.id}`).join(" · ") || "none"}`);
  progress(`  ${proc.name}: ${findings.length} finding(s), ${findings.filter((x) => x.blocking).length} blocking`);
  return { ...out, findings };
}

// `git cat-file -e <commit>:<path>`: does the path exist at that commit. A head that is not in the clone yet is
// fetched from the PR's ref first, so a real ref is not dropped just because the commit was missing.
function objectExists(commit, path) {
  try { execFileSync("git", ["cat-file", "-e", `${commit}:${path}`], { cwd: REPO, stdio: "ignore" }); return true; } catch { return false; }
}
async function groundArchitecture(raw, head, work, num) {
  if (!objectExists(head, "")) await sh("git", ["fetch", "--quiet", "origin", `pull/${num}/head`], { cwd: REPO }).catch(() => {});
  if (!objectExists(head, "")) progress(`  architecture: ${head.slice(0, 10)} is not in the clone, so no ref can be checked`);
  const arch = keepGrounded(raw, (p) => objectExists(head, p));
  await writeFile(join(work, "architecture.json"), JSON.stringify({ ...arch, raw }, null, 2));
  for (const d of arch.dropped) progress(`  architecture: dropped "${d.title}" (${d.why})`);
  progress(`  architecture: ${arch.fit} · ${arch.concerns.length} concern(s)${arch.concerns.length ? ` (${arch.concerns.map((c) => c.severity).join(", ")})` : ""}`);
  return arch;
}

// Verify, draft, judge and the two GitHub gates. A resumed run comes in here with the verdicts that
// already held (`reuse(i)`), so only the verifiers that failed or were stopped run again.
// The run's PR-state snapshot as prompt text; null for a run made before snapshots, whose judge fetches it.
const prStateText = (work) => { try { return renderPrState(JSON.parse(readFileSync(join(work, "pr-state.json"), "utf8"))); } catch { return null; } };

async function decide({ num, url, head, work, effort, discussion, jira, dbOut, reqOut, archOut, findings, reuse = () => null, trigger = null }) {
  const f = (n) => join(work, n);
  // 2. One verifier per finding, each with its own context so it cannot inherit the
  //    finder's reasoning and agree with itself.
  let verdicts = [];
  if (findings.length) {
    const failed = (x, e) => ({ ...x, verdict: e instanceof StoppedError ? "STOPPED" : "ERROR", reasoning: e.message });
    const one = (i) => reuse(i) ? Promise.resolve(reuse(i)) :
      stage(`verify ${i + 1}/${findings.length} ${findings[i].file}`,
        verifyPrompt(url, head, findings[i], f(`verify-${i}.json`), discussion.text, jira?.text), f(`verify-${i}.json`), { effort, maxTurns: 40 })
        .then((v) => ({ ...findings[i], ...v }))
        .catch((e) => failed(findings[i], e));
    // Low-severity findings share one verifier (scope.mjs); REVIEW_RELAY_GROUP_LOW=0 gives each its own again.
    const { each, grouped } = splitForVerify(findings, reuse, { group: process.env.REVIEW_RELAY_GROUP_LOW !== "0" });
    progress(`verifying ${findings.length} finding(s)${grouped.length ? `: ${each.length} on their own, ${grouped.length} low-severity together` : ""}`);
    const together = grouped.length
      ? stage(`verify lows ×${grouped.length}`, groupVerifyPrompt(url, head, grouped.map((i) => findings[i]), f("verify-low.json"), discussion.text),
          f("verify-low.json"), { effort, maxTurns: 40 + 4 * grouped.length })
          .then((out) => mergeGrouped(findings, grouped, out))
          .catch((e) => new Map(grouped.map((i) => [i, { ...failed(findings[i], e), grouped: true }])))
      : Promise.resolve(new Map());
    const byIndex = new Map(await Promise.all(each.map((i) => one(i).then((v) => [i, v]))));
    for (const [i, v] of await together) {
      if (!needsOwnCheck(v)) { byIndex.set(i, v); continue; }
      progress(`  low finding ${i + 1} came back blocking in the group, so it is checked again on its own`);
      byIndex.set(i, await one(i));
    }
    verdicts = findings.map((_, i) => byIndex.get(i));
    for (const v of verdicts) {
      const mark = { CONFIRMED: "✓", PLAUSIBLE: "~", REFUTED: "✗", DUPLICATE: "≡", ERROR: "!", STOPPED: "■" }[v.verdict] ?? "?";
      progress(`  ${mark} ${v.verdict.padEnd(9)} ${v.importance ?? "-"}  ${v.summary}`);
      if (v.verdict === "DUPLICATE") {
        progress(`      already raised: ${v.prior_thread} (${v.prior_outcome ?? "?"}) · ${stillPresent(v) ? "STILL PRESENT" : "addressed"} at ${v.still_present_citation ?? "?"}`);
      }
      else if (v.correction) progress(`      correction: ${v.correction}`);
      if (v.new_information) progress(`      adds to ${v.prior_thread}: ${v.new_information}`);
      if (v.decision_needed) progress(`      decision needed: ${v.decision_needed}`);
    }
  } else {
    progress("No findings. Nothing to verify or draft.");
  }
  await writeFile(f("verified.json"), JSON.stringify(verdicts, null, 2));
  if (verdicts.some((v) => v.verdict === "STOPPED")) {
    throw new StoppedError("a verify step was stopped, so draft and judge did not run");
  }

  const { kept, alreadyRaised } = splitVerdicts(verdicts);
  if (findings.length && !kept.length) {
    progress(`Nothing new worth posting: ${alreadyRaised.length} already raised, ${verdicts.length - alreadyRaised.length} refuted or failed.`);
  }

  // 3. The judge always runs — "nothing to post" is exactly when an approve/wait call is
  //    wanted. Draft only when there is something to post. Judge sees the kept findings,
  //    not the draft, so its call is about the code rather than about the comments.
  // Architecture concerns go to the draft too, so it runs for them even when no code finding survived.
  const archNotes = architectureNotes(archOut, verdicts);
  const relatedNotes = await readFile(f("related.txt"), "utf8").catch(() => "");
  const checked = draftChecked({ jira, reqOut, archOut, dbOut });
  const proc = runProcess(effort);
  let draft, judgement;
  if (proc) [draft, judgement] = await processDecision({ proc, url, head, f, effort, kept, alreadyRaised, archNotes, jira, reqOut, dbOut, relatedNotes, checked });
  else {
    const drafting = needsDraft({ trigger, kept, archNotes });
    progress(drafting ? "drafting + judging" : "judging");
    if (!drafting && trigger === "hook" && (kept.length || archNotes)) {
      progress(`  draft skipped: a review-loop run fixes the findings in verified.json and posts nothing (review-relay draft ${num} writes one)`);
      emit({ kind: "draft_skipped", why: "hook" });
    }
    const settled = await Promise.allSettled([
      drafting
        ? stage("draft", draftPrompt(url, head, kept, f("draft.json"), alreadyRaised, archNotes, checked), f("draft.json"), { effort })
            .then(async (d) => { const t = tagDraftSources(d, kept); await writeFile(f("draft.json"), JSON.stringify(t, null, 2)); return t; })
        : Promise.resolve(null),
      stage("judge", judgePrompt(url, kept, alreadyRaised, f("judge.json"), dbOut?.notes, jira?.text, coverageNotes(reqOut), archNotes, prStateText(work), relatedNotes), f("judge.json"), { effort }),
    ]);
    const failed = settled.find((r) => r.status === "rejected" && !(r.reason instanceof StoppedError));
    if (failed) throw failed.reason;
    if (settled.some((r) => r.status === "rejected")) {
      throw new StoppedError("draft or judge was stopped; what finished is saved in the run folder");
    }
    [draft, judgement] = settled.map((r) => r.value);
    const settledRec = settleRecommendation(judgement, { draft, kept });
    if (settledRec.adjusted) {
      judgement = settledRec;
      await writeFile(f("judge.json"), JSON.stringify(judgement, null, 2));
      progress(`  judge: ${judgement.adjusted}`);
    }
  }
  const canApprove = !proc || proc.approve;
  const approval = draft && canApprove
    ? await stage("approval", approvalPrompt(url, judgement, draft, f("approval.json")), f("approval.json"), { effort: "low", maxTurns: 5 })
        .catch((e) => { progress(`  approval text failed (approve needs --body): ${e.message}`); return null; })
    : null;

  // Ticket text must not reach GitHub by accident: check everything that can be posted for quotes from it.
  if (jira?.issues?.length) {
    await flagQuotes({ dir: work, jira, progress, spots: [
      ["the draft", [draft?.body, ...(draft?.comments ?? []).map((c) => c.body)]],
      ["the judge's reasoning", [judgement.reasoning, judgement.prior_review_note, ...(judgement.blockers ?? []),
        ...(judgement.outstanding ?? []).flatMap((o) => [o.summary, o.why])]],
      ["the approval text", [approval?.if_posted, approval?.if_not_posted]],
    ] });
  }

  if (draft) {
    console.log("\n" + "─".repeat(72));
    console.log(draft.body);
    for (const c of draft.comments ?? []) console.log(`\n── ${c.path}:${c.line} ──\n${c.body}`);
    console.log("─".repeat(72));
    // Calls that are not the author's to make: for the reviewer only, never posted.
    for (const q of draft.for_reviewer ?? []) console.log(`For you (not posted): ${q.question}${q.who ? ` (decides: ${q.who})` : ""}`);
  }
  progress(`JUDGEMENT: ${judgement.recommendation} (confidence: ${judgement.confidence})`);
  if (proc) { const o = requireOutcome(proc, judgement.recommendation); console.log(`Outcome: ${o.label}${o.next ? ` · next: ${o.next}` : ""}`); }
  console.log(judgement.reasoning);
  if (judgement.blockers?.length) console.log(`Blockers:\n  - ${judgement.blockers.join("\n  - ")}`);
  if (judgement.open_questions?.length) console.log(`Open questions:\n  - ${judgement.open_questions.join("\n  - ")}`);
  for (const o of judgement.outstanding ?? []) {
    progress(`  outstanding ${o.thread} [${o.importance ?? "?"}] → ${o.decision}: ${o.summary} — ${o.why}`);
  }
  if (judgement.prior_review_note) console.log(`\nPrior reviews: ${judgement.prior_review_note}`);
  if (judgement.risk?.level) {
    progress(`RISK: ${judgement.risk.level}`);
    console.log(`\nRelease risk: ${judgement.risk.level.toUpperCase()}. ${judgement.risk.summary ?? ""}`);
  }
  if (approval) {
    console.log(`\nApproval text if the draft is posted:\n  ${approval.if_posted}`);
    console.log(`Approval text if it is not:\n  ${approval.if_not_posted}`);
  }
  console.log(`\nSaved to ${work}`);

  // 4. Nothing above this line touched GitHub. Two independent gates: declining to post is
  //    not a reason to skip the approve question, and the judge only advises — whether to
  //    approve is yours either way, including against its advice.
  if (!process.stdin.isTTY) {
    console.log(`\nNo TTY, so nothing was posted and nothing was approved.`);
    console.log(`To act on this run:  ${[draft && `review-relay post ${num}`, canApprove && `review-relay approve ${num}`].filter(Boolean).join("   |   ")}`);
    return;
  }
  if (draft) {
    if (await confirm(`\nPost ${draft.comments?.length ?? 0} comment(s) to #${num}?`)) {
      console.log(`Posted: ${await postReview(num, work)}`);
    } else console.log(`Not posted. Payload kept at ${f("draft.json")}.`);
  }
  if (!canApprove) console.log(`\nThe ${proc.name} process never approves: the review comment states the outcome.`);
  else if (await confirm(`\nJudge says "${judgement.recommendation}". Approve #${num}?`)) {
    await approvePR(num, work);
    console.log("Approved.");
  } else {
    console.log("Not approved.");
  }
}

// In a process run the judge goes first: the comment opens with the outcome, so the draft needs it. An outcome id
// the process does not have fails the run rather than being guessed at.
async function processDecision({ proc, url, head, f, effort, kept, alreadyRaised, archNotes, jira, reqOut, dbOut, relatedNotes, checked }) {
  const checklist = (await readJSONFile(f("checklist.json"))) ?? [];
  progress("judging, then drafting");
  let judgement = await stage("judge", processJudgePrompt({ url, proc, findings: kept, alreadyRaised, out: f("judge.json"), checklist, prState: prStateText(dirname(f("x"))),
    jiraText: jira?.text, requirementsNotes: coverageNotes(reqOut), archNotes, dbNotes: dbOut?.notes, relatedNotes }), f("judge.json"), { effort });
  const outcome = requireOutcome(proc, judgement.recommendation);
  progress(`  outcome: ${outcome.id} (${outcome.label})`);
  // The changes the judge asks for are checked before they are posted; a failed check keeps the judge's list.
  if (judgement.blockers?.length) {
    try {
      const check = await stage("fix-check", fixCheckPrompt(url, head, judgement.blockers, f("fix-check.json"), archNotes), f("fix-check.json"), { effort: "medium", maxTurns: 60 });
      const applied = applyFixCheck(judgement, check);
      judgement = applied.judgement;
      if (applied.revised) await writeFile(f("judge.json"), JSON.stringify(judgement, null, 2));
      progress(`  fix check: ${applied.revised} of ${judgement.blockers.length} requested change(s) rewritten`);
    } catch (e) {
      progress(e instanceof StoppedError ? "  fix check stopped (the judge's list is used)" : `  fix check failed (the judge's list is used): ${e.message}`);
    }
  }
  const raw = await stage("draft", processDraftPrompt({ url, head, proc, outcome, judgement, findings: kept, out: f("draft.json"),
    alreadyRaised, archNotes, checked }), f("draft.json"), { effort });
  const draft = tagDraftSources(raw, kept);
  await writeFile(f("draft.json"), JSON.stringify(draft, null, 2));
  return [draft, judgement];
}

// The second line of progress.log: "  <author> · <head> · effort <effort> · <model>".
const HEADER = /^ {2}.+? · (\w{6,}) · effort ([\w-]+) · (.+)$/;
const runEffort = (work) => HEADER.exec(headerLines(existsSync(join(work, "progress.log")) ? readFileSync(join(work, "progress.log"), "utf8") : "").meta)?.[2] ?? null;

// `post` and `approve` act on a run that already happened, so a caller without a TTY can
// split the decision out: run the pipeline, show a human the draft, come back on a yes.
async function act(verb, num, body) {
  if (verb === "threads") return console.log((await fetchDiscussion(num)).text);
  const work = runDir(num);
  try {
    for (const w of JSON.parse(await readFile(join(work, "jira.json"), "utf8")).warnings ?? []) {
      console.log(`warning: ${w.where} quotes ticket text ("${w.phrases[0]}"). Check it before this goes on GitHub.`);
    }
  } catch { /* no Jira for this run */ }
  if (verb === "post") return console.log(`Posted: ${await postReview(num, work)}`);
  const effort = runEffort(work);
  if (!approveAllowed(effort)) throw new Error(`#${num}'s run used the ${effort} process, which never approves. Post the review comment instead: review-relay post ${num}`);
  console.log(`Approved #${num} with:\n  ${await approvePR(num, work, body)}`);
}

// `review-relay resume <pr>` finishes a run whose verifiers failed (a lost login, a network blip) or were
// stopped: on the same head, it keeps every verdict that held, verifies the rest again, then drafts and
// judges as the run would have. It appends to the run's own log and trace instead of starting a new run.
const FAILED_VERDICT = (v) => !v || v.verdict === "ERROR" || v.verdict === "STOPPED" || !v.verdict;
const readJSONFile = (file) => readFile(file, "utf8").then(JSON.parse).catch(() => null);

// Both `resume` and `architecture` reopen a finished run on the same head: same run folder, log and trace.
async function reopenRun(num, verb) {
  const work = runDir(num);
  const f = (n) => join(work, n);
  if (!existsSync(f("progress.log"))) throw new Error(`#${num} has no run to ${verb}; start a review first`);
  if (livePidSync(f("run.pid"))) throw new Error(`#${num} is still running`);
  if (existsSync(f("posted.json"))) throw new Error(`#${num}'s draft was already posted; start a new review instead`);
  const header = headerLines(readFileSync(f("progress.log"), "utf8")).meta;
  const m = HEADER.exec(header);
  if (!m) throw new Error(`cannot read the head and effort of #${num}'s run`);
  const [, shortHead, effort, model] = m;
  MODEL = model;
  const { stdout } = await sh("gh", ["pr", "view", num, "--json", "headRefOid", "--jq", ".headRefOid"], { cwd: REPO });
  const head = stdout.trim();
  const stackSaved = await readJSONFile(f("stack.json"));
  if (stackSaved?.mergeBase) setStackScope({ ...stackSaved, head, self: num });
  setReviewer(await sh("gh", ["api", "user", "--jq", ".login"], { cwd: REPO }).then((r) => r.stdout.trim() || null, () => null));
  if (!head.startsWith(shortHead)) throw new Error(`#${num} has new commits since that run (${shortHead} -> ${head.slice(0, 10)}); start a new review instead`);
  const jiraDoc = await readJSONFile(f("jira.json"));
  const jiraText = existsSync(f("jira.txt")) ? readFileSync(f("jira.txt"), "utf8") : null;
  const jira = jiraDoc ? { ...jiraDoc, text: jiraText } : null;
  const discussion = { text: existsSync(f("discussion.txt")) ? readFileSync(f("discussion.txt"), "utf8") : "" };
  const attach = () => {
    LOG = f("progress.log");
    writeFileSync(f("run.pid"), String(process.pid));
    // A stop requested for the earlier run is still in the file; a reopened run must not read it as its own.
    writeFileSync(f("control.jsonl"), "");
    startControl(f("control.jsonl"));
    process.on("SIGTERM", () => {
      requestStop("run");
      setTimeout(() => { progress("DONE stopped: terminated"); rm(f("run.pid"), { force: true }).finally(() => process.exit(0)); }, 4000);
    });
    setTraceFile(f("trace.jsonl"));
  };
  const clearDecision = async () => { for (const name of ["draft.json", "draft.original.json", "judge.json", "approval.json", "payload.json"]) await rm(f(name), { force: true }); };
  return { work, f, url: prUrl(num), head, effort, jira, discussion, attach, clearDecision };
}
const savedArchitecture = (doc) => doc && !doc.skipped && Array.isArray(doc.concerns) ? doc : null;

// Finishes a run that stopped after verify: failed or stopped verifiers run again, then draft and judge, or only
// draft and judge when every verdict held (the run was cut off during them). --from <stamp> first brings back a run
// a newer one archived, archiving that newer one.
async function resumeRun(num, from = null) {
  if (from) {
    const work = runDir(num);
    const other = await liveRun(work);
    if (other) throw new Error(`#${num} already has a review running (pid ${other}); stop it in the viewer or wait for it to finish`);
    // Checked before anything moves: a run of an older head is not worth bringing back.
    const header = headerLines(await readFile(join(work, "archive", String(from), "progress.log"), "utf8").catch(() => "")).meta;
    const was = HEADER.exec(header)?.[1];
    const { stdout } = await sh("gh", ["pr", "view", num, "--json", "headRefOid", "--jq", ".headRefOid"], { cwd: REPO });
    if (was && !stdout.trim().startsWith(was)) throw new Error(`#${num} has new commits since that run (${was} -> ${stdout.trim().slice(0, 10)}); start a new review instead`);
    // Also before anything moves: a run with nothing left to resume would otherwise replace the current one for nothing.
    await planIn(join(work, "archive", String(from)), FAILED_VERDICT);
    await restoreRun(work, from, { archived: ARCHIVED, archive: archivePreviousRun });
  }
  const { work, f, url, head, effort, jira, discussion, attach, clearDecision } = await reopenRun(num, "resume");
  const plan = await planIn(work, FAILED_VERDICT);
  const { findings, reuse, again } = plan;
  // The architecture pass is never run again on resume: its grounded result is reused as it is.
  const archOut = savedArchitecture(await readJSONFile(f("architecture.json")));
  await clearDecision();
  attach();
  emit({ kind: "resume", pr: num, again, ...(from ? { from } : {}) });
  progress(`resume${from ? ` of the run from ${from}` : ""}: ${plan.note}`);
  return decide({ num, url, head, work, effort, discussion, jira,
    dbOut: await readJSONFile(f("db.json")), reqOut: await readJSONFile(f("requirements.json")), archOut, findings, reuse });
}

// `review-relay architecture <pr>` runs the architecture pass on a run that skipped it, or where it failed or was
// stopped (the viewer's Run button). On the same head, and only before the draft was posted. When the run had
// already verified its findings, the draft and judge run again with the concerns, keeping every verdict.
async function architectureRun(num) {
  const { work, f, url, head, effort, jira, discussion, attach, clearDecision } = await reopenRun(num, "add the architecture pass to");
  const verified = await readJSONFile(f("verified.json"));
  attach();
  emit({ kind: "architecture_on_request", pr: num });
  progress(`architecture (run on request)`);
  const raw = await stage("architecture", architecturePrompt(url, head, f("architecture.json"), earlierConcerns((await archivedRuns(work)))), f("architecture.json"), { effort, maxTurns: 60 });
  const archOut = await groundArchitecture(raw, head, work, num);
  if (!Array.isArray(verified)) {
    progress("  the review never got past verify, so nothing is judged again; re-run or resume the review to use the concerns");
    return;
  }
  const failed = verified.filter(FAILED_VERDICT).length;
  if (failed) progress(`  ${failed} verifier(s) had failed or were stopped; they are verified again first`);
  await clearDecision();
  return decide({ num, url, head, work, effort, discussion, jira,
    dbOut: await readJSONFile(f("db.json")), reqOut: await readJSONFile(f("requirements.json")), archOut,
    findings: verified.map((v) => FAILED_VERDICT(v) ? (({ verdict, reasoning, ...rest }) => rest)(v) : v),
    reuse: (i) => FAILED_VERDICT(verified[i]) ? null : verified[i] });
}

// `review-relay plan <file>` runs the architecture pass on an implementation plan, before any code exists: the plan
// against the repository at --base (default HEAD). The verdict is computed from the grounded concerns (planReview):
// approve, approve-with-comments, changes-requested or needs-decision. Each plan has its own folder under plans/ (not
// runs/, whose ids are PR numbers), named by --id or by the plan file; a new round on the same plan replaces the last.
// Writes plan.md (the text that was reviewed), plan-review.json, progress.log, trace.jsonl and prompts.jsonl there.
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
async function planRun(file, args) {
  if (!file) throw new Error("usage: review-relay plan <file> [--base <ref>] [--id <name>] [--effort <e>] [--model <id>]");
  const opts = { base: "HEAD", id: null, effort: "high" };
  for (let i = 0; i < args.length; i++) {
    const [flag, value] = [args[i], args[i + 1]];
    if (!["--base", "--id", "--effort", "--model"].includes(flag)) throw new Error(`unknown flag ${flag}`);
    if (!value) throw new Error(`${flag} needs a value`);
    if (flag === "--model") MODEL = value; else opts[flag.slice(2)] = value;
    i++;
  }
  if (!EFFORTS.includes(opts.effort)) throw new Error(`--effort must be one of ${EFFORTS.join(", ")}`);
  const planFile = resolve(file);
  const planText = await readFile(planFile, "utf8").catch((e) => { throw new Error(`cannot read ${planFile}: ${e.message}`); });
  const id = opts.id ?? `${basename(planFile).replace(/\.[^.]*$/, "")}-${createHash("sha1").update(planFile).digest("hex").slice(0, 8)}`;
  if (!/^[\w.-]{1,80}$/.test(id) || /^\.+$/.test(id)) throw new Error(`--id may use letters, digits, ".", "_" and "-" only`);
  const base = (await sh("git", ["rev-parse", "--verify", `${opts.base}^{commit}`], { cwd: REPO })
    .catch(() => { throw new Error(`${opts.base} is not a commit in ${REPO}`); })).stdout.trim();
  const work = join(HOME_DIR, "plans", id);
  const f = (n) => join(work, n);
  await mkdir(work, { recursive: true });
  const running = Boolean(livePidSync(f("run.pid")));
  if (running) throw new Error(`a review of this plan is still running (${work})`);
  for (const n of ["plan-review.json", "prompts.jsonl"]) await rm(f(n), { force: true });
  await writeFile(f("plan.md"), planText);
  LOG = f("progress.log");
  writeFileSync(LOG, "");
  writeFileSync(f("trace.jsonl"), "");
  writeFileSync(f("control.jsonl"), "");
  writeFileSync(f("run.pid"), String(process.pid));
  startControl(f("control.jsonl"));
  setTraceFile(f("trace.jsonl"));
  emit({ kind: "run_start", plan: planFile, base, effort: opts.effort, model: MODEL, trigger: process.env.REVIEW_RELAY_TRIGGER || "cli" });
  progress(`#plan ${planFile}\n  ${REPO} · ${base.slice(0, 10)} · effort ${opts.effort} · ${MODEL}`);
  const raw = await stage("architecture", planArchitecturePrompt(f("plan.md"), base, f("plan-review.json")), f("plan-review.json"), { effort: opts.effort, maxTurns: 60 });
  const review = planReview(raw, { planText, atBase: (p) => objectExists(base, p) });
  await writeFile(f("plan-review.json"), JSON.stringify({ ...review, plan: planFile, base, raw }, null, 2));
  for (const d of review.dropped) progress(`  architecture: dropped "${d.title}" (${d.why})`);
  progress(`VERDICT: ${review.verdict} · fit ${review.fit} · ${review.concerns.length} concern(s)${review.concerns.length ? ` (${review.concerns.map((c) => c.severity).join(", ")})` : ""}`);
  console.log(`\n${review.verdict}${review.summary ? ` - ${review.summary}` : ""}`);
  for (const c of review.concerns) console.log(`\n[${c.severity}] ${c.title}\n  ${c.why}${c.alternative ? `\n  instead: ${c.alternative}` : ""}\n  refs: ${c.refs.join(", ")}`);
  console.log(`\n${f("plan-review.json")}`);
}

// `review-relay draft <pr>` writes the GitHub review a review-loop run skipped: from the run's verdicts and
// architecture concerns, on the same head. The judgement is kept as it is; only the approval text is redone.
async function draftRun(num) {
  const { work, f, url, head, effort, jira, attach } = await reopenRun(num, "draft");
  if (runProcess(effort)) throw new Error(`#${num} is a process run, which always drafts`);
  const verified = await readJSONFile(f("verified.json"));
  const judgement = await readJSONFile(f("judge.json"));
  if (!Array.isArray(verified) || !judgement) throw new Error(`#${num}'s run has no verdicts and judgement to draft from`);
  if (verified.some(FAILED_VERDICT)) throw new Error(`#${num} has failed or stopped verifiers; run review-relay resume ${num} instead`);
  const { kept, alreadyRaised } = splitVerdicts(verified);
  const archOut = savedArchitecture(await readJSONFile(f("architecture.json")));
  const archNotes = architectureNotes(archOut, verified);
  if (!needsDraft({ kept, archNotes })) throw new Error(`#${num} has nothing to draft: no finding survived verification`);
  for (const name of ["draft.json", "draft.original.json", "approval.json", "payload.json"]) await rm(f(name), { force: true });
  attach();
  progress("drafting (on request)");
  const checked = draftChecked({ jira, reqOut: await readJSONFile(f("requirements.json")), archOut, dbOut: await readJSONFile(f("db.json")) });
  const draft = tagDraftSources(await stage("draft", draftPrompt(url, head, kept, f("draft.json"), alreadyRaised, archNotes, checked), f("draft.json"), { effort }), kept);
  await writeFile(f("draft.json"), JSON.stringify(draft, null, 2));
  const approval = await stage("approval", approvalPrompt(url, judgement, draft, f("approval.json")), f("approval.json"), { effort: "low", maxTurns: 5 })
    .catch((e) => { progress(`  approval text failed (approve needs --body): ${e.message}`); return null; });
  if (jira?.issues?.length) {
    await flagQuotes({ dir: work, jira, progress, spots: [
      ["the draft", [draft.body, ...(draft.comments ?? []).map((c) => c.body)]],
      ["the approval text", [approval?.if_posted, approval?.if_not_posted]],
    ] });
  }
  console.log("\n" + "─".repeat(72) + "\n" + draft.body);
  for (const c of draft.comments ?? []) console.log(`\n── ${c.path}:${c.line} ──\n${c.body}`);
  console.log("─".repeat(72) + `\nTo post it:  review-relay post ${num}`);
}

// `review-relay lesson <pr>` builds only the pr-learn page for a PR that already has a run folder:
// the lesson step on its own, for when it was not asked for at the start. It appends to that
// run's progress.log and trace.jsonl, listens for a `lesson` stop in control.jsonl, and keeps its
// own lesson.pid so it never touches the review's run.pid.
async function lessonOnly(num) {
  const work = runDir(num);
  const f = (n) => join(work, n);
  const url = prUrl(num);
  if (!existsSync(f("progress.log"))) throw new Error(`#${num} has no run yet; start a review first`);
  LOG = f("progress.log");
  setTraceFile(f("trace.jsonl"));
  startControl(f("control.jsonl"));
  writeFileSync(f("lesson.pid"), String(process.pid));
  try {
    // Marks where the run itself ended, for wall time and the timeline. Skipped while the review
    // is still going: the marker would cut off the review stages that come after it.
    const reviewAlive = Boolean(livePidSync(f("run.pid")));
    if (!reviewAlive) emit({ kind: "lesson_on_request" });
    progress("lesson (built on request)");
    await stage("lesson", learnPrompt(url, f("lesson.json")), f("lesson.json"), { effort: "medium" });
    progress("  lesson page built");
  } catch (e) {
    progress(e instanceof StoppedError ? "  lesson stopped" : `  lesson failed: ${e.message}`);
    if (!(e instanceof StoppedError)) throw e;
  } finally {
    await rm(f("lesson.pid"), { force: true });
  }
}

const [verb, maybeNum, ...actArgs] = process.argv.slice(2);
const bodyFlag = actArgs.indexOf("--body");
const bodyOverride = bodyFlag >= 0 ? actArgs[bodyFlag + 1] : undefined;
if (bodyFlag >= 0 && !bodyOverride?.trim()) { console.error("--body needs the approval text"); process.exit(1); }
// `trace` is the history and live viewer: a local web page over the repository's runs. It only reads files.
// `runs-dir [<pr>]` prints where this repository's runs (or that PR's run) are, for hooks and other tools.
const entry = verb === "runs-dir"
  ? Promise.resolve().then(() => console.log(maybeNum ? runDir(maybeNum.match(/\d+/)?.[0] ?? maybeNum) : runsDir()))
  : verb === "trace"
  ? import("./trace-ui.mjs").then((m) => m.serve(process.argv.slice(3), runsDir()))
  : verb === "lesson"
  ? lessonOnly(maybeNum?.match(/\d+/)?.[0] ?? maybeNum)
  : verb === "resume"
  ? resumeRun(maybeNum?.match(/\d+/)?.[0] ?? maybeNum, actArgs.includes("--from") ? actArgs[actArgs.indexOf("--from") + 1] : null)
  : verb === "draft"
  ? draftRun(maybeNum?.match(/\d+/)?.[0] ?? maybeNum)
  : verb === "architecture"
  ? architectureRun(maybeNum?.match(/\d+/)?.[0] ?? maybeNum)
  : verb === "plan"
  ? planRun(maybeNum, actArgs)
  : ["post", "approve", "threads"].includes(verb)
    ? act(verb, maybeNum?.match(/\d+/)?.[0] ?? maybeNum, bodyOverride)
    : main();

// DONE is the last line of progress.log on every exit path, so a tailer always knows to stop.
const clearPid = () => (LOG ? rm(join(dirname(LOG), "run.pid"), { force: true }) : Promise.resolve());
entry.then(
  async () => { if (verb === "lesson") return; await pendingLesson; await pendingDb; await pendingLife; await pendingReq; await pendingArch; await clearPid(); if (LOG) progress("DONE ok"); },
  async (err) => {
    if (verb === "lesson") { console.error(err.message); process.exit(1); }
    await pendingLesson; await pendingDb; await pendingLife; await pendingReq; await pendingArch;
    await clearPid();
    if (err instanceof StoppedError) {
      progress(`DONE stopped: ${err.message}`);
      process.exit(0);
    }
    if (LOG) progress(`DONE failed: ${err.message}`);
    else console.error(`\n${err.message}`);
    process.exit(1);
  },
);
