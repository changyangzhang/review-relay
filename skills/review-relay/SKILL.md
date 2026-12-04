---
name: review-relay
description: Review one pull request through the code-orchestrated review-relay pipeline — review, per-finding verification, a drafted GitHub review and an approve/wait judgement — then post and approve only on the user's explicit yes. Use when the user wants a PR reviewed end to end rather than just scanned.
user-invocable: true
disable-model-invocation: false
---

# PR Review

Runs `review-relay`, the pipeline at `the review-relay install folder `. The orchestration lives in
that script, not here — this skill starts it, reports what it produced, and carries the two
decisions back to the user.

```
review ─> verify (one agent per finding) ─┬─> draft ─> confirm? ─> post
                                          └─> judge ─> confirm? ─> approve
architecture (beside review; not verified) ─> draft (lines under "Findings") + judge

--effort <process>:
<process> stage (checklist + light review) ─> verify ─> judge (one outcome) ─> draft (PR comment) ─> confirm? ─> post
```

The architecture stage runs at `high` effort or above, or when the change carries a design signal
(contract, schema or migration file, dependency manifest, ADR or rules file, a new package directory,
more than 15 files); otherwise the log says `architecture skipped: <reason>`.

## Run it

The PR number comes from the user's message; the effort level too if they name one
(`low`, `medium`, `high`, `xhigh`, `max`, or `auto` — default `auto`, which picks the effort from
the size of the change; see docs/usage.md), or a process name when the user asks for that process
(`--effort <process>`; a name it does not know makes `review-relay` list the ones it has). Pass `--model <id>` only if
they name a model; the default is `claude-opus-5-5`. The lesson page is **off by
default**: add `--learn` only if the user's message includes `-learn` (or `--learn`, or asks for
the lesson page). Without it the pipeline runs no lesson stage at all. Each stage line reports the model that actually ran — mention it if
it is not the one asked for, since a managed policy can override the request. The approval stage runs on
`claude-haiku-5-5` by design, and `~/.review-relay/model-config.json` can give any stage its own model; that is not an
override. When reporting cost, give the total and the stages that cost the most.

Two calls, so the user sees live status in the chat:

1. Start the pipeline with Bash and `run_in_background: true`, timeout `7200000`. It must
   not run inside the Monitor below — a Monitor is killed at its 30-minute cap, and that
   would kill a long review halfway through.

   ```bash
   review-relay <pr-number> --effort <level>          # add --learn only if they asked for it
   ```

2. Arm a Monitor on its progress log, `timeout_ms: 1800000`, description
   `review-relay #<pr-number> progress`. Each new line becomes a chat notification, and the
   loop exits on the `DONE` line the script always writes last:

   ```bash
   LOG=~/.review-relay/runs/<pr-number>/progress.log
   STAMP=$(mktemp)
   # A re-run of the same PR finds the previous log, which already ends in DONE; wait for
   # this run to rewrite it so the loop does not exit on a stale line.
   until [ -f "$LOG" ] && [ "$LOG" -nt "$STAMP" ]; do sleep 1; done
   rm -f "$STAMP"
   n=0
   while :; do
     total=$(wc -l < "$LOG")
     if [ "$total" -gt "$n" ]; then sed -n "$((n + 1)),${total}p" "$LOG"; n=$total; fi
     grep -q '^DONE' "$LOG" && break
     sleep 2
   done
   ```

   Start the Monitor right after the Bash call. If the Monitor expires before `DONE`,
   re-arm it — but drop the `-nt "$STAMP"` wait from the re-armed command, since by then
   the log is already this run's; the pipeline keeps running regardless.

Relay the stream briefly — stage starts, the 30-second heartbeats (`… 4.0m · 51 tool calls
· 3 subagent(s) · <latest activity>`), each `ok`/`FAILED`, the verdict lines. Expect the
review stage alone to take 5–15 minutes (less on a re-run, which reviews only the new
commits: the log's `scope:` line says which), then one verifier per high or medium finding
and one for the low-severity ones together, then draft and judge together. Wait for `DONE` before reporting.

If verdict lines show `! ERROR` (for example "Not logged in"), say how many failed and offer
`review-relay resume <pr-number>`: on the same commit it verifies only those again, keeps the rest, and
drafts and judges again. A run that ends without a judgement (stopped or killed during draft and judge) resumes the
same way, running only draft and judge. Stream it the same way; its lines are appended to the same `progress.log`.

Every run also records a full trace (every tool call, subagents included) in
`runs/<pr>/trace.jsonl`. When you start a run, tell the user once that
`review-relay trace <pr-number>` opens a local viewer where they can watch it live, and that the
same viewer lists the history of every PR reviewed so far. It only reads files; do not start it
yourself unless they ask.

Because this runs without a TTY, the script stops after writing the draft and judgement
and posts nothing. That is the intended path here — the confirmations happen in chat.

## Report back

Read `~/.review-relay/runs/<pr>/` and give the user:

1. **The verdict table** from `verified.json` — every finding with its verdict, and the
   `correction` field wherever a verifier found the original claim wrong. The corrections
   are often the most useful output; do not drop them. List DUPLICATE findings (`≡`) too,
   with the thread they repeat, split by `still_present`: **addressed** (the concern no longer
   holds at the head) versus **still present**. A still-present duplicate is not re-posted,
   but it is outstanding — show its thread state, since "resolved" on GitHub does not mean
   fixed.
2. **The drafted review** from `draft.json`, in full. The user is agreeing to exact text,
   so show the body and every inline comment rather than summarising them. The body is short: "Looks good",
   then one line per finding worth raising from every finder, architecture concerns included (owners in
   code spans, so posting pings nobody); the details are in the inline comments.
   A run the review-loop hook started has no draft (the log says `draft skipped`): nothing is posted,
   so report the kept findings instead; `review-relay draft <pr>` writes the review if the user wants to post it.
3. **The judgement** from `judge.json` — recommendation, confidence, reasoning,
   any blockers, `risk` (the release-risk assessment: level, what could break production, blast radius, reversibility,
   rollout, detection, mitigations; it is reported only and never changes the recommendation), `outstanding` (the judge's call on every still-present duplicate: blocker,
   follow-up or accepted, with why), and `prior_review_note` when it is set.
4. **Architecture** from `architecture.json`, when the stage ran: the `fit`, and every concern with
   its severity, kind, why, alternative, refs and owners, plus the judge's call on each (`judge.json`
   → `architecture`). A `blocker` concern, or `fit: conflicts` with an ADR or rule, leads to **wait**;
   a `major` concern or `needs-decision` leads to **wait** unless a member of the named CODEOWNERS team
   has already agreed on the PR. For those, offer to draft a short question to the named owners (shown
   for review first, posted only on a yes). Mention any concerns in `dropped` only if the user asks.
   If it was skipped, say so in one line with the reason, and offer `review-relay architecture <pr-number>`
   (it runs the pass on the same commit, then drafts and judges again keeping every verdict).
5. **The approval text** from `approval.json`, in full. The judge's reasoning covers every
   verified finding, including ones the draft dropped, so it is not what gets posted when
   there is a draft. `if_posted` is used when the draft is posted first, `if_not_posted`
   when it is not. Show the one that matches what the user is choosing, or both while it
   is still open. With no draft there is no `approval.json` and the reasoning is the text.

**A process run** (`--effort <process>`, the second line of `progress.log` says `effort <name>` and the run has a
`checklist.json`): `judge.json` → `recommendation` is one of the process's outcome ids, not approve or wait. Report
instead: the **outcome** (id and label from the process config) with the judge's reason, the **checklist** from
`checklist.json` (✅ met, ⚠️ partial, ❌ missing, ➖ n/a, ❔ unknown, each with its note; it is for the user, the posted
comment does not include it), the judge's `open_questions`, findings carried over from earlier runs (`source: "prior-run"`), any points `fix-check.json` rewrote, any `Depends on <team>` blockers (another team's part, not the author's), the architecture fit, the verified
findings marked blocking or nit, and the drafted comment in full. If the process has `"approve": false`, do not ask about
approving: ask only whether to post the comment (`review-relay approve` refuses such a run).

Then ask the two questions separately, because they are separate decisions:

- Post the drafted comments?
- Approve the PR?

Never assume one answer covers both, and never read the judge's recommendation as the
user's answer — it advises, they decide, including against it.

## Act on the answers

Only after an explicit yes, and only for what was said yes to:

```bash
review-relay post <pr-number>       # posts the drafted review
review-relay approve <pr-number>    # approves with the approval text that matches what was posted
review-relay approve <pr-number> --body "..."   # approves with text the user gave or edited
```

Both read the saved run, so nothing is regenerated and the user gets exactly the text
they approved. When both are a yes, post first: `approve` picks `if_posted` only once
`posted.json` exists.

## When a stage fails

The script exits non-zero naming the stage. Every artifact that did land is still in
`runs/<pr>/`, so read what exists and tell the user which stage failed and what survived,
rather than silently re-running the whole pipeline.

## Do not

- Do not post or approve anything the user has not just said yes to in this turn.
- Do not re-review the PR yourself or add findings of your own to the draft. If you
  disagree with a finding, say so alongside the draft and let the user decide.
- Do not run the quiz half of `/pr-learn`; the pipeline builds the page only, and the
  quiz is a separate live session.
- Do not open the lesson page yourself; with `--learn` the script opens it in the browser as
  soon as the lesson stage finishes (the `lesson page opened:` line). Never add `--learn` on
  your own.
