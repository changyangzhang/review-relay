# Using it

## Command line

```
review-relay <pr-number|url> [--effort medium|auto|<process>] [--model <id>] [--learn] [--stack] [--full]
review-relay post <pr-number>                  post the drafted review (as a COMMENT review)
review-relay approve <pr-number> [--body ".."] approve, with the matching approval text or your own
review-relay threads <pr-number>               print the discussion the verifiers see
review-relay lesson <pr-number>                build only the lesson page for a PR that has a run
review-relay resume <pr-number> [--from <stamp>]   finish a run cut off after review: failed verifiers again, then draft and judge
review-relay draft <pr-number>                 write the GitHub review that a review-loop run skipped (keeps the judgement)
review-relay architecture <pr-number>          run the architecture pass on a run that skipped it (or where it failed), then draft and judge again
review-relay plan <file> [--base <ref>] [--id <name>] [--effort high] [--model <id>]   the architecture pass on a plan, before any code
review-relay trace [pr-number] [--port 7878] [--no-open]
```

`resume` finishes a run that was cut off after the review: verifiers that failed (a lost login, a network blip) or were
stopped, or a run stopped or killed during draft and judge. It works only on the same commit and before the draft was
posted: it keeps every verdict that held, runs the other verifiers again, then draft, judge and approval text, appending
to the same run. When every verdict held, only draft and judge run. `--from <stamp>` finishes an earlier run a newer one
has archived (`runs/<pr>/archive/<stamp>`): that run becomes the current one again and the newer one is archived. The
viewer offers it as **⟳ Resume N failed verifiers** or **⟳ Resume: draft and judge**, on an earlier run too.

`--effort` is `auto` (the default) or `low | medium | high | xhigh | max`. With `auto` the effort follows the size of the
change, in three size tiers. Lockfiles, build output and `@generated` files are not counted, and lines in test files count at half:

| Change | Tier | Effort |
|---|---|---|
| at most 10 lines | trivial | `low` |
| at most 300 lines in at most 20 files | lite | `medium` |
| bigger, or more than 50 files | full | `high` |
| touches a risk or security path (`effort-config.json`) | | at least `high` |

The log says what it picked and why (`effort auto -> high (full: 476 lines in 7 files)`, or with tests
`effort auto -> medium (lite: 315 lines, 179 in tests, counted at half: 226 in 8 files)`); the mapping and the paths are in
[configuration](configuration.md#effort-auto-effort-configjson). `--learn` also builds the
lesson page; it costs about as much as the review, so it is off by default. A second review of the
same PR moves the first into `runs/<pr>/archive/<time>/`; it is refused while the first is still running.

`--stack` (the **Review the whole stack** box in the viewer's start dialogs) is for a PR based on another PR's branch. It
follows each base branch to the PR whose head it is, down to the default branch, and reviews the whole stack against the
default branch: every stage reads `git diff <merge-base> <head>` instead of `gh pr diff` and is told that the whole stack
is in scope, and `--effort auto` sizes the whole stack. The log names the stack (`stack: #200 (closed) ← #201 ← … ← #205`). The review is still posted on
the PR you named; a finding on a line a lower PR wrote names that PR and gets no inline comment. On a PR based on the
default branch it does nothing.

**Re-runs review only the new commits.** When the last run of the PR got through verify and the PR has new commits since
its head, the review reads only what those commits changed in the PR's files (`git diff <last head> <head> -- <files>`),
with the rest of the PR as context, and reports only on those lines or on what they break elsewhere. The database and
architecture gates look at those files only, and the requirements pass is skipped when the ticket text is the same as
the last run read. The log says which: `scope: only the commits since 1a2b3c4d5e: 2 files, 40 of 900 lines`, or
`scope: the whole PR (<reason>)`. The whole PR is reviewed again when there is no earlier run, the head is the same, the
PR was rebased or force-pushed (the last head is no longer an ancestor), the new commits are more than 40% of the PR's
changed lines, in a `--stack` run, or with `--full` (the **Review the whole PR again** box in the viewer's re-run
dialog). Findings earlier runs confirmed are verified again at the new head either way (see *Carried over* below).

**Related PRs.** Every run also reads the PRs a PR names in its title or description (and, with `--stack`, the PRs below
it): their state, labels and newest comments go to the judge (`related.txt`), and each finding on a line one of their
commits wrote is tagged `introduced_by: "#n"`. When the sources disagree on a fact, for example the database pass says no
migration is needed but a related PR carries a migration label, the judge records it under `open_questions` instead of
picking a side. A claim that is true but whose fix is a product or design choice (for example, it copies what the code
already does elsewhere) is not refuted: the verifier keeps it with `decision_needed` (the question and who answers it),
the log shows `decision needed: …`, and the judge and the draft treat it as a question, not a defect. The review is
posted for the author, so the draft asks the author plain questions only. A call that belongs to someone else (you,
an owning team, product) is not posted: it is listed under "For you (not posted)" in the viewer's draft and after the
draft in the terminal, for you to decide or pass on.
Posts are dated and the reviewer's own are marked, so a thread you opened this morning, or any post newer than the head
commit, is never held against the author; a process outcome follows what the author can fix, with another team's
existing gap listed as `Depends on <team>: …`; and a request to remove code names the exact entries and what stays.

**Carried over.** A new run of a PR verifies again, at the new head, every finding an earlier run (up to six back)
confirmed as blocking or worth-raising, unless a later run refuted it or this run found it again. When its file has not
changed since the head that verdict was made at, the verdict is kept and no verifier runs (the log says how many were
kept and how many are verified again) (`source: "prior-run"`, shown as *last run*; the log says
`carried over N finding(s)`). A breach of a written repository rule is at least worth-raising, points one change fixes
are one point, and "Looks good" never praises a fit that a finding or concern says holds only partly. The architecture
pass re-checks earlier runs' blocker and major concerns. In a process run, `fix-check` (log: `fix check: N of M requested
change(s) rewritten`, file `fix-check.json`) checks each change the judge asks for: callers of what it removes, flag-off
behaviour for saved data and views, and the written rules.

## Process mode (`--effort <process>`)

Some PRs are judged by a process rather than by "approve or wait": a contribution from outside the team, say, that ends
in one of a few agreed outcomes. `--effort <name>` runs such a review. `<name>` is a config file, `processes/<name>.json`,
looked up in `~/.review-relay/processes/` first and then in this repository's `processes/`. It is a separate flow over the
same stages:

| Step | Normal | Process |
|---|---|---|
| review | `/code-review` | a stage named after the process: the submission checklist (met / partial / missing per item) and a light, high-level read against the process's `focus`, at most `maxFindings` findings, each blocking or a nit |
| requirements, db | as usual | as usual |
| architecture | `auto` trigger | as the process says (`"architecture": "always"` forces it) |
| verify | bug questions | is the claim true at the head, and does it matter for the outcome? |
| judge | approve / wait | one of the process's outcome ids, chosen with its `outcomeRules`; runs before the draft |
| draft | GitHub review | a short comment: the outcome and its reason, what looks good, numbered changes (architecture concerns and open questions included) and the next step; the checklist stays in `checklist.json` and the viewer, not in the comment; inline comments only for blocking findings |
| approve | yes | only when the process has `"approve": true`; otherwise the CLI and the viewer refuse |

The run header still says `effort <name>`, so `resume`, `architecture` and the viewer keep the mode. Auto never picks a
process. Copy `config/process.example.json` (an "external contribution" process: accept / revise / decline) to
`~/.review-relay/processes/external.json` to try it; the schema is in
[configuration](configuration.md#process-mode-processesnamejson).

## Claude Code skills

| Skill | What it does |
|---|---|
| `/review-relay <pr> [effort]` | Starts the pipeline, relays progress, then shows the verdict table, the draft, the judgement with its release risk, and the approval text, and asks the two questions. |
| `/improve [pr]` | A manual loop: review, fix the draft's comments in your code, push a follow-up commit, repeat until the judge approves (max 4 rounds). |
| `/pr-learn <pr>` | The lesson page on its own. First run asks four short questions about your background and saves `~/.claude/pr-learn/profile.json`. |

## The viewer

`review-relay trace` opens the web UI described in [the viewer page](viewer.md): history, live tracing, the flow
diagram, editing and posting.

## The review loop hooks (optional)

`./install.sh --hooks` adds three Claude Code hooks. After `gh pr create` or `git push` of a change bigger than 50 changed lines (`PR_LOOP_MIN_LINES`; a small
fix-up push is skipped) they keep a Claude
Code session going until the PR's judge says `approve` or `approve-with-comments`: run the review, fix the
valid findings, push a new commit, review again, at most 4 rounds. A run the loop starts skips the draft (and the approval
text built on it): nothing is posted, so Claude fixes from the kept findings in `verified.json`, the architecture concerns and
the judge's blockers. That saves about $0.50 a round; `review-relay draft <pr>` writes the review afterwards if you want to post it. Each round asks for `--effort auto`, sized on the whole PR, so a small PR is
reviewed at `low` and a large or risky one at `high`. A review that is still running never
costs a round. Once the judge approves, the loop is over: a guard hook denies a needless second review of the same PR
for a small follow-up fix (once; if you really want it, it goes through the second time). Remove the three hook entries from `~/.claude/settings.json` to turn it off. Details in
[docs/architecture.md](architecture.md#the-loop-hooks).

## Reviewing a plan (`review-relay plan`)

`review-relay plan <file>` runs the architecture pass on an implementation plan (Markdown, or any text) before any
code is written, against the repository at `--base` (default `HEAD`). The repository is `REVIEW_RELAY_REPO`, or the
directory you run it in when that is not set. It asks the same questions as the pass on a PR (placement and
consumers, decisions, reversibility) plus a fourth: does the split into pull requests follow the repository's rules
(README, CONTRIBUTING, the PR template), and can each PR build and pass its tests on its own, in order?

A concern must cite a file that exists at the base, or a path the plan itself names (a file it will create); the rest
are dropped. The verdict is computed from what is left, not by the model:

| Concerns left | Verdict |
|---|---|
| none | `approve` |
| only `minor` | `approve-with-comments` |
| fit `needs-decision` | `needs-decision`: a person or the owning team has to decide first |
| any `blocker` or `major` | `changes-requested` |

It posts nothing and needs no PR. Each plan has a folder `~/.review-relay/plans/<id>/` (`--id`, or the file name plus a
hash of its path); a new round on the same plan replaces the last one there. It holds `plan.md` (the text that was
reviewed), `plan-review.json` (`verdict`, `fit`, `summary`, `concerns`, `dropped`, `base`, the stage's `raw` output),
`progress.log` (its `VERDICT:` line, then `DONE ok|failed|stopped`), `trace.jsonl` and `prompts.jsonl`. A planner
tool can loop on it: revise the plan with the concerns, review it again, stop on `approve` or `approve-with-comments`.
The viewer does not list plan reviews.

## What a run leaves on disk

Under `~/.review-relay/runs/<pr>/` (change with `REVIEW_RELAY_HOME` or `REVIEW_RELAY_RUNS`):

| File | Written by |
|---|---|
| `progress.log`, `trace.jsonl` | the driver; the log is human-readable, the trace has every tool call |
| `prompts.jsonl` | the driver: each stage's exact prompt, model, effort and Claude Code version, so [the evals](evals.md) can replay it |
| `pr-state.json` | gather: the review history, the PR's state and the head commit's date when the run started; the judge decides on this snapshot. CI is not read: passing it is required to merge anyway, so nothing posted mentions it |
| `findings.json` | review (the database and lifecycle passes' findings are merged in before verification). Each finding has a `source`: `review`, `db`, `lifecycle` or `jira` (the requirements stage) |
| `db.json` | the database pass: its findings and its notes on locks, rollout, reversibility and scale (only when the PR touches a database) |
| `lifecycle.json` | the lifecycle pass: its findings about long-lived work and the server code it meets (only when the change starts some) |
| `jira.json`, `jira.txt` | the Jira issue(s) the PR links, as read, and the exact text the requirements stage and the judge were given; `jira.json` also lists any ticket text found in what could be posted (only when Jira is set up) |
| `requirements.json` | the requirements stage: its findings and the met / unmet / unclear list for the judge (only when a Jira issue was read) |
| `architecture.json` | the architecture stage after grounding: `fit`, the `concerns` that cite files existing at the head, the `dropped` ones and why, and the stage's `raw` output; or `{"skipped": "<reason>"}` when it did not run. `resume` reuses it |
| `related.json`, `related.txt` | gather: the PRs this one names or is stacked on, and the text the judge reads about them: people's posts and inline review comments first, at most two bot posts (only when there are some) |
| `fix-check.json` | process runs: the check of each change the judge asked for; rewritten points replace the judge's in `judge.json` |
| `stack.json` | `--stack` only: the default branch, the merge-base the stack is reviewed from, and the PRs below this one |
| `verify-N.json`, `verify-low.json`, `verified.json` | verifiers: one file per finding verified on its own, one for the low-severity findings verified together, and every verdict in `verified.json` (a grouped one has `grouped: true`) |
| `draft.json` | draft (the exact text that `post` will send): a short body, "Looks good" (what the run checked and found sound) then one line per finding worth raising from every finder, architecture concerns included, with the details in the inline comments. Each comment also lists the `findings` it covers and their `sources`; neither is sent to GitHub |
| `checklist.json` | process mode only: the submission checklist as the process stage found it, one row per item |
| `judge.json`, `approval.json` | judge (its merge call, reasoning, `risk` assessment and its call on each architecture concern in `architecture`); approval text matching "draft posted" and "not posted" |
| `lesson.json` | lesson (the page itself is in `~/.claude/pr-learn/pages/`) |
| `posted.json`, `approved.json` | the post and approve actions, so neither can happen twice from one run |

A failed stage leaves every earlier file in place, so you can read what exists instead of starting over.

## Cost

High and medium findings get a verifier each and the low-severity ones share one, so cost scales with the number of
serious findings. Before that, low-severity findings were about two thirds of the verify spend, and only 4% of them ended
worth raising (none blocking); `REVIEW_RELAY_GROUP_LOW=0` gives each its own verifier again. A re-run after new commits
reviews only those commits, which makes it cheaper than the first run instead of dearer. Typical numbers from
use: a medium review of a small PR roughly $1-3 all in; a database pass about $0.25 on a PR that touches a database (nothing otherwise); an architecture pass one more session beside the review, only when it is triggered; a lesson page about $1.5; one Ask Claude
question about $0.1; one Slack poll about $0.1-0.2 (a poll after days away reads in 24-hour pieces, about that much per piece). Every stage prints its own cost and model in the log, and the viewer shows both on each step. The approval text runs on
`claude-haiku-5-5` (a cent instead of about $0.16); every other stage on the main model, see
[Models per stage](configuration.md#models-per-stage-model-configjson). Across 135 runs, the verifiers were about half the
spend and the review a fifth. Jira adds one session (the requirements stage, usually a fraction of the review's cost); reading the issue is free with a REST token and a few cents per issue through the connector. Check
your own numbers on a small PR before reaching for `--effort max`.

## Known limits

- GitHub only (github.com; GitHub Enterprise Server hosts are not handled).
- Developed on macOS; Linux should work (`xdg-open` is used instead of `open`); Windows is untested.
- Uses `claude-opus-5-5` by default; pass `--model` for another (the approval text runs on `claude-haiku-5-5`; see
  [Models per stage](configuration.md#models-per-stage-model-configjson)). A managed Claude policy can override the
  model, and each stage line in the log reports the model that actually ran.
- The review stage uses the Claude Code skills, hooks and CLAUDE.md of the machine it runs on
  (`settingSources: user, project, local`), so two people can get slightly different reviews.
