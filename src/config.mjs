// Where things live and which repository is being reviewed. Everything here can be set with an
// environment variable; nothing is specific to one team or one machine.
import { execFile, execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { AsyncLocalStorage } from "node:async_hooks";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// The checkout the agents read code from. Default: the directory you run the command in.
export const REPO = resolve(process.env.REVIEW_RELAY_REPO ?? process.cwd());

// The viewer shows one repository per request (its repository picker): inside repoContext.run({ slug, path, runs, env })
// slug(), repoDir(), runsDir() and repoEnv() answer for that repository instead of this process's.
export const repoContext = new AsyncLocalStorage();
export const repoDir = () => repoContext.getStore()?.path ?? REPO;
export const repoEnv = () => repoContext.getStore()?.env ?? {};

// Per-user state: runs/, the Slack inbox config. Not inside the repo being reviewed.
export const HOME_DIR = process.env.REVIEW_RELAY_HOME ?? join(homedir(), ".review-relay");

// Where the pr-learn skill writes its pages (build.py uses the same folder).
export const PAGES = process.env.PR_LEARN_PAGES ?? join(homedir(), ".claude/pr-learn/pages");

// "owner/name" of the repository, from REVIEW_RELAY_SLUG or from `gh` run inside REPO.
let slugCache = null;
export function slug() {
  const ctx = repoContext.getStore();
  if (ctx) return ctx.slug;
  if (slugCache) return slugCache;
  const fromEnv = process.env.REVIEW_RELAY_SLUG;
  if (fromEnv && /^[\w.-]+\/[\w.-]+$/.test(fromEnv)) return (slugCache = fromEnv);
  try {
    const out = execFileSync("gh", ["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"],
      { cwd: REPO, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    if (/^[\w.-]+\/[\w.-]+$/.test(out)) return (slugCache = out);
  } catch { /* fall through */ }
  throw new Error(`cannot tell which GitHub repository ${REPO} is. Run from inside a clone ` +
    "(with `gh auth login` done), or set REVIEW_RELAY_REPO to the clone and/or REVIEW_RELAY_SLUG=owner/name.");
}
// Run folders are named by PR number, so each repository has its own: runs/ belongs to the repository named in
// runs/.repo (the first one reviewed, written then), and any other repository's go in repos/<owner>/<name>/runs.
// REVIEW_RELAY_RUNS sets one folder for every repository.
export function runsFor(repoSlug, { home = HOME_DIR, env = process.env } = {}) {
  if (env.REVIEW_RELAY_RUNS) return env.REVIEW_RELAY_RUNS;
  const main = join(home, "runs"), mark = join(main, ".repo");
  let owner = "";
  try { owner = readFileSync(mark, "utf8").trim(); } catch { /* not claimed yet */ }
  if (!owner) { mkdirSync(main, { recursive: true }); writeFileSync(mark, `${repoSlug}\n`); owner = repoSlug; }
  return owner.toLowerCase() === repoSlug.toLowerCase() ? main : join(home, "repos", ...repoSlug.split("/"), "runs");
}
// Each run folder keeps the checkout it was reviewed from (.checkout), so the viewer can act on any repository.
let runsCache = null;
export function runsDir() {
  const ctx = repoContext.getStore();
  if (ctx) return ctx.runs;
  if (runsCache) return runsCache;
  runsCache = runsFor(slug());
  try { mkdirSync(runsCache, { recursive: true }); writeFileSync(join(runsCache, ".checkout"), `${REPO}\n`); } catch { /* read-only is fine */ }
  return runsCache;
}

// The repositories that have runs: { slug, path, runs }. path is null when no run recorded its checkout (actions on
// it are then refused), except for this process's own repository.
export function knownRepos({ home = HOME_DIR, current = null } = {}) {
  const read = (f) => { try { return readFileSync(f, "utf8").trim() || null; } catch { return null; } };
  const out = [];
  const main = join(home, "runs"), mainSlug = read(join(main, ".repo"));
  if (mainSlug) out.push({ slug: mainSlug, path: read(join(main, ".checkout")), runs: main });
  const dirs = (d) => { try { return readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch { return []; } };
  for (const owner of dirs(join(home, "repos"))) for (const name of dirs(join(home, "repos", owner))) {
    const runs = join(home, "repos", owner, name, "runs");
    if (existsSync(runs)) out.push({ slug: `${owner}/${name}`, path: read(join(runs, ".checkout")), runs });
  }
  if (current) {
    const me = out.find((r) => r.slug.toLowerCase() === current.slug.toLowerCase());
    if (me) me.path ??= current.path; else out.unshift(current);
  }
  return out;
}

// gh as the repository's owner when gh is logged in as that account (a personal repository while another account is
// the active one); otherwise gh's active account.
const tokens = new Map();
export function ownerEnv(repoSlug) {
  const owner = repoSlug.split("/")[0];
  if (!tokens.has(owner)) {
    let t = "";
    try { t = execFileSync("gh", ["auth", "token", "--user", owner], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { /* not logged in as it */ }
    tokens.set(owner, t);
  }
  return tokens.get(owner) ? { GH_TOKEN: tokens.get(owner) } : {};
}
export const prUrl = (num) => `https://github.com/${slug()}/pull/${num}`;

// The pr-learn skill that ships in this repo, and whether it is also installed for Claude Code
// (./install.sh links it into ~/.claude/skills). The lesson stage works either way.
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const LEARN_SKILL_DIR = join(ROOT, "skills/pr-learn");
export const learnSkillInstalled = () => process.env.PR_LEARN_SKILL !== "repo" && existsSync(join(homedir(), ".claude/skills/pr-learn/SKILL.md"));

// The command the review stage starts with: Claude Code's built-in /code-review by default, run
// as `<command> <effort> <url>`. Set "inline" to use the built-in review instructions in
// stages.mjs instead (for a Claude Code version without /code-review), or any other slash command.
export const REVIEW_COMMAND = process.env.REVIEW_RELAY_COMMAND ?? "/code-review";

// The architecture stage: "auto" (on high effort or a change that carries a design signal), "always" or "off".
// Overrides `mode` in architecture-config.json.
export const ARCHITECTURE_MODE = process.env.REVIEW_RELAY_ARCHITECTURE || null;

// Open a file or URL in the default browser, on macOS, Linux or Windows. Failures are ignored.
export function openPath(target) {
  const [cmd, args] = process.platform === "darwin" ? ["open", [target]]
    : process.platform === "win32" ? ["cmd", ["/c", "start", "", target]]
    : ["xdg-open", [target]];
  execFile(cmd, args, () => {});
}
