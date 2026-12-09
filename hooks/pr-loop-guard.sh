#!/usr/bin/env bash
# PreToolUse(Bash) hook: once the judge has approved (approve or approve-with-comments) a PR in this
# session's review loop, do not start another review for a small follow-up fix. The first attempt is
# denied with a reason; if the user really asked for it, Claude retries and the second attempt passes.
# "Small" = fewer than PR_LOOP_MIN_LINES (default 50) added + removed lines since the reviewed commit.
# Fails open: anything it cannot work out lets the command through.
set -u -o pipefail

MIN="${PR_LOOP_MIN_LINES:-50}"
# This repository's run folders (each repository has its own); the default folder if review-relay cannot tell.
runs_of() { (cd "${1:-.}" 2>/dev/null && review-relay runs-dir 2>/dev/null) || echo "${REVIEW_RELAY_RUNS:-${REVIEW_RELAY_HOME:-$HOME/.review-relay}/runs}"; }

input=$(cat)
sid=$(printf '%s' "$input" | jq -r '.session_id // empty' 2>/dev/null) || sid=''
cmd=$(printf '%s' "$input" | jq -r '.tool_input.command // empty' 2>/dev/null) || cmd=''
cwd=$(printf '%s' "$input" | jq -r '.cwd // empty' 2>/dev/null) || cwd=''
[ -z "$sid" ] || [ -z "$cmd" ] && exit 0

# Only a command that starts a review: `review-relay <number>` or `review-relay <PR url>`.
pr=$(printf '%s' "$cmd" | sed -nE 's#.*(^|[;&|[:space:]])review-relay[[:space:]]+(https?://[^[:space:]]*/pull/)?([0-9]+)([[:space:]]|$).*#\3#p' | head -1)
[ -z "$pr" ] && exit 0

state="$HOME/.claude/state/pr-loop-$sid.json"
[ -f "$state" ] || exit 0
[ "$(jq -r '.pr' "$state")" = "$pr" ] || exit 0
RUNS=$(runs_of "$cwd")
started=$(jq -r '.started // 0' "$state")

# This command starts a review inside an armed review loop: leave a short-lived marker so review-relay
# records that the hook (not a person) triggered it. review-relay reads and deletes it within seconds.
mkdir -p "$HOME/.claude/state"
printf '{"t":%s000,"sid":"%s"}' "$(date +%s)" "$sid" > "$HOME/.claude/state/pr-loop-trigger-$pr.json"

judge="$RUNS/$pr/judge.json"
[ -f "$judge" ] || exit 0
m=$(stat -f %m "$judge" 2>/dev/null || stat -c %Y "$judge")
[ "$m" -gt "$started" ] || exit 0
rec=$(jq -r '.recommendation // empty' "$judge")
[ "$rec" = "approve" ] || [ "$rec" = "approve-with-comments" ] || exit 0

# Already denied once for this verdict: let it through.
[ "$(jq -r '.guard // 0' "$state")" = "$m" ] && exit 0

# The commit that was reviewed (second field of the run's second log line) vs. where the branch is now.
sha=$(sed -n 2p "$RUNS/$pr/progress.log" 2>/dev/null | awk -F' · ' '{print $2}')
[ -n "$sha" ] || exit 0
dirs=()
cd_target=$(printf '%s' "$cmd" | sed -nE 's#^[[:space:]]*cd[[:space:]]+("([^"]+)"|([^[:space:];&]+)).*#\2\3#p' | head -1)
[ -n "$cd_target" ] && dirs+=("$cd_target"); [ -n "$cwd" ] && dirs+=("$cwd")
lines=''
for d in "${dirs[@]}"; do
  [ -d "$d" ] || continue
  if git -C "$d" cat-file -e "$sha^{commit}" 2>/dev/null; then
    lines=$(git -C "$d" diff --numstat "$sha" HEAD 2>/dev/null | awk '$1 != "-" {n+=$1+$2} END {print n+0}')
    break
  fi
done
case "$lines" in '' | *[!0-9]*) exit 0 ;; esac
[ "$lines" -ge "$MIN" ] && exit 0

jq --argjson g "$m" '.guard = $g' "$state" > "$state.tmp" && mv "$state.tmp" "$state"
reason="PR #$pr was already approved by the judge ($rec) and only $lines lines changed since the reviewed commit (under $MIN). A small follow-up fix does not need another review: fix what you want, push, and report. If the user explicitly asked for another review, run the same command again and it will go through."
jq -n --arg r "$reason" '{hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"deny",permissionDecisionReason:$r}}'
exit 0
