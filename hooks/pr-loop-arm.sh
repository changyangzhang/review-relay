#!/usr/bin/env bash
# PostToolUse(Bash) hook: after a successful `gh pr create` or `git push`, arm the review loop
# for this session when the current branch has an open PR and the change is big enough
# (PR_LOOP_MIN_LINES, default 50 lines added + removed). The Stop hook (pr-loop-stop.sh) runs
# the loop. An already-armed session is left alone, so the loop's own fix pushes do not reset it.
set -u -o pipefail

input=$(cat)
sid=$(printf '%s' "$input" | jq -r '.session_id // empty' 2>/dev/null) || sid=''
cmd=$(printf '%s' "$input" | jq -r '.tool_input.command // empty' 2>/dev/null) || cmd=''
[ -z "$sid" ] || [ -z "$cmd" ] && exit 0
printf '%s' "$cmd" | grep -Eq '(^|[;&|[:space:]])(gh[[:space:]]+pr[[:space:]]+create|git([[:space:]]+-C[[:space:]]+[^[:space:]]+)?[[:space:]]+push)([[:space:]]|$)' || exit 0
printf '%s' "$cmd" | grep -Eq -- '--delete|[[:space:]]-d[[:space:]]' && exit 0

state="$HOME/.claude/state/pr-loop-$sid.json"
[ -f "$state" ] && exit 0

# The push may run in another worktree (`cd <dir> && … git push`, `git -C <dir> push`) and from a
# detached HEAD (`git push origin HEAD:<branch>`), so take the folder and branch from the command.
read -r dir branch < <(printf '%s' "$cmd" | perl -0ne '
  my ($pre, $push) = /\A(.*?)(git(?:\s+-C\s+\S+)?\s+push\b[^;&|\n]*|gh\s+pr\s+create\b[^;&|\n]*)/s or exit;
  my $dir = ""; $dir = $1 while $pre =~ /(?:^|[;&|\s])cd\s+(\S+)/g;
  $dir = $1 if $push =~ /^git\s+-C\s+(\S+)/;
  my $branch = "";
  if ($push =~ /^git/) {
    my @args = grep { !/^-/ } split /\s+/, ($push =~ s/^git(?:\s+-C\s+\S+)?\s+push\s*//r);
    $branch = $1 if @args >= 2 && $args[1] =~ /(?:^|:)(?:refs\/heads\/)?([^:]+)$/ && $args[1] ne "HEAD";
  } elsif ($push =~ /--head[=\s]+(\S+)/) { $branch = $1 }
  s/^["\x27]|["\x27]$//g for $dir, $branch;
  $dir =~ s/^~(?=\/|$)/$ENV{HOME}/; $dir =~ s/^\$HOME(?=\/|$)/$ENV{HOME}/;
  print(($dir eq "" ? "." : $dir), " ", $branch, "\n");
')
[ -z "${dir:-}" ] && dir=.
cd "$dir" 2>/dev/null || exit 0
git rev-parse --is-inside-work-tree >/dev/null 2>&1 || exit 0
[ -z "${branch:-}" ] && branch=$(git branch --show-current 2>/dev/null)
[ -z "$branch" ] && exit 0
pr=$(gh pr list --head "$branch" --state open --limit 1 --json number -q '.[0].number' 2>/dev/null)
case "$pr" in '' | *[!0-9]*) exit 0 ;; esac

# Skip small changes. For `gh pr create` the size is the whole PR; for `git push` it is what
# this push added on top of the remote branch (the whole PR when the branch was just created).
# PR_LOOP_MIN_LINES (default 50) is added + removed lines; if the size cannot be read, arm anyway.
MIN="${PR_LOOP_MIN_LINES:-50}"
lines=''
if ! printf '%s' "$cmd" | grep -Eq '(^|[;&|[:space:]])gh[[:space:]]+pr[[:space:]]+create([[:space:]]|$)'; then
  up=$(git rev-parse --abbrev-ref --symbolic-full-name '@{upstream}' 2>/dev/null) || up="origin/$branch"
  prev=$(git rev-parse -q --verify "$up@{1}" 2>/dev/null) || prev=''
  cur=$(git rev-parse -q --verify "$up" 2>/dev/null) || cur=''
  if [ -n "$prev" ] && [ -n "$cur" ] && [ "$prev" != "$cur" ]; then
    lines=$(git diff --numstat "$prev" "$cur" 2>/dev/null | awk '$1 != "-" {n+=$1+$2} END {print n+0}')
  fi
fi
[ -z "$lines" ] && lines=$(gh pr view "$pr" --json additions,deletions -q '.additions + .deletions' 2>/dev/null)
case "$lines" in '' | *[!0-9]*) ;; *) [ "$lines" -lt "$MIN" ] && exit 0 ;; esac

mkdir -p "$HOME/.claude/state"
find "$HOME/.claude/state" -maxdepth 1 -name 'pr-loop-*.json' -type f -mtime +7 -delete 2>/dev/null || true
jq -n --argjson pr "$pr" --argjson started "$(date +%s)" '{pr:$pr,iter:0,started:$started}' > "$state"
exit 0
