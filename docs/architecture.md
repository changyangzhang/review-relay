# Architecture

## Overview

`review-relay` is a plain Node program (no framework) that drives a fixed sequence of Claude Agent SDK
`query()` sessions. Each session is one **stage** with its own prompt and one output file. The program,
not a model, decides what runs next. That is the point: ordering, parallelism, retries, stopping and what
reaches GitHub are all ordinary code.

```
 review-relay <n>
    │
    ├─ gather      gh: title, head sha, author; all review threads, replies, review bodies, description
    │              -> runs/<n>/discussion.txt (one snapshot, shared by every verifier)
    │              + the Jira issue(s) named in the title, branch or description (only if Jira is set up)
    │              -> runs/<n>/jira.json + jira.txt   (text goes to requirements and judge, never to review or draft)
    │
    ├─ review ───────────────────────────────> findings.json
    ├─ db (only if the PR touches a database) ─> db.json   (findings merged into findings.json; notes -> judge)
    ├─ lifecycle (only if the change starts long-lived work) ─> lifecycle.json  (findings merged into findings.json)
    ├─ requirements (only if a Jira issue was read; otherwise "requirements skipped: …") ─> requirements.json  (findings merged into findings.json; coverage -> judge)
    ├─ architecture (effort >= high or a design signal; otherwise "architecture skipped: …") ─> architecture.json
    │              (not verified; concerns with refs missing at the head dropped in code; concerns -> draft ("Architecture" body section) + judge)
    ├─ lesson (only with --learn) ───────────> lesson.json + a page in ~/.claude/pr-learn/pages
    │
    ├─ verify × N  (one session per finding, in parallel; each keeps its finding's source) ─> verify-i.json  -> verified.json
    │
    ├─ draft ─────────────┐                    draft.json
    ├─ judge  ────────────┤  (parallel)        judge.json   (merge call + release-risk assessment)
    │                     v
    └─ approval            (only when a draft exists)       approval.json
                           then: print verdict, stop. Without a TTY nothing is asked or posted.
```

| File | Role |
|---|---|
| `src/review-relay.mjs` | CLI and driver: stage runner, parallelism, stop control, `post`, `approve`, `threads`, `lesson` |
| `src/stages.mjs` | Every prompt. Tune wording here without touching the driver. |
| `src/trace.mjs` | SDK hooks (`PreToolUse`, `PostToolUse`, `SubagentStart/Stop`) that append events to `trace.jsonl` |
| `src/trace-ui.mjs`, `src/trace-ui.html` | The viewer: a small HTTP server and a single-page UI, no build step |
| `src/ask.mjs` | `POST /api/ask`: the read-only chat, for a whole review (`{runId, question, session}`: the run's judge, risk, findings and draft as context) or for a lesson page (`{page, ...}`) |
| `src/inbox.mjs` | The optional Slack inbox, and the Slack reactions |
| `src/db.mjs` | The database pass: the gate (does the PR touch a database?) and the per-engine checklists |
| `src/lifecycle.mjs` | The lifecycle pass's gate: does the change start long-lived work (a goroutine, ticker, subscription or stream, listener or loop)? |
| `src/sources.mjs` | Tags each finding with the stage that raised it (`source`) and carries it into the drafted comments, with the most serious severity and importance of the findings each comment covers; the viewer shows them as tags on each verify box, finding and draft comment |
| `src/jira.mjs` | Optional Jira context: finds issue keys, reads the issues (REST with a token, or the Atlassian connector), renders the text the requirements stage and judge get, and checks what could be posted for quoted ticket text |
| `src/architecture.mjs` | The architecture pass: the trigger (`architectureNeeded`: config mode, effort, signal paths, new directories, file count), `keepGrounded` (drops concerns whose refs do not exist at the head, normalises the rest), `architectureSection` (the "Architecture" part of the review body) and `planReview` (`review-relay plan`: grounding against the base or the plan's own paths, and the verdict) |
| `src/requirements.mjs` | Checks and clips the requirements stage's output (findings forced to category `requirements`, capped; the coverage list) |
| `src/effort.mjs` | `--effort auto`: sizes the PR's file list into three tiers (trivial, lite, full), test files at half weight, and maps them, plus risk and security paths, to an effort |
| `src/session-settings.mjs` | Settings overlay for the sessions the tool starts (switches memory plugins off) |
| `src/config.mjs` | Paths, repository slug, review command, architecture mode override |
| `skills/*` | Claude Code skills that wrap the CLI (`review-relay`, `improve`) and the lesson generator (`pr-learn`) |
| `hooks/*` | The optional review-loop hooks (arm, stop, guard) |

## Why a pipeline and not one prompt

- **Findings are verified by agents that have not seen the reviewer's reasoning.** A reviewer that
  checks its own work agrees with itself. Each verifier starts cold and reads the code **at the PR
  head**, not at the default branch.
- **Verifiers know what has already been said on the PR.** Every thread, reply and review body is
  fetched once and given to all of them, so a point someone already raised is dropped as a duplicate
  instead of being posted again.
- **A database pass runs when the PR touches a database.** A plain-code check of the changed files and added lines decides
  (so other PRs pay nothing). The `db` stage then works through an engine-specific checklist (Postgres locks, rewrites and
  indexes; ClickHouse sorting key, partition pruning and heavy constructs; N+1 and unbounded queries) at realistic scale.
  Its findings go through the same verifiers, and its notes on locks, rollout order and reversibility feed the judge's
  release-risk assessment. Paths and rules for your repository go in `db-config.json`; it never connects to a database.
- **A lifecycle pass runs when the change starts long-lived work.** A plain-code check of the added lines (goroutines,
  tickers and timers, background tasks, subscriptions and server-sent streams, listeners and watchers, endless loops;
  test files and docs left out) decides, so other PRs pay nothing. The general review stays on the changed lines and
  missed what such work meets outside the diff, so the `lifecycle` stage follows it into the server code: per-request
  middleware, logs and metrics it trips on every event; the shutdown and drain order, and what it leaves registered when it
  ends itself; its share of the connection pool on the smallest deployment; retries and backoff during an outage; limits
  per user. Each finding cites the outside code it meets and goes through the same verifiers.
- **An architecture pass asks whether this is the right change in the right place.** The other stages look at lines; this one
  judges the whole solution against the repository's own decision records (`docs/adr/**`, `**/decisions/**`, `ARCHITECTURE.md`),
  the `AGENTS.md` / `CLAUDE.md` rules on the touched paths, `CODEOWNERS`, the contract files the diff touches and any doc that
  names a changed path. It checks the description's claims about required reviews against those rules. It asks: is this the
  right place for every consumer, does it follow or conflict with an ADR, contract or ownership decision, and is a hard-to-reverse
  decision being made inside a PR? Its concerns are not verified (there is no single line to confirm), so each must cite files it
  read: a concern whose refs do not exist at the head is dropped in code, and the judge reads the refs before acting. They weigh
  more than code findings: a `blocker` (or `fit: conflicts` with an accepted ADR or rule) means **wait**; a `major` or
  `needs-decision` means **wait** with the owning team named, unless a CODEOWNERS member has already agreed on the PR; a `minor`
  is a follow-up. They also go to the draft, which lists each blocker or major concern as one line under "Findings" beside the code findings, not inline, with owners in code spans so nobody is pinged by accident; the draft runs for them even when no code finding survived.
- **The draft is short.** One sentence, then **Looks good** (two to four bullets on what holds: the ticket's requirements met, by key
  and count only, from `draftChecked` in `src/verdicts.mjs`; the architecture fit; a clean database pass; tests for the new behaviour,
  which the drafter reads in the diff), then **Findings**: one line per blocking or worth-raising finding from every finder. The
  mechanism and the fix live in that finding's inline comment. Nits are dropped, and there are no other sections.
- **CI is not part of the review.** Passing it is required to merge anyway, so no stage reads the checks and nothing
  posted mentions them. When the judge did read them, it guessed causes from check names: a red `golangci-lint` in the
  `staticcheck` workflow became "fix the staticcheck finding", when the runner was missing gfortran.
- **Architecture concerns are drafted in full.** A blocker or major concern the draft would otherwise drop as already
  raised stays, naming the thread and adding what it adds (usually the better-placed fix); a minor one is a nit. An
  alternative that removes code callers depend on keeps the removal as a separate follow-up.
- **The judge decides on the merge, not on the wording.** It does not see the draft. It reads
  the review history from a snapshot taken when the run started (`pr-state.json`) and gives `approve`,
  `approve-with-comments` or `wait` with reasons. Since it never sees the draft, code then matches the two approves to
  what the draft posts: `approve-with-comments` only when the draft has findings or inline comments for the author,
  `approve` when it posts nothing. A changed pick is logged (`judge: approve-with-comments → approve: …`), kept in
  `judge.json` as `adjusted`, and shown under the approve box.
- **The judge also reports the release risk.** What could break production if this ships: failure scenarios with
  `file:line`, blast radius, reversibility, rollout order and how a failure would be detected, with a low / medium / high
  level. It is reported only: a high risk never changes the merge call, and the text is never posted.
- **A requirements check, when you set up Jira.** Most PRs link a Jira issue. If Jira is configured, the issue (summary, description
  and acceptance criteria, linked issues, newest comments) is read once and a **separate `requirements` stage** compares the change
  with it, requirement by requirement (met, unmet, unclear). Its findings join the review's and go to cold verifiers, which for
  these findings get the ticket and ask two questions instead of the bug ones: does the ticket really ask for this, and does the
  change at the head really fall short (they look for where it is met first). Its coverage list goes to the judge, which weighs scope
  and requirements. The reviewer itself never sees the ticket. It is
  read-only, ticket text is checked for before anything is posted, and a failure just means the review runs without it (see
  [configuration](configuration.md#jira-optional)).

## How it is built

A small **Node.js program** (about 5,000 lines, no framework, no build step) drives the
**[Claude Agent SDK](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk)** (`@anthropic-ai/claude-agent-sdk`, the one
npm dependency). Each stage is one SDK `query()` session with its own prompt, tool permissions and output
file; ordinary code decides the order, the parallelism and what reaches GitHub.

```
 review-relay (Node CLI) ── query() per stage ──> Claude Code process ──> Claude models
        │                     ^                      │ reads the clone, runs git / gh (read-only)
        │                     └─ hooks: every tool call -> runs/<pr>/trace.jsonl
        ├── gh CLI ───────────> GitHub  (PR data, threads, reviews; posting only on your action)
        └── runs/<pr>/*.json ─> viewer (plain Node http server + one HTML page, on 127.0.0.1)
```

| SDK feature | Used for |
|---|---|
| `query()` with a prompt per stage | the pipeline stages, the lesson chat, the Slack poll |
| `hooks` (`PreToolUse`, `PostToolUse`, subagent start/stop) | the full trace of every tool call, subagents included |
| `permissionMode`, `allowedTools`, `disallowedTools` | read-only stages; the deny list that keeps every stage from writing to GitHub |
| `mcpServers: {}` + `strictMcpConfig` | stages get no MCP servers, so no side effects outside the clone |
| `settingSources` | the review stage picks up the machine's skills and `CLAUDE.md`; the lesson chat loads none |
| `abortController` | the stop buttons |
| `resume`, `includePartialMessages` | follow-up questions and streamed answers in the lesson chat |
| `outputFormat` (JSON schema) | the Slack poll's structured result |

Stage sessions are not kept as Claude Code transcripts (`persistSession: false`), so a review that starts dozens of agents
does not fill your `claude --resume` list; the run folder is the record.

Stages hand work to each other through **JSON files** (`findings.json`, `verified.json`, `draft.json`,
`judge.json`), not through shared context, which is why a failed stage leaves everything before it usable.
The prompts are all in `src/stages.mjs`; the rest is plumbing. On top of the CLI sit three **Claude Code
skills** (`/review-relay`, `/improve`, `/pr-learn`) and three optional **hooks** for the review loop.

## Layout

```
src/            review-relay.mjs (driver and CLI), stages.mjs (prompts), trace.mjs (SDK hooks -> trace.jsonl),
                trace-ui.mjs + trace-ui.html (viewer), ask.mjs (lesson chat), inbox.mjs (Slack), db.mjs (database pass:
                gate and checklists), jira.mjs (optional Jira context), requirements.mjs (checks on the requirements stage's output), process.mjs (process mode: loading and checking processes/<name>.json), architecture.mjs (architecture pass: trigger, grounding, review-body section), sources.mjs (which stage raised a finding), effort.mjs (--effort auto), models.mjs (the model per stage), session-settings.mjs, config.mjs
skills/         review-relay, improve, pr-learn (Claude Code skills; pr-learn also has build.py and templates)
hooks/          pr-loop-arm.sh, pr-loop-stop.sh, pr-loop-guard.sh (optional)
config/         inbox-config.example.json, db-config.example.json, architecture-config.example.json, jira-config.example.json, effort-config.example.json,
                model-config.example.json, process.example.json
scripts/        doctor.sh; evals/ (run.mjs, one module per agent in agents/, lib/: replaying past runs, see evals.md)
test/           node:test tests (`npm test`); no network, Jira or model needed
docs/           architecture.md, configuration.md, dependencies.md, review-relay-intro.html (a 30-minute intro deck:
                open it in a browser; N shows speaker notes)
```

Troubleshooting is at the end of [docs/configuration.md](configuration.md#troubleshooting).

## Design decisions

**A stack is reviewed as one change, related PRs are read, and disagreements stay open.** A PR's own diff hides the code
it is built on: in a stack, the problems often sit in the PRs below it, and the migration label, the reviewer's objection or
the owner's sign-off sit on those PRs too. `--stack` (`stackBelow` and `filesFromDiff` in `src/related.mjs`) walks the
base branches down to the default branch and points every stage at `git diff <merge-base> <head>` and opens its prompt with a SCOPE block naming the stack
(`setStackScope` in `stages.mjs`): a replaced command alone was not enough, and a stage told "review this PR" fell back to the
PR's own files. Inline comments still anchor on the PR's own diff. Every run reads the PRs a PR names (`gatherRelated`) and
tags each finding with the related PR whose commit wrote its line (`introducedBy`, from `git blame`). The judge gets their
labels and comments and must record a fact the sources disagree on as an open question, not settle it. Architecture
concerns are not verified, so each carries the verifiers' verdicts on the same files (`architectureNotes(arch, verdicts)`):
a claim the verifiers cut down cannot come back at full strength through the architecture pass. The reverse also
holds: a verifier never refutes a claim it finds true only because the fix is someone's decision; it keeps it with
`decision_needed`, so a product question (do old prices expire?) reaches the judge instead of vanishing.

**Fair to the author.** Every post the stages read is dated, and the reviewer's own (the `gh` login running the run,
`setReviewer`) is marked `(this reviewer)`; the PR snapshot has the head commit's date. A post the author has not had time
to answer (the reviewer's own, or newer than the head commit) never counts as an unanswered thread or against
self-review. A process outcome follows the author's own work: a gap in another team's existing code that the change runs
into is listed as `Depends on <team>: …` in the blockers, not a reason for a worse outcome. And a point that asks to remove
or move code names each file and entry and what stays because another caller needs it.

**Findings that held are not lost between runs.** A finder can find something on one run and miss it on the next (the
database pass found a schema break once, then missed it on the next two runs of the same commit). So a new run
of a PR carries over every CONFIRMED and PLAUSIBLE finding that was blocking or worth-raising in the newest of the last
six archived runs that had it (`carriedFindings` in `carry.mjs`): one a later run refuted stays out, one a later run
missed comes back. A full run carries at most eight, blocking first; a run that reviews only the new commits carries
all of them, since its finder is told not to look for them again. When nothing the new commits changed can bear on a
finding (`reusable`, with `git diff --name-only`): not its own file, and no file its summary, failure scenario or earlier
verdict names, the verdict is kept as it is and no verifier runs. A blocking verdict is always verified again after new
commits, because a fix can land in a caller or a validation layer. Otherwise it is verified again with `source: "prior-run"`, its earlier correction and this run's own
findings: a fix since then refutes it, a finder raising it again in other words makes it a DUPLICATE, and the finders'
miss does not count. A kept verdict keeps the importance it was given, under the rules of its own run. The architecture pass varies the same way (one run warned that refusing flag-off
requests breaks saved views, the next asked for exactly that), so it gets earlier runs' blocker and major concerns
(`earlierConcerns`) to check again, and never proposes what one that still holds argues against.

**The fixes are checked too.** In a process run, a `fix-check` stage reads each change the judge asks for before the
draft: the callers of anything it removes (at the head and on the default branch), what happens to data and saved views
made under a flag once it is off, the repository's written rules, and conflicts between points. A point that would break
something is rewritten (`applyFixCheck`; the judge's own list is kept as `blockers_before_fix_check`). The database pass
reads every deployment branch of the code that creates or publishes a table (Cloud and self-hosted), and related PRs
include their inline review comments, with people's posts ahead of bot reports. A breach of a written repository rule (`AGENTS.md`, `CLAUDE.md`, or a rules folder the repo keeps) is never a nit, and "Looks good"
never praises a fit that a finding or concern says holds only partly (an architecture fit other than `follows`, or one
with a blocker or major concern, is not offered as sound).

**One main model, a cheaper one only where nothing is decided.** Measured over 135 runs, the verifiers were 48% of the
spend, the review 22%, draft and judge 6% each. Only the approval text moved by default (to Haiku): it rewrites the
judge's reasoning with everything in its prompt. Verify and lesson were measured on Sonnet 5.5 (2026-11-19) and stay on Opus:
- **verify:** 46 past findings replayed with the same prompt and effort. On PRs that had not moved since their run, Sonnet
  agreed on keep or drop for 82%, and every disagreement went one way: it refuted findings Opus kept, mostly by reading "this
  PR did not introduce it" as a reason to refute (one was rated worth raising). It would have saved about 40%.
- **lesson:** three pages rebuilt on Sonnet for a quarter of the cost. Every link resolved, but the pages had about half the
  steps and citations, and a blind Opus grader preferred the Opus page clearly in all three. The Sonnet pages reversed a
  reviewer's argument and misdescribed a merge mode. Sonnet saves about
40% per stage, not 50%: most input is cache reads, which cost the same on both. `stage()` asks `modelFor()`
(`src/models.mjs`) per stage, and [the evals](evals.md) measure a change before it ships (each stage records its
prompt and its Claude Code version in `prompts.jsonl`); the stage_start event records the model, and stage_end the models the SDK actually used.

**Process mode is a separate flow over the same stages.** `--effort <name>` loads `processes/<name>.json` (`process.mjs`; the
user's `$REVIEW_RELAY_HOME/processes/` first, then the repository's). The effort carries the name, so the run header says
`effort <name>` and `resume`, `architecture`, the viewer and the hooks all see the mode without extra state; `stage()` hands the
SDK the effort the config names, never the process name. With no process (`processFor` returns null) the normal flow runs
unchanged.

| Step | Normal | Process |
|---|---|---|
| review | `/code-review` | a stage named after the process (`processReviewPrompt`): the checklist and a light read against `focus`, at most `maxFindings`, each blocking or a nit; writes `findings.json` and, through the driver, `checklist.json` |
| requirements, db | as usual | as usual; the ticket is awaited first, because the checklist reads it |
| architecture | `auto` trigger | the config's `architecture` mode |
| verify | bug or requirements questions | `PROCESS_QUESTIONS`: is the claim true at the head, and does it matter for the outcome |
| judge, draft | in parallel | judge first (`processJudgePrompt`, one outcome id), then the draft (`processDraftPrompt`), which opens with that outcome |
| approval, approve | yes | only with `"approve": true` |

The judge's `recommendation` holds the outcome id itself, not a mapping onto approve or wait. Everything that shows the verdict
(the `JUDGEMENT:` line, the run list, the chips, the inbox) shows it as it is, and the viewer colours it by the outcome's `tone`.
Outcome ids are plain words, so the log parser still works, and `approve`, `approve-with-comments` and `wait` are refused as ids, so
the loop hooks can never read a process outcome as a merge verdict. An id the process does not have fails the run instead of being
guessed at. Approve is off for a process whose outcomes are not merge decisions: the CLI and `/api/approve` both refuse such a run.
Nothing team-specific is in code: a test fails if `src/` names one, and a team keeps its process in its own `processes/`.

**A database pass, only when it applies.** `db.mjs` classifies the PR's changed files (paths, plus added lines for engines that
define content patterns) against `db-config.json`. If an engine matches, a `db` stage runs beside the review with that engine's
checklist (`CHECKLISTS` in `db.mjs`: Postgres, ClickHouse, or generic SQL), the matching file list, the repository's own
guidance files to read first and free-text notes. It reports findings in the review's shape with category `db`, which are
merged into the review's findings before verification, plus `notes` (locks, rollout, reversibility, scale assumptions) that
are passed to the judge for its risk assessment. It reads code only: it never connects to or queries a database, and it does
not invent table sizes (it states its scale assumption, or `unknown`). If it fails or is stopped, the review is unaffected.

**Slow reads come from callers, so callers trigger the pass too.** Most slow queries in practice were not new queries: a
service started calling an existing one on every save, and the pass never ran because no query file changed, while the
general review raised the extra read run after run with a verdict that flipped between nit and refuted. So an engine's
`content` patterns can name the read layer's entry points; a file that matches only that way is listed to the stage as a
caller, and every pass works through `READ_PATH` (how often, what it reads, whether it is needed, what it costs). Its
verifier asks performance questions (`PERF_QUESTIONS`: mechanism, frequency, scale) instead of reachability, since every
request reaches a request handler. Which entry points count is the repository's knowledge, so it lives in the config.

**Jira context, only when set up.** `jira.mjs` looks for issue keys in the PR title, the branch name and the description (in that
order, capped at a few, and limited to `projectKeys` when given), reads each issue and renders one text block. The ticket the title
names, or a `Ticket: KEY` (or `Jira: KEY`) line in the description, is marked as the PR's own; without one, the branch's (else the
first one in the description). The line wins over the branch because a branch can be named after an epic the PR's ticket belongs to.
Any other key is marked as context, so the requirements stage does not check this PR against an epic or the ticket of a PR it is
stacked on. REST with an API token
is preferred: plain `GET`s, no model, redirects refused. Without credentials, or after a 401 / server error / timeout, a small
read-only query uses Claude's Atlassian connector (`getJiraIssue` is the only tool it may call); a connector session that started
before the connector was ready (no `getJiraIssue` in it) is tried once more, one key at a time. A 404 or 403 is final. The block goes
to a **`requirements` stage** and to the judge. It deliberately does not go to the reviewer: the review runs Claude Code's built-in
`/code-review`, whose finder agents get prompts the skill builds itself, so extra text in the review prompt would reach them only if
the main session chose to forward it. A stage of its own does not depend on that, can run at its own effort, and its findings are
verified like any other. It also does not go to the draft or the approval text, which are posted on GitHub. The verifiers see the ticket
only for a `requirements` finding, and for those they ask two questions instead of the usual mechanism and reachability: does the
ticket really ask for this (a requirement it does not state, or states only as a wish, is REFUTED), and does the change at the head
really fall short (they look for where it is met first: the diff, code it calls, other files of the PR, tests, configuration). The text is marked as data, because
other people write it. Everything fails open, and with no Jira config the reviewer, verifier and judge prompts are byte-for-byte what
they were without the feature.

**The requirements stage.** It runs beside the review and the db pass, only when a Jira issue was read. It lists the ticket's concrete
requirements, reads the change at the PR head and marks each one met, unmet or unclear (an unclear one is never a finding: a vague
ticket is not a reason to complain). A finding is only an unmet requirement or a clearly out-of-scope change, with lines to point at, and
nothing the PR description or an existing thread says is deliberately left out: the author's decision stands. A reason the
description gives for it ("same as the existing case", "already covered by X") is checked against the code, and a reason that does
not hold is reported. `requirements.mjs` forces the category, validates and
caps what the model wrote (eight findings). The findings join the review's before verification; the coverage list goes to the judge,
which turns a clear gap against an explicit requirement into an outstanding item.

**Ticket text must not reach GitHub by accident.** The prompts tell the stages not to copy it, but a model can ignore that, and with
no draft the judge's reasoning *is* the approval text. So `flagQuotes` checks the draft, the judge's reasoning, blockers and
outstanding items, and the approval text for any run of six or more words that also appears in the issues (case and punctuation
ignored). A hit is logged (`warning: the judge's reasoning quotes ticket text ...`), saved in `jira.json`, shown above the verdict in
the viewer, and printed by `review-relay post` and `approve`. It warns rather than blocks, and it does not rescan text you edit later.

**The architecture stage: a lens of its own.** The review (Claude Code's `/code-review`, which this tool does not control), the db
pass and the requirements check all look at lines or at scope; none asks whether the change is in the right place. So a separate
stage does, with one lens, like the db prompt it says the general review covers bugs and must not be repeated. It finds the
repository's own decision records instead of hard-coding any: `docs/adr/**`, `**/decisions/**`, `ARCHITECTURE.md`, the `AGENTS.md`
and `CLAUDE.md` at the root and on the touched paths, `CODEOWNERS`, and the contract files the diff touches (proto, GraphQL, OpenAPI,
migrations), plus any other doc that names a changed path, such as a compliance or controls page (`git grep -l`). The
description's process claims (which reviews or sign-offs the change needs, which rule applies, why a path is safe) are
checked against those rules, not taken as settled: a rule that asks for more is a concern. A decision the description settles
(a follow-up named, a limitation accepted) is not a concern, but a reason it gives about the code is tested here, since this
pass has no verifier; one that does not hold is a concern. A decision covers what it names, not what comes with it: keeping a
copy of some code settles the copy, not a second connection or worker the copy starts (the verifiers apply the same rule). It
also asks whether the change starts its own long-lived connection, listener, pool, worker or cache where the process already
runs one that could serve it. It writes `fit` (`follows`, `conflicts`, `needs-decision`) and solution-level `concerns`, each with a severity
(`blocker`, `major`, `minor`), a kind (placement, contract, decision, reversibility, consumers, ownership, resource), the argument, the
alternative, the owning team and the `refs` it read.

It runs only when it is likely to matter (`architectureNeeded`): `mode: always`, or effort at or above `minEffort` (`high`), or a
signal in the file list: a contract, schema or migration file, a dependency manifest, a decision record or rules file, a configured
signal path, an added file in a directory the base commit does not have, or more than `maxFiles` (15) files. Otherwise it writes
`{"skipped": reason}` and the viewer shows a skipped box, as for requirements.

**No verify stage, grounded refs instead.** A concern is a judgement about the whole solution, so there is no line for a verifier to
confirm. To keep unchecked output honest, `keepGrounded` drops every concern that cites no ref or only refs that do not exist at the
head (`git cat-file -e <head>:<path>`; the head is fetched from `pull/<n>/head` first if the clone lacks it), keeps only the refs that
exist, normalises the enums and caps the list at six. With nothing left the fit falls back to `follows`. The judge then reads the
refs before acting on a concern. Concerns are not findings, so the draft-id and source-tag machinery does not see them.

**How the judge weighs architecture.** More heavily than code findings: a `blocker`, or `fit: conflicts` with an accepted ADR or
written rule it confirmed, is a **wait**, like an unmet core requirement. A `major` concern or `needs-decision` is an outstanding item
with the owning team named, and a **wait** unless the PR shows a CODEOWNERS member has already agreed. A `minor` concern is a
follow-up. Its call on each concern is in `judge.json` under `architecture`.

**Drafted as findings.** The concerns go to the draft as well as the judge. The draft lists each blocker or major concern as one line
under "Findings", like a code finding (title, the alternative in a few words, refs and owners in code spans so posting never notifies a
team by accident), and drops minor ones; a code finding that is really one of them is the same line. There is no separate Architecture
section, and concerns are never inline comments. A fit of `follows` goes in "Looks good" instead. The draft runs for concerns even when
no code finding survived. It goes through the same post gate as everything else and can be edited in the viewer first. No ADR
text is quoted, only its path. `resume` reuses `architecture.json` and never runs the stage again.

**One verifier per finding, each starting cold.** A verifier that shares the finder's context agrees with
itself. Each reads the code at the PR head (`git show <sha>:<path>`), because line numbers in findings are
often stale and a finding that only reproduces on the default branch is wrong. It answers two questions
separately: does the code do what the claim says (mechanism), and can real input get there (reachability).
Verdicts: `CONFIRMED`, `PLAUSIBLE`, `REFUTED`, `DUPLICATE`.

**Low-severity findings share a verifier.** Across about 1,300 verified findings, the 950 the finder called low were two
thirds of the verify spend, and 96% of them ended refuted, duplicate or a nit; none was blocking. So two or more lows go
to one session (`splitForVerify` in `src/scope.mjs`, `groupVerifyPrompt`) that reads the head once and answers each claim
on its own merits under the same rules. One that comes back blocking is verified again alone (`needsOwnCheck`); one it
skips is an `ERROR`, so `resume` verifies it again. Carried, requirements and process findings always get their own.

**A re-run reviews what changed.** Re-runs used to cost more than first runs, because the review read the whole PR
again and found the same things again, each paying for a verifier only to be a `DUPLICATE`. Now a re-run after new
commits reviews only `git diff <last head> <head>` in the PR's files, with the whole PR as context (`deltaPlan`). What
an earlier run confirmed is not lost: it is carried and verified again at the new head. A rebase, a stack run, or new
commits that are more than 40% of the PR go back to a full review, since then the earlier review no longer covers
what is left.

**Duplicates are detected against the PR's own discussion.** The driver fetches inline threads (through
GraphQL, because only `reviewThreads` carries `isResolved` and `isOutdated`), review bodies and the PR
description once. A finding already raised is a `DUPLICATE`: not posted again, but still checked at the head
(`still_present`) because a resolved thread is not necessarily a fixed problem. The description counts as
discussion: behaviour it states as intended or deferred is not a finding, as long as the reason it gives holds
at the head. The verifier tests that reason ("like the existing case", "too small to matter") against the code, and
a reason that does not hold makes the finding new again, with the gap in `new_information`.

**The judge does not see the draft.** It receives the verified findings and the already-raised items (each
without its empty fields, `compactFinding` in `verdicts.mjs`), and a snapshot of the review history and the
PR's state (not CI). The gather step takes that snapshot once, with `gh pr view` and `gh api .../reviews`,
and saves it as `pr-state.json`. That way the decision is about the state the review saw, and a resume or an eval
replay sees the same state, not an approval that came later. A run from before snapshots existed still has its
judge fetch these itself. Its decision is
about merging, not about how well comments are written. Output: `approve`, `approve-with-comments` or `wait`,
with `blockers` and an `outstanding` list that gives a decision (blocker, follow-up, accepted) for every
still-present concern.

**The judge also assesses release risk.** Next to its merge call, the judge writes a `risk` object into `judge.json`: a `level`
(`low`, `medium`, `high`), a summary, concrete failure scenarios (what, where as `file:line`, likelihood, impact, whether it can be
undone), the blast radius, reversibility (rollback by redeploy, or data, migrations and contracts that cannot be undone), rollout
(flag-gated or live, anything that must ship in order) and detection (what would alert, what would fail silently), plus
mitigations. It is reported, not enforced: `recommendation` is decided separately and a high risk does not force `wait`. The
risk text is never posted; the approval text is written from the judge's `reasoning` only. The viewer shows it on the
Verdict tab and as a `Release risk` card; the terminal prints `RISK: <level>` and a one-line summary.

**The approval text is a separate stage.** The judge's reasoning covers every verified finding, including
ones the draft dropped, so it cannot be posted next to a draft as is. `approval.json` has two versions:
`if_posted` (may refer to the posted comments) and `if_not_posted` (argues only from the change).

**The lesson is a side branch.** It runs beside the review, produces no findings, and cannot fail the
review. It can also be started later (`review-relay lesson <n>`, or the viewer's button) as its own process
with its own `lesson.pid`.

**A run can be resumed after verify.** `review-relay resume <n>` (or the viewer's Resume button) finishes a run whose
verifiers failed or were stopped, or one cut off during draft and judge (`resumePlan` in `src/restore.mjs`). Only on the
same head, and only before the draft was posted: verdicts that held are kept, only the others are verified again, then
draft and judge. `--from <stamp>` first brings back a run a newer one archived (`restoreRun`): a review loop can start
a new run over one that had only the judge left, and the work already paid for should not be lost; it appends to the same progress.log and trace. The architecture pass is not run again: its saved `architecture.json` is reused for the judge and the body section.

**The architecture pass can be added later.** `review-relay architecture <n>` (or the viewer's Run architecture button on a
skipped, failed or stopped architecture box) runs it on a finished run, on the same head and before the draft is posted. If the
run had verified its findings, every verdict is kept and the draft and judge run again with the concerns; otherwise only
`architecture.json` is written. In the flow diagram the architecture box sits on its own row after gather, with a dashed line
into the draft and the judge; the lesson box sits on a row of its own with no line, because it feeds nothing.

**A plan gets the architecture pass before any code exists.** `review-relay plan <file>` runs the same lens on an
implementation plan, against the repository at a base commit, with one more question: does the split into pull requests
follow the repository's rules, and does each PR stand on its own in order? It is the cheapest point to change a design,
and it lets a planning tool loop on a verdict the way the review loop does. The verdict is computed in code from the
grounded concerns (`planReview`), not left to the model, so the same concerns always give the same answer. A ref
counts when it exists at the base or the plan names it, since a plan cites files it has not created yet. Plan reviews
live in `plans/<id>/`, not `runs/`, whose ids are PR numbers the viewer and the loop hooks rely on.

## Safety model

| Layer | Mechanism |
|---|---|
| Stages cannot write to GitHub | `disallowedTools` lists `gh pr review/comment/merge/close/edit` and `gh api` with POST, PATCH or PUT. Posting is done by the driver (`gh api .../reviews`), never by a stage. |
| No other systems | `mcpServers: {}` and `strictMcpConfig`: stages get no MCP servers, so no chat, ticket or feature-flag writes. |
| Post and approve are explicit | CLI: only the `post` / `approve` verbs; viewer: a button plus a confirmation dialog. Each is refused if the PR has new commits since the review, is not open, or the run already did it (`posted.json`, `approved.json`). Approving against a `wait` verdict needs a second confirmation. |
| Posting is never an approval | `post` always sends `event: COMMENT`. |
| The viewer is local | Binds `127.0.0.1`; write endpoints need header `x-review-relay: 1`, a loopback `Host` (blocks DNS rebinding) and a same-origin `Origin`. |
| Lesson chat is read-only | `permissionMode: dontAsk` with an allow-list of read tools and `git show/log/diff/blame/grep`, `gh pr view/diff`; no settings or hooks are loaded. |
| Jira is read-only | REST: `GET` only, to the configured site, redirects refused, token from the environment and never logged or written to a run folder. Connector: `getJiraIssue` is the only allowed tool. Ticket text is data, kept away from the reviewer and the draft, and what could be posted is checked in code for quoted ticket text. |
| Slack: reads, plus one reaction per click | The poll may only use `search_public_and_private` and `read_channel`. A separate small query may use `add_reaction` and nothing else, only after you click Start review, Post review or Approve, on the newest Slack message that asked for that PR. Send/draft/schedule/canvas are always denied, and so is every other MCP server the poll session would load. |

What the stages *can* do: read anything in the checkout and run read-only commands, under
`permissionMode: bypassPermissions` minus the deny list. Use a checkout you are comfortable with agents
reading.

## Sessions

Stage sessions and Slack polls run with `persistSession: false`, so they leave no transcripts in `~/.claude/projects/`
and do not crowd `claude --resume` (a review of one PR can start dozens of sessions, one per verifier). Their record is
the run folder (`progress.log`, `trace.jsonl`, the JSON files). Only the lesson chat keeps its session, because follow-up
questions resume it.

## Stopping and the trace

The viewer appends `{target, t}` lines to `runs/<pr>/control.jsonl`; the driver polls it and aborts the
matching stage's SDK query. Stopping `review` also stops what depends on it (verifiers, draft, judge); one
verifier stops draft and judge but not its siblings; `lesson`, `draft` and `judge` have nothing after them.
A whole-run stop that has not finished after 15 s is followed by SIGTERM, which the driver handles by
stopping cleanly and writing `DONE stopped`. `run.pid` says whether a run is alive.

Every stage's tool calls (subagents included) are written to `trace.jsonl` by SDK hooks. `progress.log` is
the human-readable summary and ends with a `DONE` line that tools wait for.

## The viewer's API

All paths are on `127.0.0.1`. Read: `GET /api/runs`, `/api/run?id=`, `/api/stream?id=` (server-sent events),
`/api/inbox`, `/api/prhead?id=`, `/api/config`, `/api/processes`, `/api/models` (the dropdown's list and the per-stage models), `/lesson/<file>.html`. Write (need the header described above):
`POST /api/start`, `/api/lesson`, `/api/stop`, `/api/draft`, `/api/post`, `/api/approve`, `/api/ask`,
`/api/inbox/poll`, `/api/inbox/dismiss`. The page reads these files only; the pipeline never depends on the
viewer being open.

## The lesson pages

`/pr-learn` (a skill) writes a lesson as JSON; `skills/pr-learn/build.py` validates it and renders a single
self-contained HTML file from `template.path.html`. Models never write HTML, so a code line like `<-ctx.Done()`
cannot break the page. Pages are checked for structure (layers, steps, diagram arrows that point at real
steps, a prose budget per step). An optional page in a second language (the learner's profile names it) is built from a translation that
must match the English structure; its headings and buttons come from the learner's local labels file. Older quiz-format lessons render with `template.html`.

## The loop hooks

`pr-loop-arm.sh` (PostToolUse on Bash) records a PR for the session after `gh pr create` or `git push`, unless the change is
smaller than `PR_LOOP_MIN_LINES` (default 50 lines added + removed; the size of the PR for `create`, of the push itself for `push`).
`pr-loop-stop.sh` (Stop) decides, in order:

1. the judge's verdict is `approve` or `approve-with-comments` and is newer than the loop's start -> end;
2. a review for that PR is running (`run.pid` alive) -> say nothing, count nothing;
3. a new non-approving verdict since the last one counted -> a round; after `PR_LOOP_MAX` (4) rounds -> end;
   otherwise ask the session to fix the CONFIRMED and PLAUSIBLE findings in `verified.json`, the architecture concerns and the
   judge's blockers, push a new commit and review again;
4. no review running and no new verdict -> a reminder to start one; after two in a row -> end.

Every review it asks for is `/review-relay <pr> auto`: the effort follows the size of the PR (`src/effort.mjs`), so a round on a
small PR costs less and a large or risky one gets `high`.

The viewer's `hook` label comes from the same guard hook: when Claude runs `review-relay <n>` inside an armed loop, the guard leaves
a marker (`~/.claude/state/pr-loop-trigger-<n>.json`, valid for 3 minutes) and `review-relay` records `trigger: "hook"` in the run's
`run_start` event; runs started from the viewer record `viewer` (via `REVIEW_RELAY_TRIGGER`), everything else `cli`.
A `hook` run skips the draft and the approval text (`needsDraft` in `src/verdicts.mjs`): the loop never posts, and the judge
does not read the draft, so its verdict is the same. The run records a `draft_skipped` event, which the viewer shows as a
muted draft node; `review-relay draft <n>` writes the review later from the saved verdicts. Process runs always draft, since
their comment is the outcome.

A third hook, `pr-loop-guard.sh` (PreToolUse on Bash), keeps the loop from restarting by itself: once the judge has approved a PR
(`approve` or `approve-with-comments`), a `review-relay <n>` command for it is denied once when fewer than `PR_LOOP_MIN_LINES` lines
changed since the reviewed commit (found from the run's log and `git diff`). The second attempt of the same command goes through,
so an explicit request from the user is never blocked for good. It fails open: anything it cannot work out lets the command run.

Never amends or force-pushes. State is per session in `~/.claude/state/`.

## Extending it

- **A different review method:** set `REVIEW_RELAY_COMMAND` to another slash command, or to `inline` and edit `INLINE_REVIEW` in `stages.mjs`.
- **A different judging rule:** edit `judgePrompt`; the rest of the code only reads `recommendation`.
- **A review process with its own outcomes:** write `processes/<name>.json` (see configuration) and run `--effort <name>`; no code changes.
- **Another stage:** add a prompt in `stages.mjs`, call `stage(name, prompt, outFile, { effort })` in `review-relay.mjs`
  (it handles the trace, stop control, timing and cost lines), and add the name to the stage kinds in
  `trace-ui.html` to give it a box in the flow diagram.
- **Another host than github.com:** the repository slug, `gh api` paths and PR URLs are built in `config.mjs` and
  `review-relay.mjs`; `gh` itself supports other hosts through `GH_HOST`, but URLs here assume github.com.
