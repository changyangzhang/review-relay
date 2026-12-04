#!/usr/bin/env bash
# The setup interview: walks you through everything review-relay and its review-loop hooks need, one
# question at a time. It shows each command before it runs it and changes nothing you say no to. Safe to
# run again: what is already set up is reported and skipped.
#
#   ./scripts/setup.sh
#
# Tokens go into ~/.review-relay/env (mode 600), loaded from your shell profile; never into a config file.
# Extra steps for your team go in scripts/setup.d/*.sh (REVIEW_RELAY_SETUP_D moves it), which can use the helpers below.
# Default answers for your team go in config/setup-defaults.sh (REVIEW_RELAY_SETUP_DEFAULTS moves it): see docs/setup.md.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RR_HOME="${REVIEW_RELAY_HOME:-$HOME/.review-relay}"
BIN_DIR="${BIN_DIR:-$HOME/.local/bin}"
ENV_FILE="$RR_HOME/env"
SETTINGS="$HOME/.claude/settings.json"
case "${SHELL:-}" in */zsh) PROFILE="$HOME/.zshrc" ;; *) PROFILE="$HOME/.bashrc" ;; esac
# Answers are read from fd 3; commands get /dev/null as stdin so none of them can eat an answer. A command
# that needs you (gh auth login, brew) gets the terminal back with <&3.
exec 3<&0 0</dev/null
TTY=0; [ -t 3 ] && TTY=1

say()  { printf '%s\n' "$*"; }
ok()   { printf '  \033[32mok\033[0m    %s\n' "$*"; }
warn() { printf '  \033[33mwarn\033[0m  %s\n' "$*"; }
step() { printf '\n\033[1m%s\033[0m\n' "$*"; }
show() { printf '  $ %s\n' "$*"; }

# ask <var> <question> [default]: one line of input; the default is used on an empty answer.
ask() {
  local __v="$1" __q="$2" __d="${3:-}" __a=""
  if [ -n "$__d" ]; then printf '  %s [%s]: ' "$__q" "$__d"; else printf '  %s: ' "$__q"; fi
  IFS= read -r __a <&3 || __a=""
  [ "$TTY" = 1 ] || printf '\n'
  printf -v "$__v" '%s' "${__a:-$__d}"
}
# ask_secret <var> <question>: like ask, without echoing what you type.
ask_secret() {
  local __v="$1" __a=""
  printf '  %s (hidden): ' "$2"
  if [ "$TTY" = 1 ]; then IFS= read -rs __a <&3; else IFS= read -r __a <&3; fi
  printf '\n'
  printf -v "$__v" '%s' "$__a"
}
# yes <question> <Y|N>: true when the answer is yes.
yes() {
  local __yn
  ask __yn "$1 $( [ "$2" = Y ] && echo '[Y/n]' || echo '[y/N]')"
  case "${__yn:-$2}" in [Yy]*) return 0 ;; *) return 1 ;; esac
}
# add_line <file> <line>: append once.
add_line() { touch "$1"; grep -qxF "$2" "$1" || printf '%s\n' "$2" >> "$1"; }
# set_env <NAME> <value>: one `export NAME='value'` line in the env file, mode 600.
set_env() {
  mkdir -p "$RR_HOME"; touch "$ENV_FILE"; chmod 600 "$ENV_FILE"
  local q="${2//\'/\'\\\'\'}"
  grep -v "^export $1=" "$ENV_FILE" > "$ENV_FILE.tmp" || true
  printf "export %s='%s'\n" "$1" "$q" >> "$ENV_FILE.tmp"
  mv "$ENV_FILE.tmp" "$ENV_FILE"; chmod 600 "$ENV_FILE"
}
# write_json <file> <node expression>: the expression builds the object; answers come in through ANS_* variables.
write_json() {
  mkdir -p "$(dirname "$1")"
  node -e 'const e=process.env; const v=eval("("+process.argv[2]+")"); require("fs").writeFileSync(process.argv[1], JSON.stringify(v,null,2)+"\n")' "$1" "$2"
  ok "wrote $1"
}
# configured <file> <name>: true when the file exists and you want to keep it.
keep_existing() {
  [ -f "$1" ] || return 1
  say "  $2 is already configured ($1)."
  ! yes "Set it up again?" N
}
csv_list() { node -e 'process.stdout.write(JSON.stringify(process.argv[1].split(",").map(s=>s.trim()).filter(Boolean)))' "$1"; }

SETUP_DEFAULTS="${REVIEW_RELAY_SETUP_DEFAULTS:-$ROOT/config/setup-defaults.sh}"
[ -f "$SETUP_DEFAULTS" ] && . "$SETUP_DEFAULTS"
DEF_REPO="${DEF_REPO:-$PWD}"
DEF_JIRA="${DEF_JIRA:-N}"; DEF_JIRA_URL="${DEF_JIRA_URL:-https://your-org.atlassian.net}"; DEF_JIRA_HOW="${DEF_JIRA_HOW:-1}"; DEF_JIRA_KEYS="${DEF_JIRA_KEYS:-}"
DEF_DB_PRESET="${DEF_DB_PRESET:-}"; DEF_DB_NAME="${DEF_DB_NAME:-}"
DEF_SLACK_HOW="${DEF_SLACK_HOW:-1}"

say "review-relay setup"
say "This asks a few questions and sets up review-relay and its review-loop hooks. Every command is shown"
say "before it runs, and nothing changes unless you say yes. Press Enter to take the answer in [brackets]."
[ -f "$SETUP_DEFAULTS" ] && say "The answers in [brackets] are the defaults for ${SETUP_NAME:-your team} ($SETUP_DEFAULTS)."

step "1. Tools"
missing=()
for t in node git gh jq python3 claude; do
  if command -v "$t" >/dev/null; then ok "$t"; else warn "$t not found"; missing+=("$t"); fi
done
if command -v node >/dev/null && [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 20 ]; then warn "node $(node -v) is too old: 20 or newer"; fi
if [ "${#missing[@]}" -gt 0 ]; then
  say "  node, git and gh are required; jq for the hooks, python3 for lesson pages, claude for Claude access."
  if command -v brew >/dev/null; then
    pkgs=$(printf '%s\n' "${missing[@]}" | sed 's/^python3$/python/; s/^claude$//' | grep . | tr '\n' ' ')
    [ -n "$pkgs" ] && show "brew install $pkgs" && yes "Install them with Homebrew now?" Y && brew install $pkgs <&3
    printf '%s\n' "${missing[@]}" | grep -qx claude && say "  Claude Code: see https://claude.com/claude-code"
  fi
fi

step "2. The review-relay command and skills"
say "  install.sh installs the npm package, links review-relay into $BIN_DIR and the skills into ~/.claude/skills."
show "$ROOT/install.sh"
if yes "Run it now?" Y; then BIN_DIR="$BIN_DIR" "$ROOT/install.sh" | sed '/^Done. Next:/,$d; s/^/  /'; fi
if [ -L "$BIN_DIR/review-relay" ]; then
  case ":$PATH:" in
    *":$BIN_DIR:"*) ok "$BIN_DIR is on PATH" ;;
    *) if grep -qF "$BIN_DIR" "$PROFILE" 2>/dev/null; then ok "$PROFILE adds $BIN_DIR to PATH"
       elif yes "$BIN_DIR is not on PATH. Add it in $PROFILE?" Y; then add_line "$PROFILE" "export PATH=\"$BIN_DIR:\$PATH\""; ok "added to $PROFILE"; fi ;;
  esac
fi

step "3. Claude access"
if [ -n "${ANTHROPIC_API_KEY:-}" ]; then ok "ANTHROPIC_API_KEY is set"
elif command -v claude >/dev/null && claude auth status 2>/dev/null | grep -q '"loggedIn": *true'; then ok "Claude Code is logged in"
else
  warn "no Claude login found. Run claude, type /login, then come back (or set ANTHROPIC_API_KEY)."
  ask _ "Press Enter when you are logged in"
fi

step "4. GitHub"
if gh auth status >/dev/null 2>&1; then ok "gh is logged in as $(gh api user --jq .login 2>/dev/null)"
else
  say "  gh reads the PR and, only when you say so, posts and approves. Log in with:"
  show "gh auth login"
  yes "Run it now?" Y && gh auth login <&3
fi
ask REPO "Path to a clone of the repository you review" "$DEF_REPO"
REPO="${REPO/#\~/$HOME}"
if git -C "$REPO" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  slug=$(cd "$REPO" && gh repo view --json nameWithOwner -q .nameWithOwner 2>/dev/null)
  if [ -n "$slug" ]; then
    ok "repository $slug"
    [ "$(gh api "repos/$slug" --jq .permissions.push 2>/dev/null)" = true ] && ok "you can post reviews on $slug" || warn "no write access to $slug: reviews can be read and drafted, not posted"
  else warn "gh cannot tell which GitHub repository $REPO is; set REVIEW_RELAY_SLUG=owner/name"; fi
else warn "$REPO is not a git clone; reviews run from inside one (or set REVIEW_RELAY_REPO)"; fi
if grep -q '^export REVIEW_RELAY_REPO=' "$PROFILE" 2>/dev/null; then ok "$PROFILE sets REVIEW_RELAY_REPO"
elif yes "Set REVIEW_RELAY_REPO=$REPO in $PROFILE, so the viewer starts reviews in this clone?" Y; then
  add_line "$PROFILE" "export REVIEW_RELAY_REPO=\"$REPO\""; ok "added to $PROFILE"
fi

step "5. Jira (optional): the requirements check reads the linked issue"
JC="${REVIEW_RELAY_JIRA_CONFIG:-$RR_HOME/jira-config.json}"
if ! keep_existing "$JC" "Jira" && yes "Set up Jira?" "$DEF_JIRA"; then
  ask ANS_URL "Jira site URL" "$DEF_JIRA_URL"; export ANS_URL="${ANS_URL%/}"
  ANS_EMAIL=""; ANS_MODE=auto
  if [[ "$ANS_URL" == *.atlassian.net ]]; then
    ask how "Read issues with (1) an API token or (2) the Atlassian connector in Claude" "$DEF_JIRA_HOW"
    if [ "$how" = 2 ]; then ANS_MODE=connector
    else
      ask ANS_EMAIL "Your Jira email"
      say "  Create a token at https://id.atlassian.com/manage-profile/security/api-tokens"
      ask_secret tok "API token"; [ -n "$tok" ] && set_env JIRA_API_TOKEN "$tok" && ok "token saved in $ENV_FILE"
    fi
  else
    say "  Jira Data Center: create a personal access token under your profile -> Personal Access Tokens."
    ask_secret tok "Personal access token"; [ -n "$tok" ] && set_env JIRA_PAT "$tok" && ok "token saved in $ENV_FILE"
  fi
  ask keys "Project keys, comma separated (empty: any ABC-123 in a PR is looked up)" "$DEF_JIRA_KEYS"
  export ANS_EMAIL ANS_MODE ANS_KEYS="$(csv_list "$keys")"
  write_json "$JC" '{baseUrl: e.ANS_URL, ...(e.ANS_EMAIL ? {email: e.ANS_EMAIL} : {}), mode: e.ANS_MODE, projectKeys: JSON.parse(e.ANS_KEYS), maxIssues: 3, maxComments: 5}'
  if [ "$ANS_MODE" != connector ] && yes "Test the connection now?" Y; then
    ( [ -f "$ENV_FILE" ] && . "$ENV_FILE"; ROOT="$ROOT" JC="$JC" node --input-type=module -e '
      import { pathToFileURL } from "node:url";
      const { checkJira } = await import(pathToFileURL(process.env.ROOT + "/src/jira.mjs").href);
      const r = await checkJira(process.env.JC);
      console.log(r.rest === "ok" ? "  ok    Jira accepted the token" : `  warn  Jira check: ${r.rest}`);' )
  fi
fi

step "6. Database pass (optional): tells the db stage which files mean SQL and which rules to read"
DBC="${REVIEW_RELAY_DB_CONFIG:-$RR_HOME/db-config.json}"
say "  Without it a generic SQL check runs on *.sql and migration folders."
if keep_existing "$DBC" "The database pass"; then :
elif [ -f "$DEF_DB_PRESET" ]; then
  if yes "Use the database rules for ${DEF_DB_NAME:-your team} ($DEF_DB_PRESET)?" Y; then
    mkdir -p "$RR_HOME"; cp "$DEF_DB_PRESET" "$DBC"; ok "copied to $DBC"
  fi
elif yes "Copy the example to $DBC to edit later?" N; then
  mkdir -p "$RR_HOME"; cp "$ROOT/config/db-config.example.json" "$DBC"; ok "copied; edit the paths and guidance for your repository"
fi

step "7. Slack inbox (optional): lists the PRs people ask you to review on Slack"
IC="${REVIEW_RELAY_INBOX_CONFIG:-$RR_HOME/inbox-config.json}"
if ! keep_existing "$IC" "The Slack inbox" && yes "Set up the Slack inbox?" N; then
  say "  It reads Slack through your own Slack connection in Claude. Your member ID: Slack profile -> ... -> Copy member ID."
  ask ANS_USER "Your Slack member ID (U...)"
  ask chans "Channel IDs where review requests are posted, comma separated (empty: DMs only)"
  ask how "Slack connection: (1) claude.ai Slack connector or (2) Claude Code Slack plugin" "$DEF_SLACK_HOW"
  export ANS_USER ANS_CHANS="$(csv_list "$chans")"
  export ANS_PREFIX=$([ "$how" = 2 ] && echo mcp__plugin_slack_slack__slack_ || echo mcp__claude_ai_Slack__slack_)
  write_json "$IC" '{slackUserId: e.ANS_USER, mentionGroups: [], channels: JSON.parse(e.ANS_CHANS).map(id => ({id, name: id})), pollHours: 12, maxPollHours: 48, retainDays: 14, pollModel: "claude-haiku-4-5-20251001", slackToolPrefix: e.ANS_PREFIX}'
fi

for extra in "${REVIEW_RELAY_SETUP_D:-$ROOT/scripts/setup.d}"/*.sh; do [ -f "$extra" ] && . "$extra"; done

step "Hooks: the review loop"
say "  After gh pr create or git push of 50+ changed lines, Claude Code reviews the PR, fixes the valid"
say "  findings, pushes and reviews again until the judge approves (at most 4 rounds). Nothing is posted."
if [ -f "$SETTINGS" ] && grep -q "pr-loop-stop.sh" "$SETTINGS"; then ok "hooks already configured in $SETTINGS"
elif ! command -v jq >/dev/null; then warn "the hooks need jq; install it and run this again"
else
  show "$ROOT/install.sh --hooks"
  if yes "Add the three hooks to $SETTINGS (a backup is kept)?" Y; then BIN_DIR="$BIN_DIR" "$ROOT/install.sh" --hooks | sed '/^Done. Next:/,$d; s/^/  /'; fi
fi

if [ -f "$ENV_FILE" ]; then
  line="[ -f \"$ENV_FILE\" ] && . \"$ENV_FILE\""
  if grep -qxF "$line" "$PROFILE" 2>/dev/null; then ok "$PROFILE loads $ENV_FILE"
  elif yes "Load $ENV_FILE from $PROFILE, so the tokens reach reviews the hooks start?" Y; then add_line "$PROFILE" "$line"; ok "added to $PROFILE"; fi
fi

step "Check"
if [ -f "$SETTINGS" ] && grep -q "pr-loop-stop.sh" "$SETTINGS"; then
  bad=0
  for h in pr-loop-arm.sh pr-loop-stop.sh pr-loop-guard.sh; do
    cmd=$(jq -r --arg h "$h" '[.hooks[]?[]?.hooks[]?.command | select(contains($h))][0] // empty' "$SETTINGS")
    f="${cmd#bash }"
    if [ -z "$cmd" ]; then warn "$h is missing from $SETTINGS"; bad=1
    elif [ ! -f "$f" ]; then warn "$h points at $f, which does not exist (moved checkout? run install.sh --hooks again)"; bad=1; fi
  done
  [ "$bad" = 0 ] && ok "hooks: all three are in $SETTINGS and point at this checkout"
  [ -f "$HOME/.claude/skills/review-relay/SKILL.md" ] && ok "the /review-relay skill the loop runs is installed" || warn "the /review-relay skill is not installed; run install.sh"
fi
(cd "$REPO" 2>/dev/null || cd "$ROOT"; [ -f "$ENV_FILE" ] && . "$ENV_FILE"; bash "$ROOT/scripts/doctor.sh") | sed 's/^/  /'

cat <<MSG

Next:
  1. Open a new terminal (or: source $PROFILE), so PATH and the tokens are loaded.
  2. Start a new Claude Code session in your clone: hooks and skills load when a session starts.
  3. Try one review by hand:   review-relay <pr-number>     and watch it in: review-relay trace
  4. The loop starts by itself the next time Claude runs gh pr create or git push on a 50+ line change.
Run this again any time; it only asks about what is not set up yet.
MSG
