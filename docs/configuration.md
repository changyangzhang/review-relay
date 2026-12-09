# Configuration

Nothing needs configuring to review a PR: run `review-relay <n>` inside a clone with `gh` logged in. This
page lists what you can change.

## Environment variables

| Variable | Default | Meaning |
|---|---|---|
| `REVIEW_RELAY_REPO` | current directory | The clone the agents use as working directory and read code from. |
| `REVIEW_RELAY_SLUG` | `gh repo view` in the clone | `owner/name`. Set it if `gh` cannot tell (a fork with several remotes, for example). |
| `REVIEW_RELAY_HOME` | `~/.review-relay` | Base folder for runs and the Slack inbox config. |
| `REVIEW_RELAY_RUNS` | per repository | Where run folders go, for every repository. Unset, `runs/` is the first reviewed repository's (named in `runs/.repo`) and any other's are in `repos/<owner>/<name>/runs`, so two repositories' PR numbers never share a folder; `review-relay runs-dir` prints the current repository's. |
| `REVIEW_RELAY_COMMAND` | `/code-review` | Review stage. The default is Claude Code's built-in `/code-review`, run as `<command> <effort> <url>`. `inline` uses the review instructions in `src/stages.mjs` instead (for a Claude Code that lacks `/code-review`); any other slash command works too. |
| `PR_LEARN_PAGES` | `~/.claude/pr-learn/pages` | Where lesson pages are written and served from. Set it for `build.py` and the viewer alike. |
| `PR_LEARN_HOME` | `~/.claude/pr-learn` | The learner's local pr-learn folder: `profile.json`, and `labels.<lang>.json` with the page's headings and buttons for a second language. |
| `REVIEW_RELAY_DB_CONFIG` | `$REVIEW_RELAY_HOME/db-config.json` | Database pass settings, see below. |
| `REVIEW_RELAY_ARCHITECTURE_CONFIG` | `$REVIEW_RELAY_HOME/architecture-config.json` | Architecture pass settings, see [Architecture pass](#architecture-pass-architecture-configjson). |
| `REVIEW_RELAY_ARCHITECTURE` | unset | `auto`, `always` or `off`: overrides `mode` in the architecture config for this shell. |
| `REVIEW_RELAY_JIRA_CONFIG` | `$REVIEW_RELAY_HOME/jira-config.json` | Jira settings, see [Jira](#jira-optional). |
| `REVIEW_RELAY_MODEL_CONFIG` | `$REVIEW_RELAY_HOME/model-config.json` | A model per stage, see [Models per stage](#models-per-stage-model-configjson). |
| `REVIEW_RELAY_GROUP_LOW` | unset | `0` gives every low-severity finding a verifier of its own instead of one shared verifier. |
| `REVIEW_RELAY_EFFORT_CONFIG` | `$REVIEW_RELAY_HOME/effort-config.json` | How `--effort auto` picks the effort, see [Effort auto](#effort-auto-effort-configjson). |
| `JIRA_BASE_URL` | unset | Your Jira site. Setting it alone is enough to switch Jira on (the config file is then optional). |
| `JIRA_EMAIL`, `JIRA_API_TOKEN` | unset | Jira Cloud credentials for the REST API. Read from the environment only, never from the config file. |
| `JIRA_PAT` | unset | A personal access token, for Jira Data Center or Server (sent as a Bearer token, REST API v2). |
| `PR_LEARN_SKILL` | unset | `repo` makes the lesson stage read the pr-learn skill from this checkout even when it is installed in `~/.claude/skills`. Without it the installed skill is used if present, and the bundled copy otherwise. |
| `PR_ASK_MODEL` | `claude-opus-5-5` | Model for the Ask Claude chat on lesson pages. |
| `REVIEW_RELAY_DISABLE_PLUGINS` | unset | Extra plugin ids (comma separated, e.g. `foo@market`) to switch off for the sessions this tool starts. Memory plugins named `claude-mem@…` are always switched off there, so a review does not log dozens of throwaway sessions into your memory store. |
| `REVIEW_RELAY_INBOX_CONFIG` | `$REVIEW_RELAY_HOME/inbox-config.json` | Slack inbox settings file. |
| `REVIEW_RELAY_DRY_RUN` | unset | `1` makes the viewer's post/approve/start/lesson endpoints report what they would do instead of doing it. Use it to try the page safely. |
| `PR_LOOP_MAX` | `4` | Loop hooks: rounds before the loop gives up. |
| `PR_LOOP_MIN_LINES` | `50` | Loop hooks: the loop only starts when the change is at least this many added + removed lines, and an already approved PR is only re-reviewed (without a second attempt) when at least this many lines changed since the review. For `gh pr create` that is the whole PR; for `git push` it is what the push added on top of the remote branch. If the size cannot be read the loop starts anyway. |

Hooks read `REVIEW_RELAY_RUNS` / `REVIEW_RELAY_HOME` too, so set them in your shell profile, not just for one command.

## Command-line flags

`--effort auto|low|medium|high|xhigh|max|<process>` (default `auto`, see [Effort auto](#effort-auto-effort-configjson) and [Process mode](#process-mode-processesnamejson)), `--model <id>` (the main model, see [Models per stage](#models-per-stage-model-configjson)), `--learn`, `--full` (a re-run reviews the whole PR, not only the commits since the last run). Effort is the level handed to `/code-review`. With `REVIEW_RELAY_COMMAND=inline`, `low` reads the diff and its callers,
`medium` adds tests and one level further, `high` traces the path end to end, `xhigh` and `max` also look
for what the change should have touched and did not. The same effort level is passed to the review, every verifier, draft and judge;
the approval text always runs at `low` and the lesson at `medium`. With `--effort <process>` every stage runs at the process's own `effort` instead (the SDK never sees the process name).

## Effort auto (`effort-config.json`)

`--effort auto` (the default on the command line and in the viewer, and what the review-loop hook asks for) sizes the PR from GitHub's file list before
any stage starts and picks one effort for the whole run. The tiers: trivial is at most 10 changed
lines, lite at most 300 lines in at most 20 files, full anything bigger or more than 50 files. Lockfiles (`go.sum`,
`pnpm-lock.yaml` and the like), `*.min.js`, `*.map` and files whose patch says `@generated` are not counted. Test files
(`*_test.go`, `*.test.ts`, `*.spec.*`, `test_*.py`, `*Test.java`, and anything under `test/`, `tests/`, `__tests__/`,
`testdata/` or `spec/`) count at `testWeight`, so a well-tested change is not pushed up a tier by its tests. The file is optional:

| Key | Default | Meaning |
|---|---|---|
| `tiers` | `{"trivial": "low", "lite": "medium", "full": "high"}` | the effort for each tier |
| `riskPaths`, `securityPaths` | `[]` | globs from the repo root (`**` crosses directories); a change to one gets at least `riskEffort` |
| `riskEffort` | `high` | the least effort for a risk or security path |
| `testWeight` | `0.5` | how much a line in a test file counts toward the size, from `0` (not at all) to `1` (like any other line) |
| `pathFilters` | `[]` | a bare glob includes, a `!` glob excludes; excluded files are not counted |

The log's second line has the effort that ran; the next line says why, for example
`effort auto -> high (full: 476 lines in 7 files; security path src/auth/check.go)`. If the file list cannot be read, it falls
back to `medium` and says so. See `config/effort-config.example.json`.

## Models per stage (`model-config.json`)

A run has one **main model**: `claude-opus-5-5` by default (`DEFAULT_MODEL` in `src/models.mjs`), `--model <id>` on the
command line, or the **Main model** dropdown in the viewer's New review and Re-run dialogs. Every stage runs on it except
the ones given their own model:

| Stage | Built-in | Why |
|---|---|---|
| `approval` | `claude-haiku-5-5` | it only rewrites the judge's reasoning into 1-4 sentences, with everything in its prompt and no tools |
| everything else | the main model | review, verify, judge, draft, architecture, db, requirements, lesson and a process stage find bugs, decide or write what is posted |

`$REVIEW_RELAY_HOME/model-config.json` (or `REVIEW_RELAY_MODEL_CONFIG`) sets a stage's model, and wins over both the built-in
and `--model`. Keys are stage kinds: `verify` covers every `verify i/n <file>`, and a process stage is keyed by its process name.
`choices` adds model ids to the viewer's dropdown, which otherwise offers Opus 5.5, Sonnet 5.5, Haiku 5.5 and Fable 5.1 (the
viewer starts runs only on a listed id; the CLI takes any `--model`).

```json
{ "stages": { "approval": "claude-haiku-5-5", "lesson": "claude-sonnet-5-5" }, "choices": ["claude-opus-4-8"] }
```

An unreadable file or a bad entry is ignored with a warning in the log. A stage's log line and its chip in the viewer name the
model that actually ran. See `config/model-config.example.json`. Moving `verify` or `lesson` to Sonnet was measured and rejected
(see [Design decisions](architecture.md#design-decisions)): the verifiers dropped findings Opus kept, and the lesson pages were
thinner and got the review wrong.

The Slack poll uses `claude-haiku-4-5-20251001` (`pollModel` in the inbox config).

## Slack inbox (optional)

The inbox lists the PRs people asked you to review on Slack. It is off until you create
`~/.review-relay/inbox-config.json` (start from `config/inbox-config.example.json`):

```json
{
  "slackUserId": "U0123456789",
  "mentionGroups": [{ "id": "S0123456789", "name": "my-team-reviewers" }],
  "channels": [{ "id": "C0123456789", "name": "team-prs" }],
  "ignoreSenders": ["Some Review Bot"],
  "pollHours": 12,
  "maxPollHours": 48,
  "retainDays": 14,
  "pollModel": "claude-haiku-4-5-20251001",
  "slackToolPrefix": "mcp__claude_ai_Slack__slack_"
}
```

| Key | Meaning |
|---|---|
| `slackUserId` | Your Slack member id (profile menu -> Copy member ID). Required; without it the inbox is off. |
| `mentionGroups` | User groups that mean "you" when a review request mentions them in a channel. |
| `ignoreSenders` | Senders whose messages are never an ask, such as a bot that DMs you every review request. Matched by display name, ignoring case; their messages already in the inbox drop out too. |
| `channels` | Channels where review requests are posted. DMs and group DMs are always searched. |
| `pollHours` | How far back one poll reads at least. A poll reads back to the previous one when that was longer ago (up to `maxPollHours`), so no messages are skipped between polls; a longer window costs a little more. |
| `maxPollHours` | Default 48. The furthest back one poll reads. After a longer break the hours before that are skipped, and the viewer says how many. |
| `retainDays` | How long a found request stays in the list. |
| `spanHours` | Default 24. A longer window is read in pieces of at most this many hours, and a piece that still does not fit in the poll model's context is halved and read again, so a poll after a few days away still works. An error names the source that failed (direct messages or a channel). A poll session also denies every MCP server except the one the Slack tools come from: their tool schemas alone can fill most of the poll model's context. The server names are learned from each session's start and kept in `~/.review-relay/inbox-mcp-servers.json`. |
| `pollModel` | Model for the poll queries. |
| `slackToolPrefix` | Tool-name prefix of your Slack connector: `mcp__claude_ai_Slack__slack_` (claude.ai connector) or `mcp__plugin_slack_slack__slack_` (Slack plugin). |

### Slack reactions

When you click **Start review** (or start a review for a PR the inbox knows about), **Post review** or **Approve** in the
viewer, review-relay reacts on the newest Slack message that asked for that PR, so the requester sees it is being handled:

| Action | Default emoji |
|---|---|
| Start review | `eyes` |
| Post review (the comments) | `comment_add` |
| Approve | `white_check_mark` |

Set your own in `inbox-config.json`, or `"reactions": false` to turn them off:

```json
{ "reactions": { "start": "eyes", "comment": "comment_add", "approve": "white_check_mark" } }
```

`eyes` and `white_check_mark` are standard Slack emoji; `comment_add` is a custom emoji, so use the name your workspace has
(`slack_search_emojis` in the Slack plugin finds it). Each reaction is a small model query (about a few cents) that may use
the Slack `add_reaction` tool only, runs in the background, and never delays or blocks the action. The viewer shows
"Reacted :eyes: on the Slack message" or the error. Adding the same reaction twice is harmless, and each (PR, action, message)
is recorded in `runs/_inbox/reactions.json` so a repeat click does not call Slack again. Nothing is reacted when no Slack
message asked for the PR, and actions taken from the terminal (`review-relay post` / `approve`) do not react.

A poll is one small model query per source (DMs, then each channel) through **your own** Slack connection,
about $0.1-0.2, and runs only when you click `Poll Slack`. Only open PRs of the review repository that are
not yours and that you have not approved at their current commit are shown. A PR that was only asked of a
user group (a channel ping of the team) drops out once GitHub counts it as approved by a colleague and no review request
is left for one of your own GitHub teams (`gh api user/teams`). A bot's approval (an AI approver, for example) does not
count, and your team's request still open means your group has not reviewed yet, so the PR stays; a request for a team you
are not in (a bot's team, say) does not keep it. If `gh` cannot list your teams (a token without `read:org`), every team
request keeps the PR. A DM, group DM or direct mention stays until you review it yourself. `Dismiss` hides one until
someone asks again. The Slack tools allowed are `search_public_and_private` and `read_channel`; send, draft,
schedule, react and canvas tools are denied.

## Database pass (`db-config.json`)

The `db` stage runs only when the PR touches a database, decided by `~/.review-relay/db-config.json` (or `REVIEW_RELAY_DB_CONFIG`).
Start from `config/db-config.example.json`. Without the file, one generic `sql` engine triggers on `*.sql`, migration folders
and added lines that look like SQL.

| Key | Meaning |
|---|---|
| `engines[].name` | `postgres` (aliases `postgresql`, `pg`), `clickhouse` (`ch`), or any other name for the generic SQL checklist |
| `engines[].paths` | globs (`**` crosses folders) of files that mean "this PR touches this database" |
| `engines[].content` | optional regexes tested against added lines. Use them for queries written outside those paths, and for **calls into your read layer** from other code (a service that starts calling an existing query on every request touches no query file). A file that matches only by content is listed to the stage as a caller, and the stage checks each call's read path |
| `engines[].guidance` | repository files the stage reads first (your own rules for that engine) |
| `engines[].notes` | free text added to the prompt, for repository conventions the model cannot see |
| `ignore` | globs excluded from the content check (tests and docs by default) |

When an engine matches, the log shows `database: postgres (2 files)`, a `db` box appears beside `review` in the viewer, and
the stage's findings are verified like any other. When nothing matches the log says `database: no database changes` and no
stage runs. The stage costs about $0.25 per engine-sized PR at low effort. It never connects to a database.

Every pass also works through a **read path** checklist: for each new or changed call that reaches the database, how
often it runs (per request, per row, per save, per poll or once per deploy), whether its filter uses the table's sort key,
partition or an index, whether the read is needed (already loaded, read twice, wider than used), and what it costs the
caller. A finding with category `perf`, `performance` or `db` is then verified on mechanism, frequency and scale rather than on whether
input can reach it. List the functions your code reads through in `content`, or the pass will not see reads added from
outside your query folders.

## Architecture pass (`architecture-config.json`)

The `architecture` stage judges the change as a whole against the repository's own decision records (`docs/adr/**`, `**/decisions/**`,
`ARCHITECTURE.md`), the `AGENTS.md` / `CLAUDE.md` rules on the touched paths, `CODEOWNERS` and the contract files the diff touches. It
needs no configuration: nothing in its prompt names a repository, so each repository's own ADRs and rules give it the context. The file
`~/.review-relay/architecture-config.json` (or `REVIEW_RELAY_ARCHITECTURE_CONFIG`) is optional; start from
`config/architecture-config.example.json`.

| Key | Default | Meaning |
|---|---|---|
| `mode` | `auto` | `auto` runs it when one of the triggers below holds; `always` on every review; `off` never. `REVIEW_RELAY_ARCHITECTURE` overrides it |
| `minEffort` | `high` | in `auto`, a run at this effort or above always gets the stage |
| `maxFiles` | `15` | in `auto`, a PR with more changed files than this gets the stage |
| `signals` | `[]` | extra globs (`**` crosses folders) that trigger it, on top of the built-in ones |

Built-in triggers, checked in this order below `minEffort`: a contract or schema file (`*.proto`, `*.graphql(s)`, `openapi*` /
`swagger*`, `migrations/**`, `*.sql`, `schema/**`); a dependency manifest (`go.mod`, `package.json`, `pyproject.toml`,
`requirements.txt`, `Cargo.toml`, `pom.xml`, `build.gradle(.kts)`, `Gemfile`, `composer.json`, `MODULE.bazel`, at any depth); a decision
record or rules file (`docs/adr/**`, `**/decisions/**`, `ARCHITECTURE.md`, `AGENTS.md`, `CLAUDE.md`, `CODEOWNERS`); an added file, other
than a test or fixture, whose own folder or top two path segments the base commit does not have (a new package, at any depth); then more than `maxFiles` files. The log says which one
fired (`architecture: contract or schema file core/x/migrations/0042.sql`) or why it was skipped (`architecture skipped: no architecture
signal at effort medium`), and the viewer shows the box as run or skipped with the same reason.

What happens to its output: concerns that cite no file, or only files that do not exist at the head, are dropped (logged as
`architecture: dropped "<title>" (...)`); the rest go to the judge, which reads the refs and weighs them (blocker or a confirmed conflict:
wait; major or needs-decision: wait unless a CODEOWNERS member already agreed; minor: follow-up), and to the draft, which lists each blocker or
major one as a line under "Findings", which you can edit in the viewer before posting. Owners are written in code spans, so posting never pings a team:
add the `@` yourself if you want them notified. It costs one more session beside the review, only when it runs.

## Process mode (`processes/<name>.json`)

`--effort <name>` reviews the PR under a named process instead of approve / wait (see [usage](usage.md#process-mode---effort-process)). The process is the file
`<name>.json`, looked up in `$REVIEW_RELAY_HOME/processes/` (default `~/.review-relay/processes/`) first and then in this
repository's `processes/`. The name is lowercase letters, digits and dashes, and cannot be `auto` or one of the five efforts.
Nothing about a process is in code: the prompts lay out whatever the file lists. `config/process.example.json` is a generic
"external contribution" process to start from.

| Key | Default | Meaning |
|---|---|---|
| `label` | the name | shown in the log, the viewer and the prompts |
| `source` | none | a link to where the process is written down |
| `effort` | `medium` | the SDK effort every stage of the run uses |
| `reader` | "The PR author." | who reads the result; every point is written for them |
| `checklist` | `[]` | submission items, each `{"id", "text", "how"}`; `how` says where to check (and says so when it needs the ticket) |
| `focus` | `[]` | what the light review looks at |
| `maxFindings` | `8` | the most findings the process stage reports (blocking first) |
| `architecture` | `auto` | `always` forces the architecture stage, `off` skips it, `auto` uses the normal trigger |
| `approve` | `true` | `false`: no approval stage, and `review-relay approve` and the viewer's approve refuse the run |
| `outcomes` | required | two or more `{"id", "label", "tone", "when", "next"}`. `id` is what `judge.json` → `recommendation` holds (no spaces, never `approve`, `approve-with-comments` or `wait`); `tone` is `ok`, `warn` or `bad` and colours the viewer's chip |
| `outcomeRules` | `[]` | how the judge chooses between the outcomes |

A config that breaks these rules is refused when the run starts and not offered in the viewer. A judge that answers with an id the
process does not have fails the run (`judge gave "<x>", not one of …`) rather than being guessed at. The loop hooks end only on
approve or approve-with-comments, so they never end a process run; start those by hand.

## Jira (optional)

Most PRs link a Jira issue in the description. When Jira is set up, the tool finds the issue key(s), reads the issue(s) and runs a
separate **requirements** stage that compares the change with the ticket, requirement by requirement. Its findings (category
`requirements`) join the review's and are verified like any other; its met / unmet / unclear list goes to the **judge**, which weighs
scope and acceptance criteria. The ticket text is **not** given to the reviewer or the draft or the approval text (those are posted to
GitHub); the verifiers get it only for a `requirements` finding, and then ask whether the ticket really asks for it and whether the
change at the head really falls short, instead of the usual bug questions. Without a config file and without `JIRA_BASE_URL`, none of this runs
and the reviewer, verifier and judge prompts are exactly what they were before.

It runs on every review, including the hook loop's. When Jira is set up but no issue key is found or no issue could be read
(for example, the Atlassian connector is not logged in), the log says `requirements skipped: …` and the viewer shows the
requirements box as skipped, with the reason and each key's error.

**Set up**

1. Copy `config/jira-config.example.json` to `~/.review-relay/jira-config.json` and set `baseUrl` (or just export `JIRA_BASE_URL`).
2. Pick how it reads Jira. With `mode: "auto"` (the default) the REST API is used when credentials exist, and Claude's Atlassian
   connector otherwise (and after a failed REST call, see below).
   - **REST (preferred):** Jira Cloud: create an API token at <https://id.atlassian.com/manage-profile/security/api-tokens> and export
     `JIRA_EMAIL` and `JIRA_API_TOKEN`. Data Center or Server: export `JIRA_PAT`. Plain code, no model call, no cost.
   - **Connector:** no token. A small read-only Claude query uses the Atlassian connector that is logged in for Claude Code. It may
     call `getJiraIssue` and nothing else, costs a few cents per issue and takes up to a minute or so; the review does not wait
     for it. Both the claude.ai connector (`mcp__claude_ai_Atlassian_MCP__`, or `mcp__claude_ai_Atlassian__` on older ones) and one added with `claude mcp add` (`mcp__atlassian__`)
     are found. A connector added with `claude mcp add` must be in user scope (`--scope user`): the pipeline's sessions read
     user settings only, so a project or local one is not seen. For another prefix (check `/mcp`), set `connector.toolPrefix`.
     Like the inbox poll, the query denies every other MCP server it has seen (`src/mcp.mjs`, names kept in
     `mcp-servers.json` under `REVIEW_RELAY_HOME`): their tool schemas alone can overflow the small model's context, which
     showed as `the connector query ended with success`. A failed read now logs the real error.
3. Run `scripts/doctor.sh`: it checks the URL, tests the token and tells you what a run will use.

| Key | Meaning |
|---|---|
| `baseUrl` | `https://your-org.atlassian.net`. Must be https (plain http is accepted for localhost only, for tests). No credentials in the URL. |
| `mode` | `auto` (default), `rest`, `connector`, or `off` to switch it off while keeping the file |
| `projectKeys` | Only keys of these projects are looked up, for example `["ABC"]`. **Set this.** Without it, any word shaped like `ABC-123` in the PR is tried (words such as `UTF-8`, `SHA-256` and `CVE-2024-1` are skipped) |
| `anonymous` | `true` for a public Jira that needs no login (an open-source project's, for example): REST is used with no credentials. Off unless you set exactly `true` |
| `email` | The Cloud account email for REST. `JIRA_EMAIL` takes precedence. Never put the token here |
| `maxIssues` | How many issues to read, 1 to 5 (default 3) |
| `maxComments` | How many of the newest comments to include, 0 to 20 (default 5) |
| `apiVersion` | REST API version: `3` for Cloud (default), `2` for Data Center with `JIRA_PAT` |
| `connector.toolPrefix`, `connector.model` | Tool prefix (or list of prefixes) of the Atlassian connector, default `mcp__atlassian__`, `mcp__claude_ai_Atlassian_MCP__` and `mcp__claude_ai_Atlassian__`; and the (small) model for the connector query |

**What is read.** Summary, description, type, status, priority, labels, components, parent, linked issues, subtasks and the newest
comments, clipped (description 6,000 characters, a comment 600). The key is looked for in the PR **title**, then the **branch
name**, then the **description**; a PR that mentions many tickets only gets the first few.

**What the requirements stage does.** It lists the ticket's concrete requirements (acceptance criteria first), reads the change at the
PR head and marks each one `met`, `unmet` or `unclear`. It reports a finding only for an unmet requirement or a clearly out-of-scope
change, and only when it can point at lines in the diff; a short, vague or criteria-less ticket gives `unclear` items, never findings,
and anything the PR description or an existing thread says is deliberately left out is not a finding. Severity: `high` = the core
requirement is unmet, `medium` = an explicit criterion is unmet, `low` = out of scope or a minor gap. It costs one more session per
PR that has a Jira issue (usually a fraction of the review's cost), and it runs beside the review, so it adds little time.

**What the judge is told.** The ticket and the coverage list, as data: a clear gap against an explicit requirement is an outstanding
item (a blocker when the core requirement is unmet, otherwise a follow-up); a vague ticket is never a reason to wait.

**Ticket text and GitHub.** The stages that see the ticket are told to name the issue by key and not to quote it or its commenters,
because findings and the judge's reasoning can end up in a GitHub comment (with no draft, the reasoning is the approval text). Models
do not always comply, so the draft, the judge's reasoning, blockers and outstanding items, and the approval text are also checked in
code: any run of six or more words that also appears in the issues is logged as `warning: ... quotes ticket text`, saved in
`jira.json`, shown above the verdict in the viewer and printed by `review-relay post` / `approve`. It warns, it does not block, and
it does not rescan text you edit afterwards.

**Safety.** Only `GET` requests, only to `baseUrl`; a redirect is an error, so credentials cannot be sent elsewhere. The connector
query is limited to `getJiraIssue`. Tokens are never written to a run folder or the log. If Jira cannot be read, the log says why
(`jira: ABC-1 not read: Jira answered HTTP 401`) and the review goes on without it. A 404 or 403 is final (no access to that
issue); a 401, a server error or no answer falls back to the connector in `auto` mode, and both reasons are logged.

A run leaves `jira.json` (the issues as read, no secrets, plus any quote warnings), `jira.txt` (the exact text the stages were given) and
`requirements.json`. The viewer shows the linked issues on the **gather** box's Result, the coverage list on the **requirements** box, and any
quote warning above the verdict; the run chat knows all of it.

## pr-learn profile

`/pr-learn` keeps your background in `~/.claude/pr-learn/profile.json` so lessons skip what you know and
explain what you do not. Copy `skills/pr-learn/profile.example.json` or let the first run ask you four
questions.

| Field | Meaning |
|---|---|
| `strong_in` | Technologies to move through quickly. |
| `some_experience` | Name the concept, skip the basics. |
| `new_to` | Technologies to build up from the beginning. |
| `never_used` | Specific mechanisms that get a short step of their own. |
| `analogy_language` | Compare new ideas to this language (`typescript`, `python`, `java`) or `null`. |
| `plain_english` | `true` for short sentences and no idioms. |
| `languages` | `["en"]` (default), or `["en","<lang>"]` with a language code (`de`, `ja`, `pt-BR`) to also build a page in that language. |
| `notes` | Free text. |

Lesson pages are single self-contained HTML files; see `skills/pr-learn/SKILL.md` for the lesson format and
`skills/pr-learn/examples/call-path.example.json` for a complete example (it builds with
`python3 skills/pr-learn/build.py skills/pr-learn/examples/call-path.example.json --en-only`).
The templates carry English labels only. A second-language page (the profile's `languages`) takes its headings and
buttons from `~/.claude/pr-learn/labels.<lang>.json`, a local file that never goes in the repo; keys it leaves out stay English.

## Loop hooks

Enabled with `./install.sh --hooks` (or by merging `hooks/settings.snippet.json` into
`~/.claude/settings.json`, with the absolute path to this checkout). `pr-loop-guard.sh` runs before a Bash command that starts a review and stops a needless re-review of an already approved
PR (see [architecture](architecture.md#the-loop-hooks)). `pr-loop-arm.sh` runs after a Bash
command containing `gh pr create` or `git push`, and starts a loop for that session if the branch has an open
PR. `pr-loop-stop.sh` runs when Claude tries to stop. To stop one loop by hand, delete
`~/.claude/state/pr-loop-<session-id>.json`; to disable the feature, remove the two hook entries.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `cannot tell which GitHub repository ...` | You are not inside a clone, or `gh` is not logged in. `cd` into the clone, run `gh auth login`, or set `REVIEW_RELAY_REPO` / `REVIEW_RELAY_SLUG`. |
| `Could not resolve to a PullRequest` | The PR number belongs to another repository than the one detected. Check `scripts/doctor.sh` output for the repository it found. |
| A stage fails at once with an authentication error | Claude is not logged in for the SDK. Run `claude` once to log in, or set `ANTHROPIC_API_KEY`. |
| `--effort` is rejected or ignored | SDK older than 0.3.300. Run `npm install` in this folder. |
| The viewer shows no runs | Runs are in `~/.review-relay/runs` unless you set `REVIEW_RELAY_HOME` / `REVIEW_RELAY_RUNS`; the viewer must see the same variable as the review. |
| `Post` / `Approve` says the PR moved on | New commits landed since the review. Re-run the review, or confirm the override in the dialog. |
| `review-relay <pr>` says the PR "already has a review running" | One review per PR at a time: each start archives the previous run, so a second one would mix two runs in one folder. Wait for it, or stop it in the viewer. |
| An earlier run shows `interrupted` | A newer run of the same PR started before it reached `DONE` (for example the review loop started it again), so it never finished. The newer run is the one to read. |
| `Post` / `Approve` says "still running" | The review has not reached the judge. Once the judge's verdict is in the log, posting works even while a lesson is still building. |
| Port 7878 in use | `review-relay trace --port 7900`. The viewer tries ten ports from the one you give. |
| The Slack poll says "not configured" | Create `~/.review-relay/inbox-config.json` with your `slackUserId`. |
| The Slack poll says the model never called the tool | Your connector has another tool prefix: set `slackToolPrefix`. |
| Lesson page opens without the Ask Claude button | It only shows on pages opened through the viewer (`http://127.0.0.1:7878/lesson/...`), not from disk. |
| `jira: ... not read: Jira answered HTTP 401` | The token is wrong or expired. Re-create it and check `JIRA_EMAIL` is the account the token belongs to. `scripts/doctor.sh` tests it. |
| `jira: ... not read: no Atlassian connector in this Claude` | The connector fallback ran but the pipeline's sessions see no Atlassian connector. Connect the one in claude.ai, add one with `claude mcp add --scope user`, or use a REST token. |
| `jira: ... not read: no mcp__atlassian__getJiraIssue ... set connector.toolPrefix to ...` | The connector has another prefix than the one set; set `connector.toolPrefix` to the one named, or remove it to use the defaults. |
| `jira: ... not read: the model never called getJiraIssue` | The connector tool was there but the query did not use it; run again, and if it repeats, use a REST token. |
| `warning: ... quotes ticket text` | Something that could be posted repeats six or more words from the ticket. Reword it in the viewer (or the approval box) before posting. The check does not rescan text you edit. |
| `jira: no issue key in the PR` | The title, branch and description name no key of a project in `projectKeys`. |
| Hooks do nothing | `jq` missing, or the paths in `settings.json` do not point at this checkout. Run `scripts/doctor.sh`. |
