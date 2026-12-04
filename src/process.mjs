// Process mode: `--effort <name>` reviews a PR under a named process instead of approve/wait. The process is a
// config file, processes/<name>.json, in $REVIEW_RELAY_HOME first and then in this repository. It lists the
// submission checklist, what the light review looks at, who reads the result, and the outcomes the judge picks
// from; the judge's "recommendation" is then one of those outcome ids. Nothing about any one process is in code.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { ROOT } from "./config.mjs";

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const NAME = /^[a-z][a-z0-9-]{0,31}$/;
const ID = /^[a-z][a-z0-9-]{0,39}$/;
// Ids the rest of the tooling reads as a merge verdict (the loop hooks, the approve check).
const RESERVED_IDS = ["approve", "approve-with-comments", "wait"];
const TONES = ["ok", "warn", "bad"];
const ARCHITECTURE = ["auto", "always", "off"];
export const STATUSES = ["met", "partial", "missing", "n/a"];

export const processDirs = () => [join(process.env.REVIEW_RELAY_HOME ?? join(homedir(), ".review-relay"), "processes"), join(ROOT, "processes")];

const clip = (t, n) => String(t ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim().slice(0, n);
const list = (v, n) => (Array.isArray(v) ? v : []).slice(0, n);

// Checks a parsed config and returns it with defaults filled in and every string clipped. Throws on what would
// make the judge's verdict unreadable: fewer than two outcomes, an id that is not a plain word, a bad tone.
export function validateProcess(raw, name) {
  if (!raw || typeof raw !== "object") throw new Error(`process ${name}: not a JSON object`);
  const outcomes = list(raw.outcomes, 8);
  if (outcomes.length < 2) throw new Error(`process ${name}: needs at least two outcomes`);
  const seen = new Set();
  const out = outcomes.map((o, i) => {
    const id = typeof o?.id === "string" ? o.id.trim() : "";
    if (!ID.test(id)) throw new Error(`process ${name}: outcome ${i + 1} needs an id of lowercase letters, digits and dashes`);
    if (RESERVED_IDS.includes(id)) throw new Error(`process ${name}: outcome id "${id}" is reserved for the normal review`);
    if (seen.has(id)) throw new Error(`process ${name}: outcome id "${id}" is used twice`);
    seen.add(id);
    if (!TONES.includes(o.tone)) throw new Error(`process ${name}: outcome "${id}" needs a tone of ${TONES.join(", ")}`);
    return { id, label: clip(o.label, 120) || id, tone: o.tone, when: clip(o.when, 600), next: clip(o.next, 400) };
  });
  return {
    name,
    label: clip(raw.label, 120) || name,
    source: clip(raw.source, 300) || null,
    reader: clip(raw.reader, 600),
    effort: EFFORTS.includes(raw.effort) ? raw.effort : "medium",
    architecture: ARCHITECTURE.includes(raw.architecture) ? raw.architecture : "auto",
    approve: raw.approve !== false,
    maxFindings: Number.isInteger(raw.maxFindings) && raw.maxFindings > 0 ? Math.min(raw.maxFindings, 30) : 8,
    checklist: list(raw.checklist, 20).filter((c) => c && ID.test(String(c.id ?? "").trim()))
      .map((c) => ({ id: String(c.id).trim(), text: clip(c.text, 300) || String(c.id).trim(), how: clip(c.how, 300) })),
    focus: list(raw.focus, 20).map((x) => clip(x, 300)).filter(Boolean),
    outcomes: out,
    outcomeRules: list(raw.outcomeRules, 20).map((x) => clip(x, 400)).filter(Boolean),
  };
}

const fileFor = (name, dirs) => dirs.map((d) => join(d, `${name}.json`)).find((p) => existsSync(p));

export function loadProcess(name, dirs = processDirs()) {
  if (!NAME.test(name ?? "") || EFFORTS.includes(name) || name === "auto") throw new Error(`"${name}" is not a process name`);
  const file = fileFor(name, dirs);
  if (!file) {
    const names = processNames(dirs);
    throw new Error(`no process "${name}" in ${dirs.join(" or ")}${names.length ? ` (there is ${names.join(", ")})` : ""}`);
  }
  let raw;
  try { raw = JSON.parse(readFileSync(file, "utf8")); } catch (e) { throw new Error(`cannot read ${file}: ${e.message}`); }
  return validateProcess(raw, name);
}

// Every process name in both places, HOME first, whose config loads; sorted.
export function processNames(dirs = processDirs()) {
  const names = new Set();
  for (const d of dirs) {
    let files = [];
    try { files = readdirSync(d); } catch { continue; }
    for (const f of files) {
      const n = f.replace(/\.json$/, "");
      if (f === n || !NAME.test(n) || EFFORTS.includes(n) || n === "auto") continue;
      try { loadProcess(n, dirs); names.add(n); } catch { /* an invalid config is not offered */ }
    }
  }
  return [...names].sort();
}

// What the viewer needs to offer a process and colour its outcomes.
export const processList = (dirs = processDirs()) => processNames(dirs).map((n) => {
  const p = loadProcess(n, dirs);
  return { name: p.name, label: p.label, approve: p.approve, outcomes: p.outcomes.map(({ id, label, tone }) => ({ id, label, tone })) };
});

// The process an effort names, or null for auto and the five plain efforts.
export const processFor = (effort, dirs = processDirs()) => (effort == null || effort === "auto" || EFFORTS.includes(effort) ? null : loadProcess(effort, dirs));

export function checkEffort(value, dirs = processDirs()) {
  if (value === "auto" || EFFORTS.includes(value)) return value;
  try { loadProcess(value, dirs); return value; } catch { /* fall through to the usage error */ }
  const names = processNames(dirs);
  throw new Error(`--effort must be auto, one of ${EFFORTS.join(", ")}${names.length ? `, or a process: ${names.join(", ")}` : ""}`);
}

// The effort the SDK is given: a process runs at the effort its config names.
export const sdkEffort = (effort, dirs = processDirs()) => (effort == null || EFFORTS.includes(effort) || effort === "auto" ? effort : loadProcess(effort, dirs).effort);

// Whether a run at this effort may be approved: always for a plain effort, for a process only when it says so.
export function approveAllowed(effort, dirs = processDirs()) {
  if (effort == null || EFFORTS.includes(effort) || effort === "auto") return true;
  try { return loadProcess(effort, dirs).approve; } catch { return false; }
}

export const outcomeOf = (proc, id) => proc?.outcomes.find((o) => o.id === id) ?? null;

export function requireOutcome(proc, id) {
  const o = outcomeOf(proc, id);
  if (!o) throw new Error(`judge gave "${id}", not one of ${proc.outcomes.map((x) => x.id).join(", ")}`);
  return o;
}

// The review stage's checklist answers, one row per configured item in config order.
export function normalizeChecklist(proc, raw) {
  const got = new Map((Array.isArray(raw) ? raw : []).filter((r) => r && typeof r.id === "string").map((r) => [r.id.trim(), r]));
  return proc.checklist.map((c) => {
    const r = got.get(c.id);
    return { id: c.id, text: c.text, status: STATUSES.includes(r?.status) ? r.status : "unknown", note: clip(r?.note, 400) };
  });
}
