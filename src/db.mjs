// Database pass: decide, from the PR's changed files and diff, whether it touches a database, and
// hold the engine-specific checklists the `db` stage works through. No model call here: this is
// the cheap gate that keeps the extra stage off PRs that have nothing to do with a database.
// Nothing in this file depends on one repository; the repository's own paths and rules live in
// db-config.json (see config/db-config.example.json).
import { readFile } from "node:fs/promises";

// Used when there is no db-config.json: any SQL-looking change triggers one generic pass.
export const DEFAULT_CONFIG = {
  engines: [{
    name: "sql",
    paths: ["**/*.sql", "**/migrations/**", "**/migrate/**"],
    content: [
      "\\bALTER\\s+TABLE\\b", "\\bCREATE\\s+(UNIQUE\\s+)?INDEX\\b", "\\bCREATE\\s+TABLE\\b",
      "\\bDROP\\s+(TABLE|COLUMN|INDEX)\\b", "\\bSELECT\\b.*\\bFROM\\b", "\\bINSERT\\s+INTO\\b",
      "\\bUPDATE\\s+\\w+\\s+SET\\b", "\\bDELETE\\s+FROM\\b",
    ],
    guidance: [],
    notes: "",
  }],
  ignore: ["**/*.md", "**/*_test.*", "**/*.test.*", "**/*.spec.*", "**/testdata/**"],
};

export async function loadDbConfig(file) {
  try {
    const user = JSON.parse(await readFile(file, "utf8"));
    return { ...DEFAULT_CONFIG, ...user, engines: user.engines ?? DEFAULT_CONFIG.engines };
  } catch (e) {
    if (e.code === "ENOENT") return DEFAULT_CONFIG;
    throw new Error(`cannot read ${file}: ${e.message}`);
  }
}

// ** crosses directories, * and ? do not.
export function globToRegex(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") { i++; if (glob[i + 1] === "/") { i++; re += "(?:.*/)?"; } else re += ".*"; }
      else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

// files: [{ path, patch }] as the GitHub API returns them (patch is absent for huge or binary files).
// Returns the engines the PR touches, each with the files that made it match.
export function classify(files, cfg) {
  const ignore = (cfg.ignore ?? []).map(globToRegex);
  const engines = [];
  for (const eng of cfg.engines ?? []) {
    const paths = (eng.paths ?? []).map(globToRegex);
    const content = (eng.content ?? []).map((s) => new RegExp(s, "i"));
    const hit = [], callers = [];
    for (const f of files) {
      const byPath = paths.some((r) => r.test(f.path));
      let byContent = false;
      if (!byPath && content.length && !ignore.some((r) => r.test(f.path))) {
        const added = String(f.patch ?? "").split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++"));
        byContent = added.some((l) => content.some((r) => r.test(l)));
      }
      if (byPath || byContent) hit.push(f.path);
      if (byContent) callers.push(f.path);
    }
    if (hit.length) engines.push({ name: eng.name, files: hit, callers, guidance: eng.guidance ?? [], notes: eng.notes ?? "" });
  }
  return { engines };
}

export async function fetchPrFiles(sh, repo, slug, num) {
  const { stdout } = await sh("gh", ["api", `repos/${slug}/pulls/${num}/files`, "--paginate",
    "--jq", ".[] | [.filename, (.patch // \"\"), .additions, .deletions, .status] | @json"], { cwd: repo, maxBuffer: 128 * 1024 * 1024 });
  return stdout.split("\n").filter(Boolean).map((l) => { const [path, patch, additions, deletions, status] = JSON.parse(l); return { path, patch, additions, deletions, status }; });
}

const CORE = `For every database change the diff introduces or makes worse, and every read it adds or moves onto a busier
path, say what happens at realistic scale.
State your scale assumption (rows, parts, QPS) and where it comes from: a schema or code hint you
read, or "unknown". Never invent a table size. Only report what this PR introduces or worsens, and
cite file:line.`;

// Reads are where most slow queries come from, and most of them are added from code outside the store: a service that
// starts calling an existing query on every request is as slow as a new query, without touching a query file.
export const READ_PATH = `READ PATH (every engine)
For each new or changed call that reaches the database, including a call from other code into an existing query:
- How often it runs: once per request, per row or item in a loop (N+1), per save, per poll or batch job, or once per
  deploy. Name the caller and cite it.
- What it reads: the table, and whether its filter uses the table's sort key or primary-key prefix, a partition key, or
  an index. How many rows or parts it scans, from the table definition or a code hint, or "unknown".
- Whether it is needed: the result already loaded by the caller, read twice, not cached when it could be, or wider than
  what is used (aggregating everything when one value is used, SELECT * for one column).
- What it costs the caller: added latency on a user-facing request, fan-out across tenants or projects, a timeout or
  memory limit it can hit.
A query added on a per-request or per-row path over a large table without a sort-key, partition or index filter is at
least medium. An unknown table size is not a reason to stay silent: judge by the table's role (a fact or time-series
table against a small lookup table) and say that you did.`;

export const CHECKLISTS = {
  postgres: `POSTGRES
- Locks and rewrites: statements that take ACCESS EXCLUSIVE or rewrite the table (ALTER COLUMN TYPE,
  ADD COLUMN with a volatile default, ADD CONSTRAINT CHECK or FOREIGN KEY without NOT VALID, SET NOT NULL
  on a big table), CREATE INDEX without CONCURRENTLY (and CONCURRENTLY inside a transaction block, which
  fails), DROP or RENAME of a column that code still running during a rolling deploy reads.
- Backfills and bulk UPDATE or DELETE in one transaction on a large table: long locks, bloat, replica lag;
  is it batched?
- Indexes: a new filter, join, ORDER BY or foreign-key column with no supporting index; duplicate or
  never-usable indexes; a partial index whose predicate the queries do not match.
- Reversibility and data loss: no down migration, DROP or a narrowing type change, a new constraint or
  default that existing rows may violate.
- Rollout order: must the migration ship before the code, or after? Is old code still compatible?
- Query code: queries inside loops (N+1), SELECT * on wide tables, no LIMIT or pagination, unbounded
  IN or ANY lists, long transactions that span an external call, inconsistent lock order, missing
  statement timeouts, isolation-level assumptions.`,
  clickhouse: `CLICKHOUSE
- Sorting key and partitions: do the new WHERE and GROUP BY columns line up with the table's ORDER BY /
  primary key prefix, or will the query scan every part? Is there a partition-key filter (usually a date)
  so partitions can be pruned?
- Heavy constructs: FINAL, JOINs (how large is the right-hand side; GLOBAL), IN with a big subquery,
  argMax or argMin over very large groups, DISTINCT or uniqExact on high-cardinality columns, ORDER BY
  without LIMIT, SELECT *.
- Schema changes: ALTER ... UPDATE or DELETE mutations (rewrite parts), MATERIALIZE of a new column,
  changing ORDER BY (needs a new table), a materialized view that adds cost on every insert, Nullable
  where LowCardinality or a default would do, partitioning too fine (too many parts), TTL changes.
- Query shape: one query per row or per request fan-out, result size and memory (max_memory_usage,
  max_rows_to_read), changed SETTINGS, many tiny inserts (too many parts) instead of batches.`,
  generic: `SQL (engine not named)
- Locks and table rewrites in migrations; backfills in one transaction; DROP or narrowing changes that
  lose data; missing down migration; deploy order between migration and code.
- Queries without a supporting index or sort key; full scans; queries in loops (N+1); unbounded lists;
  no LIMIT or pagination; SELECT * on wide tables; long transactions.`,
};

export function checklistFor(name) {
  const n = String(name).toLowerCase();
  if (/^(postgres|postgresql|pg|pgsql)$/.test(n)) return CHECKLISTS.postgres;
  if (/^(clickhouse|ch)$/.test(n)) return CHECKLISTS.clickhouse;
  return CHECKLISTS.generic;
}

// The part of the db stage's prompt that depends on what the PR touches.
export function dbSection(plan) {
  return CORE + "\n\n" + READ_PATH + "\n\n" + plan.engines.map((e) => [
    checklistFor(e.name),
    `Files that matched ${e.name} (${e.files.length}):\n${e.files.slice(0, 40).map((f) => `  ${f}`).join("\n")}${e.files.length > 40 ? `\n  … and ${e.files.length - 40} more` : ""}`,
    e.callers?.length ? `Of these, ${e.callers.length} add calls into the database from outside the ${e.name} code (they matched a call pattern, not a path); check each call's READ PATH:\n${e.callers.slice(0, 40).map((f) => `  ${f}`).join("\n")}` : "",
    e.guidance.length ? `Read these repository files first; they hold this repository's own rules for ${e.name}:\n${e.guidance.map((g) => `  ${g}`).join("\n")}` : "",
    e.notes ? `Repository notes for ${e.name}: ${e.notes}` : "",
  ].filter(Boolean).join("\n")).join("\n\n");
}
