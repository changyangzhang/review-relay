// POST /api/ask — answer a question about one lesson page, read-only, streamed as NDJSON.
// Each line is {t:"delta",text} | {t:"tool",name} | {t:"done",session,cost} | {t:"error",error}.
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { repoDir, repoEnv, PAGES, slug } from "./config.mjs";
import { answerIn } from "./lesson-lang.mjs";

const MODEL = process.env.PR_ASK_MODEL ?? "claude-opus-5-5";

// Read-only: files, search, git history and PR reads. Anything else is denied (dontAsk).
const ALLOWED = [
  "Read", "Grep", "Glob",
  "Bash(git show:*)", "Bash(git log:*)", "Bash(git diff:*)", "Bash(git blame:*)", "Bash(git grep:*)",
  "Bash(git ls-tree:*)", "Bash(git cat-file:*)", "Bash(gh pr view:*)", "Bash(gh pr diff:*)",
];

async function lessonOf(page) {
  const html = await readFile(join(PAGES, page), "utf8").catch(() => null);
  const m = html && /<script id="lesson" type="application\/json">(.*?)<\/script>/s.exec(html);
  if (!m) return null;
  try { return JSON.parse(m[1].replace(/\\u003c/g, "<")); } catch { return null; }
}

const RUN_ID = /^\d+(?:-first)?(?:@\d{8}-\d{6})?$/;

// What the review of one run decided, as compact JSON for the chat: the judge's call (reasoning,
// blockers, outstanding items, release risk), every finding with its verifier's verdict, the
// draft review and the database pass's notes. Capped so a big run still fits.
async function runBrief(dir) {
  const rd = async (n) => { try { return JSON.parse(await readFile(join(dir, n), "utf8")); } catch { return null; } };
  const log = (await readFile(join(dir, "progress.log"), "utf8").catch(() => "")).split("\n");
  const [title, meta] = [log[0] ?? "", log[1] ?? ""];
  const sha = (meta.split(" · ")[1] ?? "").trim();
  const [judge, verified, draft, db, jira, requirements, architecture] = await Promise.all(["judge.json", "verified.json", "draft.json", "db.json", "jira.json", "requirements.json", "architecture.json"].map(rd));
  const brief = {
    title: title.replace(/^#/, ""), reviewedCommit: sha, meta: meta.trim(),
    judge: judge && { recommendation: judge.recommendation, confidence: judge.confidence, reasoning: judge.reasoning,
      blockers: judge.blockers, outstanding: judge.outstanding, ci: judge.ci, risk: judge.risk, architecture: judge.architecture },
    findings: (verified ?? []).map((v) => ({ file: v.actual_file ?? v.file, line: v.actual_line ?? v.line, severity: v.severity,
      category: v.category, summary: v.summary, verdict: v.verdict, importance: v.importance, reasoning: v.reasoning, correction: v.correction })),
    draft: draft && { body: draft.body, comments: (draft.comments ?? []).map((c) => ({ path: c.path, line: c.line, body: c.body })) },
    databasePass: db?.notes,
    jira: jira?.issues?.length ? jira.issues.map((i) => ({ key: i.key, type: i.type, status: i.status, summary: i.summary,
      description: String(i.description ?? "").slice(0, 2000) })) : undefined,
    requirementsCheck: requirements?.coverage?.length ? requirements.coverage.slice(0, 20) : undefined,
    architecturePass: architecture?.skipped ? { skipped: architecture.skipped }
      : architecture?.fit ? { fit: architecture.fit, summary: architecture.summary, concerns: architecture.concerns, dropped: architecture.dropped } : undefined,
  };
  let s = JSON.stringify(brief);
  if (s.length > 40000) s = s.slice(0, 40000) + "…(truncated)";
  return { text: s, sha, title: brief.title };
}

function runSystemPrompt(b) {
  return [
    `You answer questions about the automated review of one pull request, for the person who will decide whether to post the review and approve the PR. The review ran as a pipeline: a reviewer, a database pass when the PR touches a database, an architecture pass (solution-level concerns grounded in the repository's ADRs, rules and CODEOWNERS; not verified) when the change is likely to carry a design decision, one verifier per finding, a drafted GitHub review and a judge (merge call plus a release-risk assessment).`,
    `Answer in the language the user writes in. Be direct and short unless asked for detail.`,
    `The review's result, as JSON: ${b.text}`,
    `The reviewed commit is ${b.sha || "(unknown)"}. The working tree in ${repoDir()} may be at another commit, so read files with \`git show ${b.sha || "<sha>"}:<path>\` when a line number matters, and say so if the code you see differs.`,
    "You are read-only: never edit files, run tests or builds, or post anything to GitHub. Look at the code before answering a question about it; quote file:line when you cite it. If the answer is not in the review or the code, say that plainly.",
  ].join("\n\n");
}

function systemPrompt(d) {
  const src = d.source ?? {};
  const brief = {
    pr: d.pr, title: d.title, brief: d.brief, stats: d.stats, source: src,
    steps: (d.phases ?? []).flatMap((p) => p.steps ?? []).map((s, i) => ({
      n: i + 1, title: s.title, where: (s.where ?? []).map((w) => `${w.path ?? w.code}${w.line ? ":" + w.line : ""}`),
    })),
  };
  return [
    `You answer questions about one pull request (${d.repo ?? slug()} #${d.pr}) for a reader studying a lesson page about it.`,
    answerIn(d.lang),
    `The lesson page is summarised here as JSON: ${JSON.stringify(brief)}`,
    `The page's file:line links point at commit ${src.sha ?? "(unknown)"}. The working tree in ${repoDir()} may be at another commit, so read files with \`git show ${src.sha ?? "<sha>"}:<path>\` when a line number matters, and say so if the code you see differs.`,
    "You are read-only: never edit files, run tests or builds, or post anything to GitHub. Look at the code before answering; quote file:line when you cite it. If the answer is not in the PR or the code, say that plainly. Keep answers short unless asked for detail.",
  ].join("\n\n");
}

export async function askRequest(req, res, { allowed, readBody, json, dirFor, runs }) {
  if (!allowed(req)) return json(res, 403, { error: "forbidden" });
  let a;
  try { a = await readBody(req, 20_000); } catch { return json(res, 400, { error: "bad request" }); }
  const q = typeof a.question === "string" ? a.question.trim() : "";
  const byRun = typeof a.runId === "string" && RUN_ID.test(a.runId);
  if (!q || q.length > 6000 || !(byRun || /^[\w.-]+\.html$/.test(a.page ?? "")) || (a.session != null && !/^[\w-]{8,64}$/.test(a.session))) {
    return json(res, 400, { error: "bad request" });
  }
  let system;
  if (byRun) {
    const dir = dirFor?.(runs, a.runId);
    if (!dir || !existsSync(join(dir, "progress.log"))) return json(res, 404, { error: "no such run" });
    system = runSystemPrompt(await runBrief(dir));
  } else {
    const d = await lessonOf(a.page);
    if (!d) return json(res, 404, { error: "no such lesson page" });
    system = systemPrompt(d);
  }

  res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store" });
  const send = (o) => { if (!res.writableEnded) res.write(JSON.stringify(o) + "\n"); };
  const ac = new AbortController();
  res.on("close", () => ac.abort());
  let session = a.session ?? null, cost = 0;
  try {
    for await (const msg of query({
      prompt: q,
      options: {
        cwd: repoDir(), env: { ...process.env, ...repoEnv() }, model: MODEL, effort: "medium", maxTurns: 25,
        permissionMode: "dontAsk", tools: ["Read", "Grep", "Glob", "Bash"], allowedTools: ALLOWED,
        mcpServers: {}, strictMcpConfig: true, settingSources: [],
        includePartialMessages: true, abortController: ac,
        ...(session ? { resume: session } : { systemPrompt: system }),
      },
    })) {
      if (msg.session_id) session = msg.session_id;
      if (msg.type === "stream_event" && msg.event?.type === "content_block_delta" && msg.event.delta?.type === "text_delta") {
        send({ t: "delta", text: msg.event.delta.text });
      } else if (msg.type === "assistant") {
        for (const b of msg.message?.content ?? []) if (b.type === "tool_use") send({ t: "tool", name: b.name });
      } else if (msg.type === "result") {
        cost = msg.total_cost_usd ?? 0;
        if (msg.subtype !== "success" || msg.is_error) send({ t: "error", error: String(msg.result ?? msg.subtype).slice(0, 300) });
      }
    }
    send({ t: "done", session, cost });
  } catch (e) {
    if (!ac.signal.aborted) send({ t: "error", error: String(e?.message ?? e).slice(0, 300) });
  }
  res.end();
}
