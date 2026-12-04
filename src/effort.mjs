// `--effort auto`: the review effort follows the size of the change, in three tiers: trivial (at most
// 10 lines), lite (at most 300 lines in at most 20 files), full (bigger, or more than 50 files).
// A change to a risk or security path gets at least `riskEffort`. Test files count at `testWeight` (half by default), so a
// well-tested change is not pushed up a tier by its tests.
import { readFile } from "node:fs/promises";
import { globToRegex } from "./db.mjs";

const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
export const DEFAULT_CONFIG = {
  tiers: { trivial: "low", lite: "medium", full: "high" },
  riskEffort: "high",
  riskPaths: [],
  securityPaths: [],
  pathFilters: [],
  testWeight: 0.5,
};
// Lockfiles and build output say nothing about how hard a change is to review.
const NOISE_FILES = ["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb", "go.sum", "Cargo.lock",
  "poetry.lock", "Gemfile.lock", "composer.lock", "flake.lock"];
const NOISE_SUFFIXES = [".min.js", ".min.css", ".bundle.js", ".map"];

export async function loadEffortConfig(file) {
  try {
    const user = JSON.parse(await readFile(file, "utf8"));
    return { ...DEFAULT_CONFIG, ...user, tiers: { ...DEFAULT_CONFIG.tiers, ...user.tiers } };
  } catch (e) {
    if (e.code === "ENOENT") return DEFAULT_CONFIG;
    throw new Error(`cannot read ${file}: ${e.message}`);
  }
}

const isNoise = (f) => NOISE_FILES.includes(f.path.split("/").pop()) || NOISE_SUFFIXES.some((s) => f.path.endsWith(s))
  || /@generated\b/.test(f.patch ?? "");

// A bare glob includes and a "!" glob excludes; with no includes, everything is included.
export function keptByFilters(path, filters) {
  const inc = filters.filter((g) => !g.startsWith("!")).map(globToRegex);
  const exc = filters.filter((g) => g.startsWith("!")).map((g) => globToRegex(g.slice(1)));
  return (!inc.length || inc.some((r) => r.test(path))) && !exc.some((r) => r.test(path));
}

// Test code, by the naming conventions of the common languages: Go, JS/TS, Python, Java and Kotlin, and test folders.
const TEST_FILE = [/_test\.\w+$/, /\.(test|spec)\.[cm]?[jt]sx?$/, /(^|\/)test_[^/]+\.py$/, /(^|\/)[^/]+Tests?\.(java|kt|cs)$/,
  /(^|\/)(__tests__|tests?|testdata|spec)\//];
export const isTestFile = (path) => TEST_FILE.some((r) => r.test(path));

const firstMatch = (files, globs) => { const rx = globs.map(globToRegex); return files.find((f) => rx.some((r) => r.test(f.path)))?.path; };
const atLeast = (a, b) => EFFORTS[Math.max(EFFORTS.indexOf(a), EFFORTS.indexOf(b))];

// files: [{ path, patch, additions, deletions }] as the GitHub API returns them.
export function pickEffort(files, cfg = DEFAULT_CONFIG) {
  const kept = files.filter((f) => !isNoise(f) && keptByFilters(f.path, cfg.pathFilters ?? []));
  const size = (f) => (f.additions ?? 0) + (f.deletions ?? 0);
  const weight = Number.isFinite(cfg.testWeight) && cfg.testWeight >= 0 && cfg.testWeight <= 1 ? cfg.testWeight : DEFAULT_CONFIG.testWeight;
  const all = kept.reduce((n, f) => n + size(f), 0);
  const inTests = kept.filter((f) => isTestFile(f.path)).reduce((n, f) => n + size(f), 0);
  const lines = Math.round(all - inTests * (1 - weight));
  const tier = kept.length > 50 ? "full" : lines <= 10 && kept.length <= 20 ? "trivial" : lines <= 300 && kept.length <= 20 ? "lite" : "full";
  let effort = cfg.tiers[tier];
  const counted = inTests && weight !== 1
    ? `${all} lines, ${inTests} in tests, counted at ${weight === 0.5 ? "half" : weight}: ${lines}`
    : `${lines} line${lines === 1 ? "" : "s"}`;
  const why = [`${tier}: ${counted} in ${kept.length} file${kept.length === 1 ? "" : "s"}`];
  if (kept.length < files.length) why.push(`${files.length - kept.length} generated or filtered file(s) not counted`);
  for (const [name, globs] of [["risk path", cfg.riskPaths ?? []], ["security path", cfg.securityPaths ?? []]]) {
    const hit = firstMatch(kept, globs);
    if (hit) { effort = atLeast(effort, cfg.riskEffort); why.push(`${name} ${hit}`); }
  }
  return { effort, tier, lines, files: kept.length, reason: why.join("; ") };
}
