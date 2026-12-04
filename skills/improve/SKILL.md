---
name: improve
description: Run the review-fix loop on a PR by hand: review it with /review-relay medium, fix the draft's comments in the code, push a follow-up commit, and repeat until the judge says approve. Use when the user types /improve, optionally with a PR number.
user-invocable: true
disable-model-invocation: true
---

# Improve

The manual version of the automatic loop that starts after `gh pr create` or `git push`
(`~/.claude/hooks/pr-loop-*.sh`). The user typing `/improve` is the go-ahead to commit and push
the fixes this loop makes.

## Pick the PR

A number or link in the user's message wins. Otherwise use the open PR for the current branch:

```bash
gh pr list --head "$(git branch --show-current)" --state open --limit 1 --json number,title
```

If there is none, stop and say so. Do not create a PR.

## Each round (at most 4)

1. Run `/review-relay <pr> medium` and wait for it to finish. Do not post or approve anything on
   GitHub; those two confirmations belong to the user.
2. Read `~/.review-relay/runs/<pr>/judge.json`. If `recommendation` is `approve` or
   `approve-with-comments`, stop the loop and report it (list the remaining comments).
3. Otherwise read `draft.json` and the judge's `blockers` and `outstanding`. Fix the valid
   comments in the code. For any you skip, say why in one line.
4. Commit the fixes as a new commit and push. Never amend or force-push. Then start the next
   round, so the review sees the pushed head.

After round 4 without an approve, stop and report the last verdict and what is still open.

An approving verdict (`approve` or `approve-with-comments`) ends the loop. Fixing a leftover comment afterwards is optional and
does not need another review unless the fix is large (50 or more changed lines). A small follow-up push is just pushed.
A review-relay command for a PR the judge already approved is denied once when the follow-up is small; run it again only if
the user asked for it.

## Report

One short summary at the end: rounds run, the final verdict, what was fixed, what was skipped
and why, and the cost if the pipeline printed it.
