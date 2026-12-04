#!/usr/bin/env bash
# Checks that everything review-relay needs is in place. Read-only; changes nothing.
# Run it from inside the repository you want to review (or set REVIEW_RELAY_REPO).
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
bad=0
ok()   { printf '  \033[32mok\033[0m    %s\n' "$1"; }
warn() { printf '  \033[33mwarn\033[0m  %s\n' "$1"; }
fail() { printf '  \033[31mFAIL\033[0m  %s\n' "$1"; bad=1; }

echo "Tools"
if command -v node >/dev/null; then
  major=$(node -p 'process.versions.node.split(".")[0]')
  [ "$major" -ge 20 ] && ok "node $(node -v)" || fail "node $(node -v): need 20 or newer"
else fail "node not found (https://nodejs.org)"; fi
command -v npm  >/dev/null && ok "npm $(npm -v)" || fail "npm not found"
command -v git  >/dev/null && ok "git $(git --version | cut -d' ' -f3)" || fail "git not found"
command -v gh   >/dev/null && ok "gh $(gh --version | head -1 | cut -d' ' -f3)" || fail "gh (GitHub CLI) not found: https://cli.github.com"
command -v claude >/dev/null && ok "claude $(claude --version 2>/dev/null | head -1)" || warn "claude CLI not found; the SDK can still work with ANTHROPIC_API_KEY"
command -v python3 >/dev/null && ok "python3 $(python3 -V | cut -d' ' -f2) (pr-learn)" || warn "python3 not found: the lesson pages (--learn) need it"
command -v jq >/dev/null && ok "jq (loop hooks)" || warn "jq not found: the optional loop hooks need it"

echo "Install"
[ -d "$ROOT/node_modules/@anthropic-ai/claude-agent-sdk" ] && ok "npm dependencies installed" || fail "run: npm install (in $ROOT)"
command -v review-relay >/dev/null && ok "review-relay on PATH ($(command -v review-relay))" || warn "review-relay is not on PATH; run ./install.sh or use: node $ROOT/src/review-relay.mjs"
for s in review-relay improve pr-learn; do
  [ -e "$HOME/.claude/skills/$s/SKILL.md" ] && ok "skill /$s installed" || warn "skill /$s not installed (./install.sh links it)"
done

echo "GitHub"
if command -v gh >/dev/null; then
  gh auth status >/dev/null 2>&1 && ok "gh is logged in ($(gh api user --jq .login 2>/dev/null))" || fail "gh is not logged in: run gh auth login"
  REPO="${REVIEW_RELAY_REPO:-$PWD}"
  slug=$(cd "$REPO" 2>/dev/null && gh repo view --json nameWithOwner -q .nameWithOwner 2>/dev/null)
  [ -n "$slug" ] && ok "repository: $slug (checkout: $REPO)" || warn "no GitHub repository found in $REPO; cd into a clone or set REVIEW_RELAY_REPO / REVIEW_RELAY_SLUG"
fi

echo "State"
RUNS="${REVIEW_RELAY_RUNS:-${REVIEW_RELAY_HOME:-$HOME/.review-relay}/runs}"
mkdir -p "$RUNS" 2>/dev/null && [ -w "$RUNS" ] && ok "runs folder: $RUNS" || fail "cannot write $RUNS"
CFG="${REVIEW_RELAY_INBOX_CONFIG:-${REVIEW_RELAY_HOME:-$HOME/.review-relay}/inbox-config.json}"
DBC="${REVIEW_RELAY_DB_CONFIG:-${REVIEW_RELAY_HOME:-$HOME/.review-relay}/db-config.json}"
[ -f "$DBC" ] && ok "database pass configured ($DBC)" || warn "database pass uses the generic SQL default (optional): copy config/db-config.example.json to $DBC"
[ -f "$CFG" ] && ok "Slack inbox configured ($CFG)" || warn "Slack inbox not configured (optional): copy config/inbox-config.example.json to $CFG"

echo "Jira (optional)"
JC="${REVIEW_RELAY_JIRA_CONFIG:-${REVIEW_RELAY_HOME:-$HOME/.review-relay}/jira-config.json}"
if [ -f "$JC" ] || [ -n "${JIRA_BASE_URL:-}" ]; then
  # One line per result, "level<TAB>message", so the shell helpers above do the printing.
  ROOT="$ROOT" JC="$JC" node --input-type=module -e '
    import { pathToFileURL } from "node:url";
    const { checkJira } = await import(pathToFileURL(process.env.ROOT + "/src/jira.mjs").href);
    const out = (level, msg) => console.log(level + "\t" + msg);
    try {
      const r = await checkJira(process.env.JC);
      if (!r.configured) process.exit(0);
      out("ok", `Jira site ${r.baseUrl} (mode ${r.mode})`);
      if (r.rest === "ok") out("ok", "REST API works: the token was accepted");
      else if (r.rest === "anonymous") out("ok", "anonymous access (public Jira): no token is sent");
      else if (r.rest === "no credentials") out("warn", r.mode === "rest" ? "mode is rest but JIRA_EMAIL + JIRA_API_TOKEN (or JIRA_PAT) are not set" : "no JIRA_EMAIL + JIRA_API_TOKEN (or JIRA_PAT): REST is off, the Atlassian connector in Claude will be used");
      else out("warn", `REST API check failed: ${r.rest}`);
      out(r.projectKeys.length ? "ok" : "warn", r.projectKeys.length ? `projectKeys: ${r.projectKeys.join(", ")}` : "projectKeys not set: any ticket-shaped word in a PR (ABC-123) is looked up");
    } catch (e) { out("warn", e.message); }
  ' | while IFS=$'\t' read -r level msg; do
    case "$level" in ok) ok "$msg";; *) warn "$msg";; esac
  done
else
  warn "Jira not configured (optional): copy config/jira-config.example.json to $JC, or set JIRA_BASE_URL"
fi

[ "$bad" = 0 ] && echo "Ready." || { echo "Fix the FAIL lines above."; exit 1; }
