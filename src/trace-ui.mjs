// `review-relay trace [pr] [--port 7878] [--no-open]`
// A local, read-only web viewer over runs/: the history of every PR the pipeline reviewed,
// and a live view of a run in progress. It binds to 127.0.0.1 and never writes anything.

import { createServer } from "node:http";
import { mkdir, readFile, readdir, realpath, stat, writeFile } from "node:fs/promises";
import { appendFileSync, closeSync, createReadStream, existsSync, openSync, statSync } from "node:fs";
import { execFile, spawn } from "node:child_process";
import { join, dirname, basename } from "node:path";
import { homedir } from "node:os";
import { createInbox } from "./inbox.mjs";
import { askRequest } from "./ask.mjs";
import { REPO, PAGES, slug, openPath, repoContext, repoDir, repoEnv, knownRepos, ownerEnv } from "./config.mjs";
import { postable } from "./sources.mjs";
import { processList, checkEffort, approveAllowed } from "./process.mjs";
import { DEFAULT_MODEL, STAGE_MODELS, loadModelConfig, modelChoices, allowedModel } from "./models.mjs";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { englishPage, otherPages } from "./lesson-lang.mjs";
import { pidAlive } from "./runpid.mjs";
import { headerLines } from "./progress-header.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const sh = promisify(execFile);
const dryRun = () => process.env.REVIEW_RELAY_DRY_RUN === "1";   // tests: never call GitHub
const ID = /^(\d+(?:-first)?)(?:@(\d{8}-\d{6}))?$/;

const readText = (p) => readFile(p, "utf8").catch(() => null);
const readJSON = async (p) => { const t = await readText(p); try { return t == null ? null : JSON.parse(t); } catch { return null; } };

function dirFor(runs, id) {
  const m = ID.exec(id ?? "");
  if (!m) return null;
  return m[2] ? join(runs, m[1], "archive", m[2]) : join(runs, m[1]);
}

// progress.log is the only record of runs made before tracing existed, so this reads what it
// prints: the header, one "<stage> ok (...)" line per finished stage, the judgement, DONE.
export function parseProgress(text) {
  const lines = (text ?? "").split("\n");
  const out = { title: null, meta: null, stages: [], judgement: null, done: null, cancelled: [] };
  const hdr = headerLines(text);
  const head = /^#(\d+) (.*)$/.exec(hdr.title);
  if (head) { out.pr = head[1]; out.title = head[2]; }
  const m2 = /^ {2}(.+?) · (\w{6,}) · effort ([\w-]+) · (.+)$/.exec(hdr.meta);
  if (m2) out.meta = { author: m2[1], head: m2[2], effort: m2[3], model: m2[4] };
  // What the run was started with, for the re-run dialog: auto is logged as the level it picked.
  if (out.meta) out.meta.asked = lines.some((l) => /^ {2}effort auto -> /.test(l)) ? "auto" : out.meta.effort;
  for (const l of lines) {
    let m;
    if ((m = /^ {2}(.+?) ok \((\d+)s, (\d+) turns, \$([\d.]+), (.*)\)$/.exec(l))) {
      out.stages.push({ name: m[1], ok: true, secs: +m[2], turns: +m[3], cost: +m[4], models: m[5].split("+") });
    } else if ((m = /^ {2}(.+?) STOPPED \((\d+)s\)$/.exec(l))) {
      out.stages.push({ name: m[1], ok: false, stopped: true, secs: +m[2], turns: 0, cost: 0, models: [] });
    } else if ((m = /^ {2}(\w+) cancelled \((.*)\)$/.exec(l))) {
      out.cancelled.push(m[1]);
    } else if ((m = /^ {2}(.+?) FAILED \((\d+)s\)$/.exec(l))) {
      out.stages.push({ name: m[1], ok: false, secs: +m[2], turns: 0, cost: 0, models: [] });
    } else if ((m = /^JUDGEMENT: (\S+) \(confidence: (\w+)\) · CI: (.*)$/.exec(l))) {
      out.judgement = { recommendation: m[1], confidence: m[2], ci: m[3] };
    } else if (l.startsWith("DONE")) out.done = l;
  }
  return out;
}

const stageKind = (name) => name.split(" ")[0];

// Old runs have no timestamps, only durations. Their wall time is estimated from the shape of
// the pipeline: review, then all verifiers in parallel, then draft and judge in parallel.
function estimateWall(stages) {
  const secs = (k) => stages.filter((s) => stageKind(s.name) === k).map((s) => s.secs);
  const mx = (a) => (a.length ? Math.max(...a) : 0);
  return mx(secs("review")) + mx(secs("verify")) + Math.max(mx(secs("draft")), mx(secs("judge")));
}

async function loadTrace(dir) {
  const text = await readText(join(dir, "trace.jsonl"));
  if (!text) return [];
  const events = [];
  for (const l of text.split("\n")) { if (l) try { events.push(JSON.parse(l)); } catch { /* partial last line */ } }
  return events;
}

async function livePidFile(dir, name) {
  const n = parseInt((await readText(join(dir, name))) ?? "", 10);
  return Number.isFinite(n) ? n : null;
}
const livePid = (dir) => livePidFile(dir, "run.pid");

// What a run is: a live process wins over the log (a resumed or reopened run appends to a log that already ends in
// DONE). An archived run is never running: its run.pid is not archived, and a newer run replaced it, so one without
// DONE was cut off. A current run with a pid file is incomplete once the process is gone; one without the file (made
// before stop control existed) falls back to "its log changed in the last 10 minutes".
export function runStatus({ alive = false, done = null, pid = null, fresh = false, archived = false }) {
  if (alive) return "running";
  if (done) return done.startsWith("DONE ok") ? "done" : done.startsWith("DONE stopped") ? "stopped" : "failed";
  if (archived) return "interrupted";
  return pid != null || !fresh ? "incomplete" : "running";
}

async function summarize(runs, id) {
  const dir = dirFor(runs, id);
  if (!dir || !existsSync(dir)) return null;
  const prog = parseProgress(await readText(join(dir, "progress.log")));
  const logStat = await stat(join(dir, "progress.log")).catch(() => null);
  const verified = (await readJSON(join(dir, "verified.json"))) ?? [];
  const findings = (await readJSON(join(dir, "findings.json")))?.findings ?? [];
  const judge = await readJSON(join(dir, "judge.json"));
  const trace = await loadTrace(dir);
  const verdicts = {};
  for (const v of verified) verdicts[v.verdict] = (verdicts[v.verdict] ?? 0) + 1;
  // A lesson built on request can be days after the run; the run's own time stops at the marker.
  const cut = trace.findIndex((e) => e.kind === "lesson_on_request");
  const ownTrace = cut >= 0 ? trace.slice(0, cut) : trace;
  const first = ownTrace[0]?.t, last = ownTrace.at(-1)?.t;
  const fresh = logStat && Date.now() - logStat.mtimeMs < 10 * 60_000;
  const pid = await livePid(dir);
  const alive = pidAlive(pid);
  const status = runStatus({ alive, done: prog.done, pid, fresh, archived: Boolean(ID.exec(id)[2]) });
  const pr = ID.exec(id)[1];
  return {
    id, pr, archived: Boolean(ID.exec(id)[2]),
    title: prog.title ?? `#${pr}`, meta: prog.meta, status,
    when: first ?? logStat?.mtimeMs ?? 0,
    cost: prog.stages.reduce((a, s) => a + s.cost, 0),
    wallSecs: first && last && status !== "running" ? Math.round((last - first) / 1000) : estimateWall(prog.stages),
    wallExact: Boolean(first && last),
    stages: prog.stages, findings: findings.length, verdicts,
    recommendation: judge?.recommendation ?? prog.judgement?.recommendation ?? null,
    posted: existsSync(join(dir, "payload.json")),
    traced: trace.length > 0,
    canStop: alive && !ID.exec(id)[2],
    lessonRunning: pidAlive(await livePidFile(dir, "lesson.pid")) && !ID.exec(id)[2],
    cancelled: prog.cancelled,
    reviewDone: Boolean(prog.judgement),
    risk: judge?.risk?.level ?? null,
    // How the review was started: "hook" (the review loop), "viewer" (Start review in this page), or "cli".
    trigger: trace.find((e) => e.kind === "run_start")?.trigger ?? null,
    // A --stack run: the PRs below this one that were reviewed with it, bottom first.
    stack: trace.find((e) => e.kind === "run_start")?.stack ?? null,
    lessonBuilt: Boolean(await lessonOf(dir)),
  };
}

async function listRuns(runs) {
  const out = [];
  for (const e of await readdir(runs, { withFileTypes: true }).catch(() => [])) {
    if (!e.isDirectory() || !ID.test(e.name)) continue;
    const s = await summarize(runs, e.name);
    if (s && (s.stages.length || s.traced)) out.push(s);
    for (const a of await readdir(join(runs, e.name, "archive")).catch(() => [])) {
      const sa = await summarize(runs, `${e.name}@${a}`);
      if (sa) { const when = /^(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)$/.exec(a); if (!sa.when && when) sa.when = +new Date(+when[1], +when[2] - 1, +when[3], +when[4], +when[5], +when[6]); out.push(sa); }
    }
  }
  return out.sort((a, b) => b.when - a.when);
}

// The pr-learn page a run produced. lesson.json holds its path; the viewer serves it from the
// pages directory (only .html files there) so the page can be shown inside the run view.
async function lessonOf(dir) {
  const l = await readJSON(join(dir, "lesson.json"));
  if (!l?.page) return null;
  const en = englishPage(l.page);
  if (!existsSync(join(PAGES, en))) return null;
  let files = [];
  try { files = await readdir(PAGES); } catch { files = []; }
  return { en, others: otherPages(en, files), brief: l.brief ?? null };
}

// Same rule as review-relay approve: with a draft, the judge's reasoning may name findings that were
// never posted, so the text comes from approval.json, picked by whether the draft went out.
async function approvalText(dir) {
  const [judge, draft, approval, posted] = await Promise.all(
    ["judge.json", "draft.json", "approval.json", "posted.json"].map((n) => readJSON(join(dir, n))));
  if (!draft) return judge?.reasoning ?? null;
  if (!approval) return null;
  return posted ? approval.if_posted : approval.if_not_posted;
}

async function runDetail(runs, id) {
  const summary = await summarize(runs, id);
  if (!summary) return null;
  const dir = dirFor(runs, id);
  return {
    summary,
    findings: (await readJSON(join(dir, "verified.json"))) ?? (await readJSON(join(dir, "findings.json")))?.findings ?? [],
    judge: await readJSON(join(dir, "judge.json")),
    draft: await readJSON(join(dir, "draft.json")),
    discussion: await readText(join(dir, "discussion.txt")),
    jira: await readJSON(join(dir, "jira.json")),
    requirements: await readJSON(join(dir, "requirements.json")),
    db: await readJSON(join(dir, "db.json")),
    architecture: await readJSON(join(dir, "architecture.json")),
    checklist: await readJSON(join(dir, "checklist.json")),
    fixCheck: await readJSON(join(dir, "fix-check.json")),
    lesson: await lessonOf(dir),
    posted: await readJSON(join(dir, "posted.json")),
    approved: await readJSON(join(dir, "approved.json")),
    approvalText: await approvalText(dir),
    progress: await readText(join(dir, "progress.log")),
    trace: (await loadTrace(dir)).slice(0, 30000),
  };
}

// Live tail: send what is already in the file, then whatever is appended. Polling keeps this
// simple and works the same for a run that has not created its files yet.
function tail(res, runs, id) {
  const dir = dirFor(runs, id);
  if (!dir) return res.writeHead(404).end();
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
  // Every stream starts from the top of the files, also when the browser reconnects after a viewer restart,
  // so the page is told to drop what it has first.
  res.write("event: reset\ndata: {}\n\n");
  const offsets = { progress: 0, trace: 0 };
  const files = { progress: join(dir, "progress.log"), trace: join(dir, "trace.jsonl") };
  const carry = { progress: "", trace: "" };
  const tick = async () => {
    for (const k of Object.keys(files)) {
      let size = 0;
      try { size = statSync(files[k]).size; } catch { continue; }
      if (size < offsets[k]) { offsets[k] = 0; carry[k] = ""; }   // a re-run truncated the file
      if (size === offsets[k]) continue;
      const chunk = await new Promise((ok) => {
        const parts = [];
        createReadStream(files[k], { start: offsets[k], end: size - 1 }).on("data", (d) => parts.push(d)).on("end", () => ok(Buffer.concat(parts).toString("utf8"))).on("error", () => ok(""));
      });
      offsets[k] = size;
      const lines = (carry[k] + chunk).split("\n");
      carry[k] = lines.pop() ?? "";
      for (const line of lines) if (line) res.write(`event: ${k}\ndata: ${line}\n\n`);
    }
  };
  const timer = setInterval(() => tick().catch(() => {}), 600);
  const ping = setInterval(() => res.write(": ping\n\n"), 15000);
  res.on("close", () => { clearInterval(timer); clearInterval(ping); });
  tick().catch(() => {});
}

// Ask a running review to stop. This is the one place the viewer writes: a line appended to the
// run's control.jsonl, which the pipeline polls. A cross-site page must not be able to call it,
// so the request needs a header a browser will not send cross-origin without a preflight, and
// its Origin (when it has one) has to be this server.
// Every endpoint that changes anything goes through here. A cross-site page must not be able to
// call them, so the request needs a header a browser will not send cross-origin without a
// preflight, its Origin (when it has one) has to be this server, and the Host has to be loopback
// (which also blocks DNS rebinding).
function allowed(req) {
  const origin = req.headers.origin;
  if (req.headers["x-review-relay"] !== "1") return false;
  if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host ?? "")) return false;
  if (origin) { try { if (new URL(origin).host !== req.headers.host) return false; } catch { return false; } }
  return true;
}
async function readBody(req, limit = 1_000_000) {
  let body = "";
  for await (const chunk of req) { body += chunk; if (body.length > limit) throw Object.assign(new Error("too large"), { code: 413 }); }
  return JSON.parse(body);
}

async function stopRequest(req, res, runs, json) {
  if (!allowed(req)) return json(res, 403, { error: "forbidden" });
  let ask;
  try { ask = await readBody(req, 4096); } catch { return json(res, 400, { error: "bad request" }); }
  const m = /^(\d+)$/.exec(ask.id ?? "");
  const target = ask.target;
  if (!m || typeof target !== "string" || !(target === "run" || /^[\w .\/\-@]{1,300}$/.test(target))) {
    return json(res, 400, { error: "bad request" });
  }
  const dir = dirFor(runs, m[1]);
  const pid = await livePid(dir);
  const lessonAlive = target === "lesson" && pidAlive(await livePidFile(dir, "lesson.pid"));
  if (!pidAlive(pid) && !lessonAlive) return json(res, 409, { error: "that review is not running" });
  appendFileSync(join(dir, "control.jsonl"), JSON.stringify({ target, t: Date.now() }) + "\n");
  if (target === "run" && pidAlive(pid)) {
    // Cooperative first. If the process has not finished 15 seconds later, ask it to terminate;
    // it handles SIGTERM by stopping cleanly and writing the DONE line.
    setTimeout(async () => {
      const p = await livePid(dir);
      if (pidAlive(p) && p === pid) { try { process.kill(pid, "SIGTERM"); } catch { /* gone */ } }
    }, 15000).unref();
  }
  return json(res, 200, { ok: true });
}

// ---- editing the draft, posting it, approving -----------------------------------------------
// The review's own gates, moved into the page: nothing here runs without an explicit click, and
// each action is refused when the PR has moved on since the review, when it already happened,
// or (for approval) when the judge said wait and the request does not say "override".
async function prNow(num, runHead) {
  if (dryRun()) return { headRefOid: process.env.REVIEW_RELAY_DRY_HEAD ?? runHead ?? "dryrun", state: "OPEN", url: `https://github.com/${slug()}/pull/${num}` };
  const { stdout } = await sh("gh", ["pr", "view", String(num), "--json", "headRefOid,state,url"], { cwd: repoDir(), env: { ...process.env, ...repoEnv() } });
  return JSON.parse(stdout);
}

async function runForAction(runs, id) {
  if (!/^\d+$/.test(id ?? "")) return { err: [400, "bad request"] };
  const dir = dirFor(runs, id);
  const summary = await summarize(runs, id);
  if (!summary) return { err: [404, "no such run"] };
  // Once the judge has spoken only the lesson can still be running, and it feeds nothing the draft needs.
  if (summary.status === "running" && !summary.reviewDone) return { err: [409, "that review is still running"] };
  return { dir, summary };
}

const isLine = (n) => Number.isInteger(n) && n > 0;

async function saveDraft(req, res, runs, json) {
  if (!allowed(req)) return json(res, 403, { error: "forbidden" });
  let ask; try { ask = await readBody(req); } catch (e) { return json(res, e.code === 413 ? 413 : 400, { error: "bad request" }); }
  const r = await runForAction(runs, ask.id); if (r.err) return json(res, ...r.err);
  if (await readJSON(join(r.dir, "posted.json"))) return json(res, 409, { error: "this review was already posted; it can no longer be edited" });
  const original = (await readJSON(join(r.dir, "draft.original.json"))) ?? (await readJSON(join(r.dir, "draft.json")));
  if (!original) return json(res, 409, { error: "this run has no draft" });
  const d = ask.draft;
  if (!d || typeof d.body !== "string" || d.body.length > 60000 || !Array.isArray(d.comments) || d.comments.length > 100) {
    return json(res, 400, { error: "bad draft" });
  }
  // Text can be edited and comments removed. An anchor (path and line) can not be invented here:
  // GitHub rejects the whole review when one is not in the diff.
  const anchors = new Set((original.comments ?? []).map((c) => `${c.path}:${c.line}`));
  for (const c of d.comments) {
    if (typeof c.path !== "string" || !isLine(c.line) || typeof c.body !== "string" || !c.body.trim() || c.body.length > 60000 || !anchors.has(`${c.path}:${c.line}`)) {
      return json(res, 400, { error: `bad comment at ${c.path}:${c.line}` });
    }
  }
  if (!existsSync(join(r.dir, "draft.original.json"))) await writeFile(join(r.dir, "draft.original.json"), JSON.stringify(original, null, 2));
  const tags = new Map((original.comments ?? []).map((c) => [`${c.path}:${c.line}`, { findings: c.findings, sources: c.sources, severity: c.severity, importance: c.importance }]));
  const saved = { ...original, body: d.body, comments: d.comments.map((c) => ({ path: c.path, line: c.line, side: c.side ?? "RIGHT", body: c.body, ...tags.get(`${c.path}:${c.line}`) })) };
  await writeFile(join(r.dir, "draft.json"), JSON.stringify(saved, null, 2));
  return json(res, 200, { ok: true });
}

async function actOnPR(kind, req, res, runs, json) {
  if (!allowed(req)) return json(res, 403, { error: "forbidden" });
  let ask; try { ask = await readBody(req); } catch (e) { return json(res, e.code === 413 ? 413 : 400, { error: "bad request" }); }
  if (ask.confirm !== kind) return json(res, 400, { error: "missing confirmation" });
  const r = await runForAction(runs, ask.id); if (r.err) return json(res, ...r.err);
  if (kind === "approve" && !approveAllowed(r.summary.meta?.effort)) {
    return json(res, 409, { error: `This run used the ${r.summary.meta.effort} process, which never approves: post the review comment instead.` });
  }
  const file = join(r.dir, kind === "post" ? "posted.json" : "approved.json");
  const prior = await readJSON(file);
  if (prior) return json(res, 409, { error: `already ${kind === "post" ? "posted" : "approved"} from this run`, url: prior.url });

  const now = await prNow(ask.id, r.summary.meta?.head);
  if (now.state !== "OPEN") return json(res, 409, { error: `the PR is ${now.state.toLowerCase()}` });
  const head = r.summary.meta?.head;
  if (head && !now.headRefOid.startsWith(head) && !ask.force) {
    return json(res, 409, { stale: true, error: `The PR has new commits: this review was of ${head}, the PR is now at ${now.headRefOid.slice(0, 10)}. Line comments may point at the wrong lines. Re-run the review, or confirm to go ahead anyway.` });
  }

  if (kind === "post") {
    const draft = await readJSON(join(r.dir, "draft.json"));
    if (!draft) return json(res, 409, { error: "this run has no draft" });
    const payload = { body: draft.body, event: "COMMENT", comments: (draft.comments ?? []).map(postable) };
    if (dryRun()) return json(res, 200, { dryRun: true, payload });
    await writeFile(join(r.dir, "payload.json"), JSON.stringify(payload));
    try {
      const { stdout } = await sh("gh", ["api", `repos/${slug()}/pulls/${ask.id}/reviews`, "--method", "POST", "--input", join(r.dir, "payload.json"), "--jq", ".html_url"], { cwd: repoDir(), env: { ...process.env, ...repoEnv() } });
      const url = stdout.trim();
      await writeFile(file, JSON.stringify({ url, t: Date.now(), comments: payload.comments.length }));
      reactOnSlack(ask.id, "comment");
      return json(res, 200, { ok: true, url });
    } catch (e) { return json(res, 502, { error: `GitHub refused it: ${String(e.stderr || e.message).slice(0, 600)}` }); }
  }

  const judge = await readJSON(join(r.dir, "judge.json"));
  const text = typeof ask.body === "string" && ask.body.trim() ? ask.body : await approvalText(r.dir);
  if (!text || text.length > 60000) return json(res, 400, { error: "no approval text" });
  if (judge?.recommendation === "wait" && !ask.override) {
    return json(res, 409, { needsOverride: true, error: "The judge's call was wait. Approve anyway?" });
  }
  if (dryRun()) return json(res, 200, { dryRun: true, body: text });
  try {
    await sh("gh", ["pr", "review", String(ask.id), "--approve", "--body", text], { cwd: repoDir(), env: { ...process.env, ...repoEnv() } });
    await writeFile(file, JSON.stringify({ url: now.url, t: Date.now(), body: text }));
    reactOnSlack(ask.id, "approve");
    return json(res, 200, { ok: true, url: now.url });
  } catch (e) { return json(res, 502, { error: `GitHub refused it: ${String(e.stderr || e.message).slice(0, 600)}` }); }
}

// A detached process that dies in its first moments (bad import, no gh login) would otherwise be
// reported as started. Wait a moment and, if it already exited, return what it printed.
async function diedEarly(child, logFile) {
  let code = null;
  child.on("exit", (c) => { code = c ?? -1; });
  await new Promise((r) => setTimeout(r, 1500));
  if (code === null) return null;
  const out = ((await readText(logFile)) ?? "").trim().split("\n").slice(-4).join(" ").slice(0, 400);
  return `it stopped right after starting (exit ${code})${out ? `: ${out}` : ""}`;
}

// ---- starting a review from the page -----------------------------------------------------------
// Runs the same command as a terminal would, detached, with no TTY: so it stops after drafting
// and posts nothing, exactly like a run started by the /review-relay skill. Posting and approving
// stay behind the buttons on the finished run.
// Verifies again the findings whose verifier failed or was stopped, on the same run (`review-relay resume`).
async function startResume(req, res, runs, json) {
  if (!allowed(req)) return json(res, 403, { error: "forbidden" });
  let ask; try { ask = await readBody(req, 1024); } catch { return json(res, 400, { error: "bad request" }); }
  const num = /^\d{1,7}$/.test(String(ask.pr ?? "")) ? String(ask.pr) : null;
  if (!num) return json(res, 400, { error: "bad PR number" });
  const dir = dirFor(runs, num);
  if (!dir || !existsSync(join(dir, "progress.log"))) return json(res, 404, { error: `#${num} has no run` });
  if (pidAlive(await livePid(dir))) return json(res, 409, { error: `PR #${num} already has a review running.`, id: num });
  // from: an archived run to bring back as the current one and finish.
  const from = ask.from == null ? null : String(ask.from);
  if (from && (!/^\d{8}-\d{6}$/.test(from) || !existsSync(join(dir, "archive", from)))) return json(res, 404, { error: `#${num} has no archived run ${from}` });
  const argv = [process.env.REVIEW_RELAY_SCRIPT ?? join(HERE, "review-relay.mjs"), "resume", num, ...(from ? ["--from", from] : [])];
  if (dryRun()) return json(res, 200, { dryRun: true, argv: argv.slice(1), id: num });
  const out = openSync(join(dir, "last-output.log"), "w");
  const child = spawn(process.execPath, argv, { cwd: repoDir(), detached: true, stdio: ["ignore", out, out], env: { ...process.env, ...repoEnv(), REVIEW_RELAY_REPO: repoDir(), REVIEW_RELAY_TRIGGER: "viewer" } });
  child.unref();
  closeSync(out);
  child.on("error", () => {});
  const died = await diedEarly(child, join(dir, "last-output.log"));
  if (died) return json(res, 500, { error: `The resume ${died}` });
  return json(res, 200, { ok: true, id: num });
}

// The architecture pass on a run that skipped it, or where it failed or was stopped: `review-relay architecture <n>`.
async function startArchitecture(req, res, runs, json) {
  if (!allowed(req)) return json(res, 403, { error: "forbidden" });
  let ask; try { ask = await readBody(req, 1024); } catch { return json(res, 400, { error: "bad request" }); }
  const num = /^\d{1,7}$/.test(String(ask.pr ?? "")) ? String(ask.pr) : null;
  if (!num) return json(res, 400, { error: "bad PR number" });
  const dir = dirFor(runs, num);
  if (!dir || !existsSync(join(dir, "progress.log"))) return json(res, 404, { error: `#${num} has no run` });
  if (pidAlive(await livePid(dir))) return json(res, 409, { error: `PR #${num} already has a review running.`, id: num });
  const argv = [process.env.REVIEW_RELAY_SCRIPT ?? join(HERE, "review-relay.mjs"), "architecture", num];
  if (dryRun()) return json(res, 200, { dryRun: true, argv: argv.slice(1), id: num });
  const out = openSync(join(dir, "last-output.log"), "w");
  const child = spawn(process.execPath, argv, { cwd: repoDir(), detached: true, stdio: ["ignore", out, out], env: { ...process.env, ...repoEnv(), REVIEW_RELAY_REPO: repoDir(), REVIEW_RELAY_TRIGGER: "viewer" } });
  child.unref();
  closeSync(out);
  child.on("error", () => {});
  const died = await diedEarly(child, join(dir, "last-output.log"));
  if (died) return json(res, 500, { error: `The architecture pass ${died}` });
  return json(res, 200, { ok: true, id: num });
}

async function startReview(req, res, runs, json) {
  if (!allowed(req)) return json(res, 403, { error: "forbidden" });
  let ask; try { ask = await readBody(req, 4096); } catch { return json(res, 400, { error: "bad request" }); }
  const raw = String(ask.pr ?? "").trim();
  const m = /^(\d{1,7})$/.exec(raw) ?? new RegExp(`^https://github\\.com/${slug()}/pull/(\\d{1,7})(?:[/?#].*)?$`).exec(raw);
  if (!m) return json(res, 400, { error: `Give a PR number, or a link like https://github.com/${slug()}/pull/123.` });
  const num = m[1];
  const effort = ask.effort ?? "auto";
  try { checkEffort(effort); } catch (e) { return json(res, 400, { error: e.message }); }
  const picked = allowedModel(ask.model, loadModelConfig());
  if (!picked) return json(res, 400, { error: `model must be one of ${modelChoices(loadModelConfig()).map((x) => x.id).join(", ")}` });
  const model = picked === DEFAULT_MODEL ? "" : picked;

  const dir = dirFor(runs, num);
  if (pidAlive(await livePid(dir))) return json(res, 409, { error: `PR #${num} already has a review running.`, id: num });

  const argv = [process.env.REVIEW_RELAY_SCRIPT ?? join(HERE, "review-relay.mjs"), num, "--effort", effort];
  if (ask.learn) argv.push("--learn");
  if (ask.stack) argv.push("--stack");
  if (ask.full) argv.push("--full");
  if (model) argv.push("--model", model);
  if (dryRun()) return json(res, 200, { dryRun: true, argv: argv.slice(1), id: num });

  await mkdir(dir, { recursive: true });
  const out = openSync(join(dir, "last-output.log"), "w");
  const child = spawn(process.execPath, argv, { cwd: repoDir(), detached: true, stdio: ["ignore", out, out], env: { ...process.env, ...repoEnv(), REVIEW_RELAY_REPO: repoDir(), REVIEW_RELAY_TRIGGER: "viewer" } });
  child.unref();
  closeSync(out);
  child.on("error", () => {});
  const died = await diedEarly(child, join(dir, "last-output.log"));
  if (died) return json(res, 500, { error: `The review ${died}` });
  reactOnSlack(num, "start");
  return json(res, 200, { ok: true, id: num });
}

// Build the pr-learn page for a PR that already has a run, without re-running the review.
// Set by serve(): the inbox, so the three buttons can react on the Slack message that asked for the review.
let inboxRef = null;
const reactOnSlack = (pr, kind) => { if (!inboxRef) return; inboxRef.invalidate(pr); inboxRef.react(pr, kind).catch(() => {}); };

// "https://github.com/owner/name" from whatever a remote URL looks like (https with or without
// credentials, git@github.com:owner/name.git, ssh://git@github.com/owner/name). Anything that is not a
// plain github.com repository gives null, and credentials are never carried over.
export function githubRepoUrl(raw) {
  const t = String(raw ?? "").trim();
  const m = /^(?:https?:\/\/(?:[^/@\s]+@)?|ssh:\/\/(?:[^/@\s]+@)?|git@)github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(t);
  return m ? `https://github.com/${m[1]}/${m[2]}` : null;
}

// Shown in the page footer: name, version and author from package.json, and the repository link from
// where this copy was cloned (its git "origin"), so each copy points at its own source. A copy
// without a git remote (a ZIP download) falls back to package.json, then to the defaults.
export async function aboutInfo() {
  const info = { name: "review-relay", version: null, author: "ChangYang Zhang", url: "https://github.com/changyangzhang/review-relay", license: "MIT", source: "default" };
  const root = join(HERE, "..");
  for (const p of [join(root, "package.json"), join(HERE, "package.json")]) {
    const pkg = await readJSON(p);
    if (pkg?.name !== "review-relay") continue;
    info.version = pkg.version ?? null;
    const a = typeof pkg.author === "string" ? pkg.author : pkg.author?.name;
    if (a) info.author = a.replace(/\s*<.*$/, "");
    const u = githubRepoUrl(pkg.homepage?.replace(/#readme$/, "") || pkg.repository?.url?.replace(/^git\+/, ""));
    if (u) { info.url = u; info.source = "package.json"; }
    if (pkg.license) info.license = pkg.license;
    break;
  }
  try {
    const top = (await sh("git", ["-C", root, "rev-parse", "--show-toplevel"])).stdout.trim();
    if (await realpath(top) === await realpath(root)) {
      const origin = githubRepoUrl((await sh("git", ["-C", root, "config", "--get", "remote.origin.url"])).stdout);
      if (origin) { info.url = origin; info.source = "git origin"; }
    }
  } catch { /* not a git checkout, or no origin */ }
  info.repo = info.url.replace("https://github.com/", "");
  return info;
}

async function startLesson(req, res, runs, json) {
  if (!allowed(req)) return json(res, 403, { error: "forbidden" });
  let ask; try { ask = await readBody(req, 1024); } catch { return json(res, 400, { error: "bad request" }); }
  if (!/^\d{1,7}$/.test(String(ask.pr ?? ""))) return json(res, 400, { error: "bad request" });
  const num = String(ask.pr), dir = dirFor(runs, num);
  if (!existsSync(join(dir, "progress.log"))) return json(res, 404, { error: `#${num} has no run yet` });
  if (pidAlive(await livePidFile(dir, "lesson.pid"))) return json(res, 409, { error: "the lesson is already being built" });
  // A review started with --learn is already building one.
  const log = (await readText(join(dir, "progress.log"))) ?? "";
  const started = (log.match(/^ {2}lesson started$/gm) ?? []).length;
  const ended = (log.match(/^ {2}lesson (ok|FAILED|STOPPED)\b/gm) ?? []).length;
  if (pidAlive(await livePid(dir)) && started > ended) return json(res, 409, { error: "the review is already building the lesson" });
  const argv = [process.env.REVIEW_RELAY_SCRIPT ?? join(HERE, "review-relay.mjs"), "lesson", num];
  if (dryRun()) return json(res, 200, { dryRun: true, argv: argv.slice(1) });
  const out = openSync(join(dir, "lesson-output.log"), "w");
  const child = spawn(process.execPath, argv, { cwd: repoDir(), detached: true, stdio: ["ignore", out, out], env: { ...process.env, ...repoEnv(), REVIEW_RELAY_REPO: repoDir() } });
  child.unref(); closeSync(out); child.on("error", () => {});
  const died = await diedEarly(child, join(dir, "lesson-output.log"));
  if (died) return json(res, 500, { error: `The lesson ${died}` });
  return json(res, 200, { ok: true });
}

// The repository a request is about: ?repo=owner/name from the page's picker, else this process's own.
export function pickRepo(want, repos, own) {
  const r = (want && repos.find((x) => x.slug.toLowerCase() === String(want).toLowerCase())) || repos.find((x) => x.slug === own.slug) || own;
  return { ...r, env: r.slug === own.slug ? {} : ownerEnv(r.slug) };
}

export async function serve(args, ownRuns) {
  let port = 7878, open = true, focus = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--port") port = +args[++i];
    else if (args[i] === "--no-open") open = false;
    else if (/^\d+$/.test(args[i]) || /\/pull\/(\d+)/.test(args[i])) focus = args[i].match(/\d+$/)?.[0] ?? args[i].match(/\/pull\/(\d+)/)[1];
  }
  // Read per request, so editing the page needs no restart.
  const own = { slug: slug(), path: REPO, runs: ownRuns };
  const inbox = createInbox(ownRuns, async (pr) => {
    const s = await summarize(ownRuns, pr);
    return s ? { status: s.status, recommendation: s.recommendation, when: s.when, findings: s.findings, verdicts: s.verdicts } : null;
  });
  const loadPage = () => readFile(join(HERE, "trace-ui.html"), "utf8");
  const json = (res, code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };

  inboxRef = inbox;
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    const repos = knownRepos({ current: own }), ctx = pickRepo(url.searchParams.get("repo"), repos, own);
    return repoContext.run(ctx, () => handle(req, res, url, ctx, repos));
  });
  async function handle(req, res, url, ctx, repos) {
    const runs = ctx.runs;
    try {
      if (url.pathname === "/") { res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); return res.end(await loadPage()); }
      if (req.method === "POST") {
        if (!ctx.path && !url.pathname.startsWith("/api/inbox")) return json(res, 409, { error: `No checkout of ${ctx.slug} is known yet: review one of its PRs from its checkout once.` });
        if (url.pathname === "/api/stop") return await stopRequest(req, res, runs, json);
        if (url.pathname === "/api/inbox/poll") {
          if (!allowed(req)) return json(res, 403, { error: "forbidden" });
          inbox.poll();                       // runs in the background; the page polls /api/inbox
          return json(res, 200, { started: true });
        }
        if (url.pathname === "/api/inbox/dismiss") {
          if (!allowed(req)) return json(res, 403, { error: "forbidden" });
          let a; try { a = await readBody(req, 1024); } catch { return json(res, 400, { error: "bad request" }); }
          if (!Number.isInteger(a.pr) || a.pr < 1) return json(res, 400, { error: "bad request" });
          await inbox.dismiss(a.pr);
          return json(res, 200, { ok: true });
        }
        if (url.pathname === "/api/ask") return await askRequest(req, res, { allowed, readBody, json, dirFor, runs });
        if (url.pathname === "/api/lesson") return await startLesson(req, res, runs, json);
        if (url.pathname === "/api/start") return await startReview(req, res, runs, json);
        if (url.pathname === "/api/resume") return await startResume(req, res, runs, json);
        if (url.pathname === "/api/architecture") return await startArchitecture(req, res, runs, json);
        if (url.pathname === "/api/draft") return await saveDraft(req, res, runs, json);
        if (url.pathname === "/api/post") return await actOnPR("post", req, res, runs, json);
        if (url.pathname === "/api/approve") return await actOnPR("approve", req, res, runs, json);
      }
      if (url.pathname === "/api/prhead") {
        const n = url.searchParams.get("id") ?? "";
        if (!/^\d{1,7}$/.test(n)) return json(res, 400, { error: "bad request" });
        try { const now = await prNow(n, null); return json(res, 200, { head: now.headRefOid, state: now.state }); }
        catch { return json(res, 200, { head: null, state: null }); }
      }
      if (url.pathname === "/api/about") return json(res, 200, await aboutInfo());
      if (url.pathname === "/api/config") return json(res, 200, { slug: slug(), own: own.slug, repos: repos.map((r) => ({ slug: r.slug, actions: Boolean(r.path) })) });
      if (url.pathname === "/api/processes") return json(res, 200, processList());
      if (url.pathname === "/api/models") {
        const cfg = loadModelConfig();
        return json(res, 200, { default: DEFAULT_MODEL, models: modelChoices(cfg), stages: { ...STAGE_MODELS, ...cfg.stages } });
      }
      if (url.pathname === "/api/reactions") {
        const n = url.searchParams.get("id") ?? "";
        if (!/^\d{1,7}$/.test(n)) return json(res, 400, { error: "bad request" });
        return json(res, 200, inbox.reactionStatus(n));
      }
      if (url.pathname === "/api/inbox") return json(res, 200, await inbox.rows());
      if (url.pathname === "/api/runs") return json(res, 200, await listRuns(runs));
      if (url.pathname === "/api/run") {
        const d = await runDetail(runs, url.searchParams.get("id"));
        return d ? json(res, 200, d) : json(res, 404, { error: "no such run" });
      }
      const lp = /^\/lesson\/([\w.-]+\.html)$/.exec(url.pathname);
      if (lp) {
        let body = await readText(join(PAGES, lp[1]));
        if (body == null) return res.writeHead(404).end("no such page");
        // Embedded in the run view (?embed=1) the page must not carry its own chat box: it sits in a
        // sandboxed frame where it cannot reach the viewer, and the viewer has a chat of its own.
        if (url.searchParams.get("embed") === "1") {
          body = body.replace(/<script id="ask-claude">[\s\S]*?<\/script>/, "")
            .replace(/<script>\s*\(function\(\)\{\s*if \(!\/\^\(127[\s\S]*?<\/script>/, "");   // pages built before the id
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        return res.end(body);
      }
      if (url.pathname === "/api/stream") return tail(res, runs, url.searchParams.get("id"));
      res.writeHead(404).end("not found");
    } catch (e) { json(res, 500, { error: String(e?.message ?? e) }); }
  }

  for (let p = port; p < port + 10; p++) {
    const ok = await new Promise((resolve) => {
      server.once("error", () => resolve(false));
      server.listen(p, "127.0.0.1", () => resolve(true));
    });
    if (ok) {
      const target = `http://127.0.0.1:${p}/${focus ? `#${focus}` : ""}`;
      console.log(`review-relay trace  ${target}   (Ctrl-C to stop; runs read from ${ownRuns}, other repositories from the page's picker)`);
      if (open) openPath(target);
      return new Promise(() => {});
    }
  }
  throw new Error(`no free port in ${port}-${port + 9}`);
}
