#!/usr/bin/env bash
# Installs review-relay for your user: npm dependencies, the `review-relay` command, and the Claude
# Code skills (/review-relay, /improve, /pr-learn). Everything is a symlink into this checkout, so
# `git pull` updates it. Safe to run again.
#
#   ./install.sh                 command + skills
#   ./install.sh --hooks         also add the optional review-loop hooks (three) to ~/.claude/settings.json
#   ./install.sh --uninstall     remove the links this script made
#   BIN_DIR=~/bin ./install.sh   put the command somewhere else (default ~/.local/bin)
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BIN_DIR="${BIN_DIR:-$HOME/.local/bin}"
SKILLS_DIR="$HOME/.claude/skills"
SKILLS=(review-relay improve pr-learn)

link() {  # link <target> <linkpath>
  local target="$1" path="$2"
  if [ -L "$path" ] && [ "$(readlink "$path")" = "$target" ]; then echo "  already linked: $path"; return; fi
  if [ -e "$path" ] || [ -L "$path" ]; then echo "  SKIPPED $path exists and is not ours; move it away to let this script link it"; return; fi
  ln -s "$target" "$path"; echo "  linked: $path -> $target"
}
unlink_ours() {
  local target="$1" path="$2"
  if [ -L "$path" ] && [ "$(readlink "$path")" = "$target" ]; then rm "$path"; echo "  removed: $path"; fi
}

# Links made before the rename to review-relay (command review-pr, skill pr-review).
unlink_legacy() {
  unlink_ours "$ROOT/src/review-pr.mjs" "$BIN_DIR/review-pr"
  unlink_ours "$ROOT/skills/pr-review" "$SKILLS_DIR/pr-review"
}

if [ "${1:-}" = "--uninstall" ]; then
  unlink_legacy
  unlink_ours "$ROOT/src/review-relay.mjs" "$BIN_DIR/review-relay"
  for s in "${SKILLS[@]}"; do unlink_ours "$ROOT/skills/$s" "$SKILLS_DIR/$s"; done
  echo "Done. Hooks in ~/.claude/settings.json (if you added them) and ~/.review-relay/ are left alone."
  exit 0
fi

command -v node >/dev/null || { echo "node 20+ is required"; exit 1; }
[ "$(node -p 'process.versions.node.split(".")[0]')" -ge 20 ] || { echo "node 20+ is required (found $(node -v))"; exit 1; }

echo "1. npm dependencies"
(cd "$ROOT" && npm install --no-audit --no-fund --silent)

unlink_legacy
echo "2. review-relay command"
mkdir -p "$BIN_DIR"; chmod +x "$ROOT/src/review-relay.mjs"
link "$ROOT/src/review-relay.mjs" "$BIN_DIR/review-relay"
case ":$PATH:" in *":$BIN_DIR:"*) ;; *) echo "  note: $BIN_DIR is not on your PATH; add it to your shell profile";; esac

echo "3. Claude Code skills"
mkdir -p "$SKILLS_DIR"
for s in "${SKILLS[@]}"; do link "$ROOT/skills/$s" "$SKILLS_DIR/$s"; done

if [ "${1:-}" = "--hooks" ]; then
  echo "4. review-loop hooks (optional)"
  command -v jq >/dev/null || { echo "  jq is required for --hooks"; exit 1; }
  SETTINGS="$HOME/.claude/settings.json"; [ -f "$SETTINGS" ] || echo '{}' > "$SETTINGS"
  cp "$SETTINGS" "$SETTINGS.bak-review-relay"
  if grep -q "pr-loop-stop.sh" "$SETTINGS"; then echo "  hooks already present"; else
    jq --arg arm "bash $ROOT/hooks/pr-loop-arm.sh" --arg stop "bash $ROOT/hooks/pr-loop-stop.sh" --arg guard "bash $ROOT/hooks/pr-loop-guard.sh" '
      .hooks.PostToolUse += [{matcher:"Bash",hooks:[{type:"command",command:$arm,timeout:30}]}] |
      .hooks.Stop += [{hooks:[{type:"command",command:$stop,timeout:10}]}] |
      .hooks.PreToolUse += [{matcher:"Bash",hooks:[{type:"command",command:$guard,timeout:10}]}]' "$SETTINGS" > "$SETTINGS.tmp" && mv "$SETTINGS.tmp" "$SETTINGS"
    echo "  hooks added (backup: $SETTINGS.bak-review-relay)"
  fi
fi

cat <<MSG

Done. Next:
  cd <your repository>
  $ROOT/scripts/doctor.sh     # checks gh login, the repository, Claude access
  review-relay <pr-number>       # or /review-relay <pr-number> inside Claude Code
  review-relay trace             # the local viewer

See $ROOT/README.md.
MSG
