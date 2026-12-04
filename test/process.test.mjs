// Tests for process mode (`--effort <process>`): loading a process config, checking the judge's outcome,
// effort parsing and mapping, the process prompts, and that main carries no team-specific content.
// Run with: npm test
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadProcess, processNames, processList, outcomeOf, requireOutcome, checkEffort, sdkEffort, approveAllowed,
  normalizeChecklist, validateProcess,
} from "../src/process.mjs";
import {
  processReviewPrompt, processDraftPrompt, processJudgePrompt, judgePrompt, draftPrompt, verifyPrompt,
} from "../src/stages.mjs";

import { leakWords, skipReason } from "./leak-words.mjs";
const example = JSON.parse(readFileSync(new URL("../config/process.example.json", import.meta.url), "utf8"));
const proc = (over = {}) => validateProcess({ ...example, ...over }, over.name ?? "external");

function dirs(home = {}, repo = {}) {
  const root = mkdtempSync(join(tmpdir(), "rr-proc-"));
  const h = join(root, "home"), r = join(root, "repo");
  mkdirSync(h); mkdirSync(r);
  for (const [n, c] of Object.entries(home)) writeFileSync(join(h, `${n}.json`), JSON.stringify(c));
  for (const [n, c] of Object.entries(repo)) writeFileSync(join(r, `${n}.json`), JSON.stringify(c));
  return [h, r];
}

test("loadProcess: the HOME copy wins over the repo copy", () => {
  const d = dirs({ ext: { ...example, label: "from home" } }, { ext: { ...example, label: "from repo" } });
  assert.equal(loadProcess("ext", d).label, "from home");
  assert.equal(loadProcess("ext", [d[1]]).label, "from repo");
});
test("loadProcess: the name comes from the file, and an unknown name says what exists", () => {
  const d = dirs({ ext: example });
  assert.equal(loadProcess("ext", d).name, "ext");
  assert.throws(() => loadProcess("nope", d), /no process "nope".*ext/);
});
test("loadProcess: rejects no outcomes, one outcome, and an outcome without an id or a tone", () => {
  assert.throws(() => proc({ outcomes: [] }), /at least two outcomes/);
  assert.throws(() => proc({ outcomes: [example.outcomes[0]] }), /at least two outcomes/);
  assert.throws(() => proc({ outcomes: [{ ...example.outcomes[0], id: undefined }, example.outcomes[1]] }), /id/);
  assert.throws(() => proc({ outcomes: [{ ...example.outcomes[0], tone: undefined }, example.outcomes[1]] }), /tone/);
});
test("loadProcess: rejects an outcome id with spaces, a duplicate id, an approve/wait id and a bad tone", () => {
  const [a, b] = example.outcomes;
  assert.throws(() => proc({ outcomes: [{ ...a, id: "needs fixes" }, b] }), /id/);
  assert.throws(() => proc({ outcomes: [a, { ...b, id: a.id }] }), /twice/);
  for (const id of ["approve", "approve-with-comments", "wait"]) assert.throws(() => proc({ outcomes: [{ ...a, id }, b] }), /reserved/);
  assert.throws(() => proc({ outcomes: [{ ...a, tone: "green" }, b] }), /tone/);
});
test("loadProcess: defaults and clipping", () => {
  const p = validateProcess({ outcomes: example.outcomes }, "bare");
  assert.equal(p.architecture, "auto"); assert.equal(p.approve, true); assert.equal(p.effort, "medium"); assert.equal(p.maxFindings, 8);
  assert.deepEqual(p.checklist, []); assert.deepEqual(p.focus, []); assert.equal(p.label, "bare");
  const long = validateProcess({ outcomes: example.outcomes, reader: "x".repeat(5000), architecture: "sometimes", effort: "huge" }, "bare");
  assert.ok(long.reader.length <= 600); assert.equal(long.architecture, "auto"); assert.equal(long.effort, "medium");
});
test("processNames and processList: both locations, valid configs only, no effort words", () => {
  const d = dirs({ a: example, broken: { outcomes: [] } }, { b: example, high: example });
  assert.deepEqual(processNames(d), ["a", "b"]);
  const list = processList(d);
  assert.deepEqual(list.map((x) => x.name), ["a", "b"]);
  assert.deepEqual(list[0].outcomes.map((o) => o.id), example.outcomes.map((o) => o.id));
  assert.equal(typeof list[0].approve, "boolean");
});
test("outcomeOf finds every outcome; an unknown id is null and requireOutcome makes it a clear error", () => {
  const p = proc();
  for (const o of p.outcomes) assert.equal(outcomeOf(p, o.id).label, o.label);
  assert.equal(outcomeOf(p, "approve"), null);
  assert.equal(outcomeOf(p, undefined), null);
  assert.throws(() => requireOutcome(p, "wait"), /judge gave "wait", not one of accept, revise, decline/);
  assert.equal(requireOutcome(p, "revise").id, "revise");
});
test("checkEffort: auto, the five efforts and a process name pass; other words do not", () => {
  const d = dirs({ ext: example });
  for (const e of ["auto", "low", "medium", "high", "xhigh", "max", "ext"]) assert.equal(checkEffort(e, d), e);
  assert.throws(() => checkEffort("vibes", d), /--effort must be auto, one of low, medium, high, xhigh, max, or a process: ext/);
  assert.throws(() => checkEffort(undefined, d), /--effort/);
});
test("sdkEffort: a process maps to its configured SDK effort; a plain effort is itself", () => {
  const d = dirs({ ext: { ...example, effort: "high" } });
  assert.equal(sdkEffort("ext", d), "high");
  assert.equal(sdkEffort("low", d), "low");
  assert.equal(sdkEffort(undefined, d), undefined);
});
test("approveAllowed: plain efforts yes; a process only when its approve is true; an unknown process no", () => {
  const d = dirs({ yes: example, no: { ...example, approve: false } });
  assert.equal(approveAllowed("high", d), true);
  assert.equal(approveAllowed("yes", d), true);
  assert.equal(approveAllowed("no", d), false);
  assert.equal(approveAllowed("gone", d), false);
});
test("normalizeChecklist: config order, unknown statuses and missing items marked unknown", () => {
  const p = proc();
  const rows = normalizeChecklist(p, [{ id: p.checklist[1].id, status: "met", note: "ok" }, { id: "extra", status: "met" }, { id: p.checklist[0].id, status: "great" }]);
  assert.deepEqual(rows.map((r) => r.id), p.checklist.map((c) => c.id));
  assert.equal(rows[0].status, "unknown"); assert.equal(rows[1].status, "met"); assert.equal(rows[1].note, "ok");
  assert.equal(rows.at(-1).status, "unknown");
});

const PROC_RULES = [/never a bare @/, /never quote ticket text/i];
test("processReviewPrompt: the checklist, the focus, the reader, the cap, and the text rules", () => {
  const p = proc({ maxFindings: 5 });
  const t = processReviewPrompt("URL", "HEAD", p, "OUT", "JIRA TEXT");
  for (const c of p.checklist) { assert.ok(t.includes(c.id)); assert.ok(t.includes(c.text)); }
  for (const x of p.focus) assert.ok(t.includes(x));
  assert.ok(t.includes(p.reader)); assert.match(t, /at most 5 findings/); assert.match(t, /"blocking"/);
  assert.ok(t.includes("JIRA TEXT")); assert.match(t, /OUT/);
  for (const r of PROC_RULES) assert.match(t, r);
  assert.match(processReviewPrompt("URL", "HEAD", p, "OUT", null), /no ticket was found/i);
});
test("processJudgePrompt: recommendation is one of the outcome ids, chosen by the rules, never approve or wait", () => {
  const p = proc();
  const t = processJudgePrompt({ url: "URL", proc: p, findings: [], alreadyRaised: [], out: "OUT", checklist: [], archNotes: "ARCH" });
  for (const o of p.outcomes) { assert.ok(t.includes(`"${o.id}"`)); assert.ok(t.includes(o.when)); }
  for (const r of p.outcomeRules) assert.ok(t.includes(r));
  assert.ok(t.includes(`"recommendation":"${p.outcomes.map((o) => o.id).join("|")}"`));
  assert.match(t, /never approve, approve-with-comments or wait/);
  assert.doesNotMatch(t, /"recommendation":"approve/);
  assert.match(t, /"risk"/); assert.match(t, /ARCH/);
  for (const r of PROC_RULES) assert.match(t, r);
});
test("processDraftPrompt: short; outcome and reason, what looks good, what to change, next step; inline only for blocking", () => {
  const p = proc();
  const o = p.outcomes[1];
  const t = processDraftPrompt({ url: "URL", head: "HEAD", proc: p, outcome: o, judgement: { reasoning: "REASON", blockers: ["B1"] },
    findings: [{ file: "a.go", line: 1, summary: "S", blocking: true }], checklist: normalizeChecklist(p, []), out: "OUT", alreadyRaised: [], archNotes: "ARCH" });
  assert.ok(t.includes(o.label)); assert.ok(t.includes(o.next)); assert.ok(t.includes("REASON")); assert.ok(t.includes("B1"));
  assert.match(t, /\*\*Looks good\*\*/); assert.match(t, /What to change/); assert.match(t, /Next step/); assert.match(t, /only for blocking findings/);
  assert.doesNotMatch(t, /\| Item \| Note \|/); assert.match(t, /no "### Architecture" section/i);
  assert.match(t, /checklist stays internal/i);
  for (const r of PROC_RULES) assert.match(t, r);
});
test("verifyPrompt: a process finding gets the process questions; others keep theirs", () => {
  const f = { file: "a.go", line: 1, severity: "high", summary: "s", failure_scenario: "x" };
  assert.match(verifyPrompt("u", "h", { ...f, process: "ext" }, "o", "t", null), /THE CLAIM/);
  assert.match(verifyPrompt("u", "h", { ...f, process: "ext" }, "o", "t", null), /THE OUTCOME/);
  assert.doesNotMatch(verifyPrompt("u", "h", f, "o", "t", null), /THE OUTCOME/);
  assert.match(verifyPrompt("u", "h", f, "o", "t", null), /REACHABILITY/);
});
test("the normal judge and draft prompts carry no process text", () => {
  const j = judgePrompt("u", [], [], "o");
  assert.match(j, /"recommendation":"approve\|approve-with-comments\|wait"/);
  assert.doesNotMatch(j, /OUTCOMES/);
  assert.doesNotMatch(draftPrompt("u", "h", [], "o", []), /checklist/i);
});

// main is generic: team-specific process content lives only in processes/<name>.json on a team's branch. The words
// to look for are kept outside the repository (see leak-words.mjs).
test("src/, scripts/evals and the example config name no team, process or outcome from one company", { skip: skipReason() }, () => {
  const banned = leakWords();
  const files = readdirSync(new URL("../src/", import.meta.url)).filter((n) => /\.(mjs|html)$/.test(n))
    .map((n) => new URL(`../src/${n}`, import.meta.url));
  files.push(new URL("../config/process.example.json", import.meta.url));
  // The evals replay any repository's runs, so they carry no team's names either.
  const walk = (u) => readdirSync(u).flatMap((n) => { const c = new URL(n, u); return statSync(c).isDirectory() ? walk(new URL(`${n}/`, u)) : /\.mjs$/.test(n) ? [c] : []; });
  files.push(...walk(new URL("../scripts/evals/", import.meta.url)));
  for (const u of files) {
    if (!statSync(u).isFile()) continue;
    const text = readFileSync(u, "utf8");
    for (const b of banned) assert.doesNotMatch(text, b, `${u.pathname} matches ${b}`);
  }
});
