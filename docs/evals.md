# Evals

`npm test` checks the code around each agent: prompt contents, parsing, grounding, the gates. It never calls a model.
The evals check what the agents **conclude**. They replay past stage calls on a model, or with the prompts as they are
now, and compare the result with what the run produced. They are for deciding a change:
- a cheaper model for a stage;
- a prompt edit;
- a new effort.

Each eval costs money, so it runs by hand, never in `npm test`.

```bash
cd ~/path/to/the-repo-you-review           # the replays read code there, like the stages do
npm --prefix ~/path/to/review-relay run eval -- list
npm --prefix ~/path/to/review-relay run eval -- verify --model claude-sonnet-5-5 --n 30          # prints the plan and the cost
npm --prefix ~/path/to/review-relay run eval -- verify --model claude-sonnet-5-5 --n 30 --yes    # runs it
```

Nothing is posted. Replays run with the same read-only SDK options as the stages: write commands are blocked and there
are no MCP servers.

## Where the cases come from

Every finished run in `$REVIEW_RELAY_HOME/runs` counts, archived runs included. A case is one stage call, built in one
of two ways:
- **rebuilt:** the prompt is built from the run's saved files (`verified.json`, `judge.json`, `discussion.txt`, `jira.txt`
  and so on) with today's prompt code, so an edit to `src/stages.mjs` is measured.
- **recorded:** the exact prompt the run used, from `prompts.jsonl`. Every stage has written one since 2026-11-19, so
  agents whose input is computed (db, a process stage) can be replayed too.

`--source auto` (the default) uses rebuilt cases where the agent can build them, and recorded ones otherwise.

**The baseline is the run's own output.** Its model is the one in the run header. A PR that has moved since its run is
skipped, because the replay would read different code than the baseline saw. `--any-head` keeps such PRs, for the agents
that read only their prompt.

## The agents and their bars

| agent | compared | passes when |
|---|---|---|
| `review` | the findings the baseline's verifiers kept, found again (same file, line within 10). With the default `REVIEW_RELAY_COMMAND` the prompt is only `/code-review <effort> <url>`, so this tests Claude Code's `/code-review` at a model and effort, not a prompt of ours; use it to choose the review step's model or effort, or to check a new Claude Code version | ≥ 70% found again |
| `db` | its findings, same matching (recorded prompts only) | ≥ 70% found again |
| `requirements` | the number of unmet requirements, and its findings | same unmet count in ≥ 80%; ≥ 80% of findings found again |
| `architecture` | the fit after the same grounding a run applies (`keepGrounded`), and the files its concerns cite | same fit in ≥ 80% |
| `process` | each checklist item's status, and the blocking findings (recorded prompts only) | ≥ 80% same status; ≥ 80% of blocking findings found again |
| `verify` | keep (CONFIRMED, PLAUSIBLE) or drop (REFUTED, DUPLICATE) | ≥ 85% the same, and no blocking finding dropped |
| `draft` | where it comments (same file, line within 3) | comments on ≥ 80% of the baseline's spots |
| `judge` | the merge side: approve and approve-with-comments both merge, wait does not; a process outcome must match exactly. Only runs with a `pr-state.json` snapshot: a judge that fetched CI and reviews itself would see later approvals on replay | ≥ 85% the same side, and no wait turned into a merge |
| `approval` | its rules, checked in code: both texts present, 1-4 sentences, no CI, `if_not_posted` never points at points the author cannot see | breaks no more rules than the baseline |
| `lesson` | every cited `path:line` exists at the page's commit and names what it says; steps and links against the baseline | no more broken or invented links than the baseline |

Every eval also fails when a replay writes no output.

With `--grade`, an Opus grader compares the baseline and the candidate blind, for the agents whose output is text a
person reads (draft, judge, approval, architecture, lesson):
- A and B are in an order fixed per case;
- the grader can read the repository to check claims;
- the eval fails when the grader clearly prefers the baseline in more than 1 of 3 cases.

## Options

| option | default | |
|---|---|---|
| `--model <id>` | the baseline's model | the model to replay on. Run once with the baseline's own model first: that is the noise floor |
| `--effort <e>` | as the run had it | |
| `--n <k>` | 20 | cases. Sampled across PRs, newest first; verify samples across verdicts and always includes blocking findings |
| `--runs <k>` | 1 | runs per case. A model is not deterministic, so use 2-4 runs to tell a real change from noise |
| `--grade` | off | adds the blind grader (about $0.8 per case) |
| `--source` | `auto` | `rebuilt`, `recorded` or `auto` |
| `--prs 1,2` | all | only these PRs |
| `--out <dir>` | a new folder | reuses the replays already in that folder, so a changed comparison can be re-scored for free |
| `--yes` | off | without it, only the plan and the estimated cost are printed |

The output goes to `$REVIEW_RELAY_HOME/evals/<time>-<agent>-<model>/`:
- `cases.json`;
- each replay's `out.json` and `meta.json`;
- `results.jsonl`;
- `report.json`;
- `report.md`, with the bars, the metrics and one row per case.

Every report also gives the Claude Code version of the baseline and of the replay (`claudeCode`; "unknown" for runs
made before versions were recorded). A slash command such as `/code-review` belongs to Claude Code, so a different
version is a different reviewer.

The exit code is 0 on a pass and 1 on a fail.

## What was measured

2026-11-19, Sonnet 5.5 against Opus 5.5 (see [Design decisions](architecture.md#design-decisions)):
- **verify:** 82% the same keep/drop on PRs that had not moved. Every disagreement was Sonnet dropping a finding that
  Opus kept.
- **lesson:** pages half as long. The blind grader preferred Opus in all three pairs.

Both stay on Opus.

**approval on Haiku 5.5**, 20 cases × 2 runs:
- **First run: failed.**
  - 2 of 40 texts pointed at "the remaining points", which the author cannot see when nothing is posted. The Opus
    baseline never did.
  - 6 of 40 ran to 5 sentences. The baseline did 2 of 20.
- **The prompt was tightened:**
  - a hard limit of 4 sentences, counted before writing;
  - `if_not_posted` may name no nits, remaining points, wording issues or follow-ups.
- **The same cases again: passed.** None refer to anything unseen; 1 of 40 ran to 5 sentences.

So approval stays on Haiku.

## Adding an agent

An agent is a module in `scripts/evals/agents/` with:
- `cases(run, ctx, source)`: each case is a prompt template with `{{OUT}}` for the output file, plus the baseline;
- `compare(case, output, ctx)`: one row per replay;
- `summarize(rows)`: `{ metrics, bars }`;
- optionally `grade`: `{ what, rubric, render }`.

Register it in `agents/index.mjs`. `test/evals.test.mjs` builds every agent's cases from fixture runs.
