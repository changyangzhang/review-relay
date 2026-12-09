#!/usr/bin/env bash
# Stop hook: while this session's PR (armed by pr-loop-arm.sh) has no fresh judge verdict of
# `approve` or `approve-with-comments`, block the stop and tell Claude to review, fix the verified findings and push a
# follow-up commit.
#   - A review that is still running never blocks and never counts: Claude is waiting on it.
#   - A round is counted only when a new judge verdict arrives (PR_LOOP_MAX rounds, default 4).
#   - Stops with no review running and no new verdict are nudges; after 2 in a row the loop ends.
set -u -o pipefail

MAX="${PR_LOOP_MAX:-4}"
NUDGES=2
# This repository's run folders (each repository has its own); the default folder if review-relay cannot tell.
runs_of() { (cd "${1:-.}" 2>/dev/null && review-relay runs-dir 2>/dev/null) || echo "${REVIEW_RELAY_RUNS:-${REVIEW_RELAY_HOME:-$HOME/.review-relay}/runs}"; }

input=$(cat)
sid=$(printf '%s' "$input" | jq -r '.session_id // empty' 2>/dev/null) || sid=''
cwd=$(printf '%s' "$input" | jq -r '.cwd // empty' 2>/dev/null) || cwd=''
[ -z "$sid" ] && exit 0
state="$HOME/.claude/state/pr-loop-$sid.json"
[ -f "$state" ] || exit 0

pr=$(jq -r '.pr' "$state"); iter=$(jq -r '.iter // 0' "$state"); started=$(jq -r '.started' "$state")
seen=$(jq -r '.seen // 0' "$state"); nudge=$(jq -r '.nudge // 0' "$state")
RUNS=$(runs_of "$cwd")
dir="$RUNS/$pr"; judge="$dir/judge.json"

running=0
if [ -f "$dir/run.pid" ]; then
  p=$(cat "$dir/run.pid" 2>/dev/null)
  case "$p" in '' | *[!0-9]*) ;; *) kill -0 "$p" 2>/dev/null && running=1 ;; esac
fi

m=0; rec=''
if [ -f "$judge" ]; then
  m=$(stat -f %m "$judge" 2>/dev/null || stat -c %Y "$judge")
  if [ "$m" -gt "$started" ]; then rec=$(jq -r '.recommendation // empty' "$judge"); else m=0; fi
fi

if [ "$rec" = "approve" ] || [ "$rec" = "approve-with-comments" ]; then rm -f "$state"; exit 0; fi
[ "$running" = 1 ] && exit 0

save() { jq "$1" "$state" > "$state.tmp" && mv "$state.tmp" "$state"; }

if [ "$m" -gt "$seen" ]; then
  iter=$((iter + 1))
  if [ "$iter" -ge "$MAX" ]; then
    rm -f "$state"
    printf '%s\n' "{\"systemMessage\":\"PR #$pr review loop stopped after $MAX rounds without an approval (last verdict: $rec).\"}"
    exit 0
  fi
  save ".iter = $iter | .seen = $m | .nudge = 0"
  reason="PR #$pr review loop, round $iter of $MAX: the judge said \"$rec\". Read ~/.review-relay/runs/$pr/: the CONFIRMED and PLAUSIBLE findings in verified.json, the concerns in architecture.json (if any) and the blockers in judge.json (a loop run writes no draft.json). Fix the valid ones in the code (say why for any you skip). Commit the fixes as a new commit (never amend or force-push) and push. Then run /review-relay $pr auto again and wait for it to finish; do not post or approve anything on GitHub. The loop ends when the judge says approve or approve-with-comments. An approving verdict (approve or approve-with-comments) ends the loop: fixing a leftover nit afterwards is optional and needs no new review unless the fix is large (PR_LOOP_MIN_LINES lines or more)."
else
  nudge=$((nudge + 1))
  if [ "$nudge" -gt "$NUDGES" ]; then
    rm -f "$state"
    printf '%s\n' "{\"systemMessage\":\"PR #$pr review loop ended: no review ran after $NUDGES reminders.\"}"
    exit 0
  fi
  save ".nudge = $nudge"
  reason="PR #$pr review loop: no review is running and there is no new verdict. Run /review-relay $pr auto and wait for it to finish; do not post or approve anything on GitHub. Then fix the valid CONFIRMED and PLAUSIBLE findings in verified.json, the architecture concerns and the judge's blockers, commit as a new commit (never amend or force-push), push, and review again. The loop ends when the judge says approve or approve-with-comments. An approving verdict (approve or approve-with-comments) ends the loop: fixing a leftover nit afterwards is optional and needs no new review unless the fix is large (PR_LOOP_MIN_LINES lines or more)."
fi
jq -n --arg r "$reason" '{decision:"block",reason:$r}'
exit 0
