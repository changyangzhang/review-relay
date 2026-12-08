// Architecture pass: decide, from the PR's changed files and the effort, whether the `architecture`
// stage runs; check what it wrote against the repository; and render it as one section of the review
// body. Its concerns are judgements about the solution as a whole, so there is no line for a verifier
// to confirm: instead every concern must cite a file that exists at the head, and the rest are dropped here.
import { readFile } from "node:fs/promises";
import { globToRegex } from "./db.mjs";
import { isTestFile } from "./effort.mjs";

const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const SEVERITIES = ["blocker", "major", "minor"];
const KINDS = ["placement", "contract", "decision", "reversibility", "consumers", "ownership", "split", "resource"];
const FITS = ["follows", "conflicts", "needs-decision"];

export const DEFAULT_CONFIG = { mode: "auto", minEffort: "high", maxFiles: 15, signals: [] };

// The changes that usually carry a design decision, whatever the effort.
const SIGNALS = {
  "contract or schema file": ["**/*.proto", "**/*.graphql", "**/*.graphqls", "**/openapi*.yaml", "**/openapi*.yml",
    "**/openapi*.json", "**/swagger*.yaml", "**/swagger*.json", "**/migrations/**", "**/*.sql", "**/schema/**"],
  "dependency manifest": ["**/go.mod", "**/package.json", "**/pyproject.toml", "**/requirements.txt", "**/Cargo.toml",
    "**/pom.xml", "**/build.gradle", "**/build.gradle.kts", "**/Gemfile", "**/composer.json", "**/MODULE.bazel"],
  "decision record or rules file": ["docs/adr/**", "**/decisions/**", "**/ARCHITECTURE.md", "**/AGENTS.md", "**/CLAUDE.md",
    "CODEOWNERS", ".github/CODEOWNERS", "docs/CODEOWNERS"],
};

export async function loadArchitectureConfig(file) {
  try {
    return { ...DEFAULT_CONFIG, ...JSON.parse(await readFile(file, "utf8")) };
  } catch (e) {
    if (e.code === "ENOENT") return DEFAULT_CONFIG;
    throw new Error(`cannot read ${file}: ${e.message}`);
  }
}

// The directory an added file would create as a new package: its first two path segments, or one for a top-level file's folder.
const packageDir = (path) => { const parts = path.split("/").slice(0, -1); return parts.slice(0, Math.min(2, parts.length)).join("/"); };

// files: [{ path, status }] as the GitHub API returns them. dirExists(dir) says whether the base has that directory.
export function architectureNeeded(files, effort, cfg = DEFAULT_CONFIG, { dirExists = () => true } = {}) {
  if (cfg.mode === "off") return { run: false, reason: "off in the config" };
  if (cfg.mode === "always") return { run: true, reason: "always on in the config" };
  if (EFFORTS.indexOf(effort) >= EFFORTS.indexOf(cfg.minEffort ?? "high")) return { run: true, reason: `effort ${effort}` };
  for (const [what, globs] of Object.entries({ ...SIGNALS, "configured signal path": cfg.signals ?? [] })) {
    const rx = globs.map(globToRegex);
    const hit = files.find((f) => rx.some((r) => r.test(f.path)));
    if (hit) return { run: true, reason: `${what} ${hit.path}` };
  }
  // Both the top of the tree it would start and its own folder, so a new package deep in an existing tree counts too.
  // A new folder of only tests or fixtures is not a design change.
  const added = files.filter((f) => f.status === "added" && !isTestFile(f.path));
  const ownDir = (path) => path.split("/").slice(0, -1).join("/");
  const dirs = [...new Set(added.flatMap((f) => [packageDir(f.path), ownDir(f.path)]).filter(Boolean))].slice(0, 40);
  const fresh = dirs.find((d) => !dirExists(d));
  if (fresh) return { run: true, reason: `new directory ${fresh}` };
  if (files.length > (cfg.maxFiles ?? 15)) return { run: true, reason: `${files.length} files changed` };
  return { run: false, reason: `no architecture signal at effort ${effort}` };
}

const clip = (t, n) => String(t ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim().slice(0, n);
// "path", "path:12" or "path#L12" -> "path"; nothing that leaves the repository.
const refPath = (r) => clip(r, 300).replace(/(:\d+(-\d+)?|#L\d+.*)$/, "").replace(/^\.?\//, "");
const OWNER = /^@?[\w.-]+(\/[\w.-]+)?$/;

// Keeps the concerns that cite at least one file that exists at the head (exists(path) checks it), each
// with only those refs. Returns { fit, summary, concerns, dropped }. Without a concern left, the fit is "follows".
export function keepGrounded(out, exists) {
  const rank = (s) => SEVERITIES.indexOf(s);
  const concerns = [], dropped = [];
  for (const c of Array.isArray(out?.concerns) ? out.concerns : []) {
    if (!c || typeof c !== "object" || !clip(c.title, 200)) continue;
    const refs = [...new Set((Array.isArray(c.refs) ? c.refs : []).map(refPath).filter(Boolean))];
    const real = refs.filter((p) => exists(p));
    if (!real.length) { dropped.push({ title: clip(c.title, 200), why: refs.length ? `refs not found at the head: ${refs.join(", ")}` : "no refs" }); continue; }
    concerns.push({
      title: clip(c.title, 200),
      severity: SEVERITIES.includes(c.severity) ? c.severity : "minor",
      kind: KINDS.includes(c.kind) ? c.kind : "decision",
      why: clip(c.why, 1200),
      refs: real.slice(0, 8),
      alternative: clip(c.alternative, 800),
      owners: (Array.isArray(c.owners) ? c.owners : []).filter((o) => typeof o === "string" && OWNER.test(o.trim())).map((o) => o.trim()).slice(0, 4),
    });
  }
  concerns.sort((a, b) => rank(a.severity) - rank(b.severity));
  const fit = concerns.length && FITS.includes(out?.fit) ? out.fit : "follows";
  return { fit, summary: clip(out?.summary, 600), concerns: concerns.slice(0, 6), dropped };
}

// The concerns as text for the judge's and the draft's prompts; "" when there are none. The concerns are not verified,
// so each carries what the verifiers concluded about findings on the same files: a claim they cut down to a nit,
// refuted or corrected must not come back at full strength through the architecture pass.
export function architectureNotes(arch, verdicts = []) {
  if (!arch?.concerns?.length) return "";
  const onFiles = (c) => {
    const files = new Set((c.refs ?? []).map((r) => String(r).split(":")[0]));
    return verdicts.filter((v) => files.has(v.file) || files.has(v.actual_file))
      .map((v) => ({ file: v.file, line: v.line, verdict: v.verdict, importance: v.importance, summary: v.summary, ...(v.correction ? { correction: v.correction } : {}) }));
  };
  return `fit: ${arch.fit}${arch.summary ? `\nsummary: ${arch.summary}` : ""}\n` + JSON.stringify(arch.concerns.map((c, i) => {
    const notes = onFiles(c);
    return { id: i + 1, ...c, ...(notes.length ? { verifier_notes: notes } : {}) };
  }), null, 2);
}

const escapeRx = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// The plan names a path when it appears as a whole path, not as part of a longer one ("src" is not "src/a.ts").
const named = (text, path) => new RegExp(`(^|[^\\w./-])${escapeRx(path)}($|[^\\w./-])`).test(text);

// review-relay plan: the same pass on a plan document before any code exists. A ref is grounded when it exists at the
// base (atBase(path)) or the plan names it (a file the plan will create). The verdict is computed here, not by the
// model: a decision the planner cannot make goes to the person first, then a blocker or major concern sends the plan
// back, and minor ones pass as comments. Returns { verdict, fit, summary, concerns, dropped }.
export function planReview(out, { planText = "", atBase }) {
  const grounded = keepGrounded(out, (p) => atBase(p) || named(planText, p));
  const gating = grounded.concerns.some((c) => c.severity !== "minor");
  const verdict = !grounded.concerns.length ? "approve" : grounded.fit === "needs-decision" ? "needs-decision"
    : gating ? "changes-requested" : "approve-with-comments";
  return { verdict, ...grounded };
}
