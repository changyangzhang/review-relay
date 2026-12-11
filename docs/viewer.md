# The viewer (`review-relay trace`)

`review-relay trace` starts a local web page (default `http://127.0.0.1:7878`, never reachable from the network).
It is the main way to watch a run, inspect what every agent did, and act on the result. It reads the run
folders, so it also works on runs started from the terminal or from Claude Code, and the pipeline never
depends on it being open.

One viewer shows every repository you have reviewed: the picker above **New review** switches between them (`?repo=owner/name`
keeps the choice). Reviews started, re-run or posted from it act on that repository's checkout (the one its runs recorded),
and gh works as the repository's owner when gh is logged in as that account. The Slack inbox belongs to the viewer's own
repository and is shown only there.

![The review-relay viewer: run history on the left, the pipeline flow diagram with one verifier per finding in the middle, and a step's result below](images/viewer-overview.png)

*The Overview tab of a finished run (a review of the public pull request
[psf/requests#7148](https://github.com/psf/requests/pull/7148)): history on the left, run stats on top, and the pipeline as
boxes, with one verifier per finding and its verdict. The selected step's Result and Tracing are below.*

**Tracing**
- **Live:** a running review streams in as it happens, step by step, with live clocks (wall time, and each running step) that
  tick every second. Every tool call is recorded through SDK hooks, **subagents included**.
- **Flow diagram:** the pipeline as boxes (one verifier per high or medium finding, and one **verify lows ×N** box for the
  low-severity findings checked together, whose subtitle says how they came out, such as `2 kept · 1 dup · 1 refuted`; its
  result lists each of them). The **requirements** box names the Jira issue it checks against, and its result starts with
  **Checked against** and a link to that issue, plus the issues read as context only. Click a box to see its **Result** (what it
  concluded), its **Tracing** (each tool call with input and output, grouped by agent) or its **Settings**: the model,
  effort and turns it ran with, and which Claude account its session used. The account is worked out the way Claude Code
  does: the `env` of the settings files the step loads over the environment, else the claude.ai login. A gateway or API
  key shows its host, where it was set and a short fingerprint (the first 8 hex of its SHA-256), never the key.
- **Overview:** timeline, wall time and cost per stage, and which model actually ran.
- **Fix check:** in a process run, the draft and judge column also has a `fix-check` box. Its panel lists each change
  the judge asked for, kept or rewritten, with what the original would have broken and the rewritten point the draft uses.
- **Cost and model on every step:** each box shows its cost after its time, the verify column's title the verifiers'
  total, and the selected step's chips its cost, its model (blue when the step runs on its own model rather than the
  run's main one) and, dimmed, any helper model the SDK used for small background calls.
- **Findings:** each finding next to its verifier's verdict, reasoning, correction and any prior thread it repeats.
- **Trace:** the whole run's tool calls in order, with a filter. **Log:** the plain `progress.log`.
- **Always current:** switching back to the tab refreshes the history list, the inbox badge and the open run, so you do not
  reload by hand (a half-edited draft is left alone), and the inbox also refreshes once a minute.
- **History:** one entry per PR, showing its newest run, with a `▸ ×N` button that unfolds the earlier runs of the same
  PR. Inside a run, a strip of pills flips between all runs of that PR in one tap. Small labels on each run say how it
  started (`hook`: the review-loop hook, not a person) and whether a lesson page was built (`lesson`). A `hook` run shows its
  draft step as skipped, since the loop posts nothing. A run's status is `running` (its process is alive), `done`,
  `stopped`, `failed`, `incomplete` (its process ended without a `DONE` line) or `interrupted` (an earlier run with no
  `DONE` line: a newer run of the PR replaced it, so it never finished).

**Acting on a review**
- **Verdict & draft:** read the judge's call, its release-risk assessment and the drafted review, edit the body and each inline comment (or
  tick "do not post this comment"), then `Post review to GitHub`. Each inline comment is tagged with the steps that raised it
  and with the most serious severity (high, medium, low) and importance (blocking, worth-raising, nit) of the findings it covers. Above the body, "For you (not posted)" lists calls that are not the author's to make, with who
  decides; they are never posted. Edit the approval text and `Approve PR on GitHub`.
  Every click asks for confirmation in the page's own dialog (Esc or Cancel backs out; nothing is sent until you press
  the action); stale reviews (new commits since) are refused unless you override.
- **Less to read:** long notes and step descriptions show two lines, the judge's reasoning five, each with a `more`
  link; the release risk folds to one line; a refuted or duplicate finding shows only its title, with the reason
  behind *Why it was refuted* or *Already raised in*. What you open stays open while a live run redraws.
- **New review / Re-run:** start a review from a PR number or link, pick the effort (`auto` by default) and the main model from a dropdown (a note lists the steps that run on their own model), and re-run when new
  commits land. Re-run preselects everything the last run was started with: its effort (`auto` stays `auto`, a process
  stays that process), main model, lesson and whole-stack boxes. **Review the whole PR again** turns off the new-commits-only
  re-review for that run (`--full`).
- **Stop:** stop the whole run or a single step. Stopping a step also stops what depends on it.
- **Resume:** on a run cut off after the review, **⟳ Resume N failed verifiers** or **⟳ Resume: draft and judge** finishes
  it on the same commit, keeping the verdicts that held. On an earlier run (one a newer run replaced) it asks first, then
  makes that run the current one again and archives the newer one.
- **Ask Claude:** a chat button on **every** review, with or without a lesson. The model gets that run's result
  (judge, release risk, each finding with its verdict, the draft, the database notes) and read-only access to the code, so you
  can ask why a finding was refuted or what a risk means. One chat per run; it keeps its history.
- **Lesson pages:** build one at any time with `Build lesson page`; it opens inside the run view (standalone, the page
  also has its own chat).
- **Review inbox (Slack, optional):** the PRs people asked you to review, with a `Start review` button that starts the
  review and keeps you on the inbox (the row says `Starting…`, then `Watch it` links to the run), so you can start several. Clicking
  `Start review`, `Post review` or `Approve` also reacts on the Slack message that asked (`:eyes:`, `:comment_add:`,
  `:white_check_mark:`; configurable).

The page is named after the project, with its own favicon and logo, and the browser tab shows what is open (`#1234 · review-relay`).
The sidebar footer shows the version, the author and a link to the GitHub repository this copy was cloned from (its git
`origin`, so a clone from your own fork links to the fork). A copy without a git remote, such as a ZIP download, falls
back to `homepage` in `package.json`. Version and author also come from `package.json`.

The viewer has a light and a dark theme. The switch at the top of the sidebar picks Auto (follow the system setting,
the default), Light or Dark, and remembers the choice in the browser.

The UI is one plain HTML file served by a small Node `http` server (`src/trace-ui.html`, `src/trace-ui.mjs`): no
build step, no front-end framework, no extra packages. Its write endpoints need a custom header and a loopback
`Host`/`Origin`, so other web pages cannot call them (see [Safety](architecture.md#safety-model)). The trace format is documented in
[docs/architecture.md](architecture.md#stopping-and-the-trace).
