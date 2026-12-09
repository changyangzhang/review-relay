#!/usr/bin/env node
// Replays past stage calls on a model (or with the prompts as they are now) and compares the result with
// what the run produced. Nothing is posted: replays run with the stages' read-only options.
//
//   node scripts/evals/run.mjs list
//   node scripts/evals/run.mjs <agent> [--model <id>] [--effort <e>] [--n 20] [--runs 1] [--grade]
//                              [--source auto|rebuilt|recorded] [--any-head] [--prs 1,2] [--out <dir>] [--yes]
//
// Without --yes it only prints the plan and what it would cost.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync, existsSync, readFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { REPO, runsDir, HOME_DIR, slug } from "../../src/config.mjs";
import { sdkEffort } from "../../src/process.mjs";
import { AGENTS, agentNamed } from "./agents/index.mjs";
import { findRuns, fill } from "./lib/runs.mjs";
import { replay } from "./lib/replay.mjs";
import { gradePair } from "./lib/grade.mjs";
import { sample, estimate, gradeBar, PRICE } from "./lib/plan.mjs";

function parse(argv) {
  const o = { agent: argv[0], model: null, effort: null, n: 20, runs: 1, grade: false, source: "auto", anyHead: false, prs: null, out: null, yes: false, concurrency: 6 };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i], v = () => argv[++i];
    if (a === "--model") o.model = v(); else if (a === "--effort") o.effort = v(); else if (a === "--n") o.n = Number(v());
    else if (a === "--runs") o.runs = Number(v()); else if (a === "--grade") o.grade = true; else if (a === "--source") o.source = v();
    else if (a === "--any-head") o.anyHead = true; else if (a === "--prs") o.prs = v().split(","); else if (a === "--out") o.out = v();
    else if (a === "--yes") o.yes = true; else if (a === "--concurrency") o.concurrency = Number(v());
    else throw new Error(`unknown option ${a}`);
  }
  return o;
}

const memo = (fn) => { const m = new Map(); return (k) => (m.has(k) ? m.get(k) : (m.set(k, fn(k)), m.get(k))); };
const sh = (cmd, args) => { try { return execFileSync(cmd, args, { cwd: REPO, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 << 20 }); } catch { return null; } };
const ctx = {
  slug: slug(),
  currentHead: memo((pr) => sh("gh", ["pr", "view", pr, "--json", "headRefOid", "--jq", ".headRefOid"])?.trim() ?? null),
  prFiles: memo((pr) => new Set((sh("gh", ["pr", "diff", pr, "--name-only"]) ?? "").split("\n").filter(Boolean))),
  gitShow: (sha, path) => sh("git", ["show", `${sha}:${path}`]),
  objectExists: (sha, path) => sh("git", ["cat-file", "-e", `${sha}:${path}`]) !== null,
};

// A PR that moved since its run is reviewed against different code than the baseline saw.
const fresh = (c) => (ctx.currentHead(c.pr) ?? "").startsWith(c.head);

function casesFor(agent, o) {
  let all = findRuns(runsDir()).flatMap((run) => agent.cases(run, ctx, o.source));
  if (o.prs) all = all.filter((c) => o.prs.includes(String(c.pr)));
  const skipped = { movedHead: 0 };
  if (!o.anyHead && !agent.selfContained) all = all.filter((c) => (fresh(c) ? true : (skipped.movedHead++, false)));
  return { all, skipped };
}

function listAll(o) {
  console.log(`runs in ${runsDir()}; cases per agent (${o.anyHead ? "any head" : "head unchanged since the run"}):`);
  for (const a of AGENTS) {
    const { all } = casesFor(a, o);
    const by = all.reduce((m, c) => ((m[c.source] = (m[c.source] ?? 0) + 1), m), {});
    console.log(`  ${a.name.padEnd(13)} ${String(all.length).padStart(4)}  ${Object.entries(by).map(([k, v]) => `${v} ${k}`).join(", ").padEnd(24)} ${a.about}`);
  }
}

async function main() {
  const o = parse(process.argv.slice(2));
  if (!o.agent || o.agent === "list") return listAll(o);
  const agent = agentNamed(o.agent);
  if (!agent) throw new Error(`no agent "${o.agent}"; one of ${AGENTS.map((a) => a.name).join(", ")}`);
  const { all, skipped } = casesFor(agent, o);
  const cases = sample(all, o.n, agent);
  const model = o.model ?? cases[0]?.baselineModel ?? "claude-opus-5-5";
  const est = estimate(cases, model, o.runs) + (o.grade && agent.grade ? cases.length * 0.8 : 0);
  console.log(`${agent.name}: ${cases.length} of ${all.length} cases (${skipped.movedHead} skipped: the PR moved since the run), ${o.runs} run(s) each, on ${model}` +
    `${o.effort ? ` at effort ${o.effort}` : ""}${o.grade && agent.grade ? ", blind-graded" : ""}. Estimated cost: $${est.toFixed(2)}.`);
  if (!PRICE[model]) console.log(`  (no price for ${model}; the estimate assumes it costs like the baseline)`);
  if (!cases.length) return;
  if (!o.yes) { console.log("Nothing run. Add --yes to run it."); return; }

  const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15);
  const dir = o.out ?? join(HOME_DIR, "evals", `${stamp}-${agent.name}-${model}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "cases.json"), JSON.stringify(cases.map(({ template, ...c }) => c), null, 1));
  const jobs = cases.flatMap((c, i) => Array.from({ length: o.runs }, (_, k) => ({ c, i, k })));
  const rows = [], grades = [];
  let spent = 0;
  const work = async ({ c, i, k }) => {
    const cdir = join(dir, `case-${String(i).padStart(3, "0")}`, `run-${k}`);
    mkdirSync(cdir, { recursive: true });
    const out = join(cdir, "out.json"), metaFile = join(cdir, "meta.json");
    let r;
    if (existsSync(metaFile)) r = { ...JSON.parse(readFileSync(metaFile, "utf8")), output: existsSync(out) ? JSON.parse(readFileSync(out, "utf8")) : null };
    else {
      r = await replay({ prompt: fill(c.template, out), out, cwd: REPO, model, effort: sdkEffort(o.effort ?? c.effort), maxTurns: c.maxTurns ?? agent.maxTurns, env: agent.env?.(cdir) });
      writeFileSync(metaFile, JSON.stringify({ cost: r.cost, turns: r.turns, models: r.models, claudeCode: r.claudeCode, error: r.error, secs: r.secs }));
    }
    spent += r.cost ?? 0;
    const output = r.output && agent.output ? agent.output(r.output) : r.output;
    const versions = { baselineClaudeCode: c.baselineClaudeCode ?? null, claudeCode: r.claudeCode ?? null };
    const row = output ? { case: c.id, run: k, label: c.label, ...agent.compare(c, output, ctx), cost: r.cost, ...versions } : { case: c.id, run: k, error: r.error ?? "no output", cost: r.cost, ...versions };
    rows.push(row);
    appendFileSync(join(dir, "results.jsonl"), JSON.stringify(row) + "\n");
    console.log(`  ${c.id} #${k}: ${row.error ? `ERROR ${row.error}` : `${row.baseline} → ${row.candidate}`} ($${(r.cost ?? 0).toFixed(2)})`);
    if (o.grade && agent.grade && output && k === 0) {
      const g = await gradePair({ id: c.id, dir: cdir, cwd: REPO, slug: ctx.slug, pr: c.pr, what: agent.grade.what, rubric: agent.grade.rubric,
        baseline: agent.grade.render(c.baseline), candidate: agent.grade.render(output) });
      spent += g.cost ?? 0;
      grades.push({ case: c.id, ...g });
      appendFileSync(join(dir, "grades.jsonl"), JSON.stringify({ case: c.id, ...g }) + "\n");
      console.log(`    graded: prefers ${g.prefer ?? "?"} (${g.margin ?? g.error})`);
    }
  };
  const queue = [...jobs];
  await Promise.all(Array.from({ length: Math.max(1, o.concurrency) }, async () => { while (queue.length) await work(queue.shift()); }));

  const ok = rows.filter((r) => !r.error);
  const s = agent.summarize(ok);
  if (grades.length) s.bars.push(gradeBar(grades)), (s.metrics.gradedPreferBaseline = `${grades.filter((g) => g.prefer === "baseline").length}/${grades.length}`);
  s.bars.push({ name: "every replay wrote an output", pass: ok.length === rows.length });
  // A slash command such as /code-review is Claude Code's own: a different version is a different reviewer.
  const vs = (k) => [...new Set(rows.map((x) => x[k] ?? "unknown"))].join(", ");
  s.metrics.claudeCode = `baseline ${vs("baselineClaudeCode")} → replay ${vs("claudeCode")}`;
  const report = { agent: agent.name, model, baselineModel: cases[0].baselineModel, effort: o.effort ?? "as recorded", runs: o.runs, cases: cases.length, spent: Math.round(spent * 100) / 100,
    pass: s.bars.every((b) => b.pass), metrics: s.metrics, bars: s.bars, errors: rows.filter((r) => r.error).length, dir };
  writeFileSync(join(dir, "report.json"), JSON.stringify({ ...report, rows, grades }, null, 1));
  writeFileSync(join(dir, "report.md"), markdown(report, rows, grades));
  console.log(`\n${report.pass ? "PASS" : "FAIL"} · ${agent.name} on ${model} · spent $${report.spent.toFixed(2)}`);
  for (const [k, v] of Object.entries(s.metrics)) console.log(`  ${k}: ${v}`);
  for (const b of s.bars) console.log(`  ${b.pass ? "✓" : "✗"} ${b.name}`);
  console.log(`Report: ${join(dir, "report.md")}`);
  process.exitCode = report.pass ? 0 : 1;
}

function markdown(r, rows, grades) {
  const lines = [`# ${r.agent} on ${r.model} (baseline ${r.baselineModel})`, "", `${r.pass ? "**PASS**" : "**FAIL**"} · ${r.cases} cases × ${r.runs} run(s) · effort ${r.effort} · spent $${r.spent.toFixed(2)}`, "",
    ...r.bars.map((b) => `- ${b.pass ? "✓" : "✗"} ${b.name}`), "", "| metric | value |", "|---|---|", ...Object.entries(r.metrics).map(([k, v]) => `| ${k} | ${v} |`), "",
    "## Cases", "", "| case | run | baseline | candidate |", "|---|---|---|---|",
    ...rows.map((x) => `| ${x.case} | ${x.run} | ${x.error ? "" : x.baseline} | ${x.error ? `ERROR ${x.error}` : x.candidate} |`)];
  if (grades.length) lines.push("", "## Blind grading", "", ...grades.map((g) => `- **${g.case}**: prefers ${g.prefer} (${g.margin}). ${g.reason ?? g.error ?? ""}`));
  return lines.join("\n") + "\n";
}

main().catch((e) => { console.error(e.message); process.exitCode = 2; });
