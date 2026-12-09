# Dependencies

Everything the tool needs, what it is used for, and what happens without it.

## Required

| Dependency | Version | Used for | Check |
|---|---|---|---|
| **Node.js** | 20 or newer (the SDK itself needs 18+) | runs the pipeline, the viewer and the CLI | `node -v` |
| **npm** | any recent | installs the one npm package | `npm -v` |
| **git** | any recent | the agents read code with `git show <sha>:<path>`; a clone of the repository must exist locally | `git --version` |
| **GitHub CLI (`gh`)** | 2.x, logged in | reads the PR, threads and reviews; posts and approves when you ask | `gh auth status` |
| **Claude access** | see below | every stage is a Claude Agent SDK session | `claude --version` |
| **A local clone** of the repository you review | - | the agents run with this as their working directory | `REVIEW_RELAY_REPO` or run from inside it |

### Claude access

The pipeline uses `@anthropic-ai/claude-agent-sdk`, which starts a Claude Code process. It needs
**one** of:

- a logged-in **Claude Code** (`claude` in a terminal, a subscription or an organisation login), or
- `ANTHROPIC_API_KEY` in the environment (plus the usual `CLAUDE_CODE_USE_BEDROCK` / `..._VERTEX`
  variables if you go through a cloud provider).

The default model is `claude-opus-5-5` (`--model` overrides it). Your organisation's policy can restrict
which models are available; each stage line in the log shows the model that actually ran.

### GitHub permissions

`gh` needs to read the repository. **Posting and approving need write access** to pull requests: the
token must be allowed to create reviews. Reading never changes anything.

## npm package

| Package | Version | Why |
|---|---|---|
| `@anthropic-ai/claude-agent-sdk` | `^0.3.300` | `query()`, hooks, subagents, structured output. Older 0.1.x versions have no `effort` option and will not work. |

It brings a platform binary as an optional dependency (macOS, Linux and Windows builds exist).
There are no other runtime packages: the viewer is plain Node `http` plus one HTML file with no build step.

## Optional

| Dependency | Needed for | Without it |
|---|---|---|
| **Python 3.8+** | the lesson pages: `skills/pr-learn/build.py` renders lesson JSON into HTML | `--learn` and `/pr-learn` fail; the review itself is unaffected |
| **jq** | the review-loop hooks (`hooks/*.sh`) and `install.sh --hooks` | the hooks do nothing; everything else works |
| **A browser** | the viewer and lesson pages (`open` on macOS, `xdg-open` on Linux) | open the printed URL by hand |
| **Jira access** | linked-issue context for the requirements check and the judge: an API token (`JIRA_EMAIL` + `JIRA_API_TOKEN` on Cloud, `JIRA_PAT` on Data Center) or the Atlassian connector in Claude, plus `~/.review-relay/jira-config.json` or `JIRA_BASE_URL` | no requirements stage; the review and judge run without Jira context |
| **Slack connection in Claude** | the Slack inbox: either claude.ai's Slack connector (tool names start `mcp__claude_ai_Slack__slack_`) or the Claude Code Slack plugin (`mcp__plugin_slack_slack__slack_`) | the inbox is switched off; set `slackToolPrefix` for your connector |
| **Internet access to fonts.googleapis.com** | the lesson pages load two web fonts | the pages fall back to system fonts |

## Claude Code skills it installs

`install.sh` symlinks three skills into `~/.claude/skills/`: `review-relay`, `improve`, `pr-learn`. They
need nothing beyond the items above. The review stage runs Claude Code's **built-in `/code-review`** (`<effort> <pr-url>`), so it needs a Claude Code
version that has it (2.1.308 does; run `claude --version`). If yours does not, set `REVIEW_RELAY_COMMAND=inline` to
use the review instructions in `src/stages.mjs`, or set it to your own review skill's slash command.

## What it reads and writes on your machine

| Path | What | Created by |
|---|---|---|
| `~/.review-relay/runs/`, `~/.review-relay/repos/*/*/runs/` | run folders (one per repository), Slack inbox data | the tool (`REVIEW_RELAY_HOME` / `REVIEW_RELAY_RUNS` move it) |
| `~/.review-relay/inbox-config.json` | your Slack settings (optional) | you |
| `~/.review-relay/mcp-servers.json` | the MCP server names seen in session init messages, so the inbox poll and the Jira read can deny the ones they do not use | the tool |
| `~/.review-relay/env` | your Jira token as an `export` line, mode 600, loaded from your shell profile (optional) | `scripts/setup.sh` |
| `~/.review-relay/jira-config.json` | your Jira site and settings (optional; tokens come from the environment, never from this file) | you |
| `~/.claude/pr-learn/pages/` | generated lesson pages (`PR_LEARN_PAGES` moves it) | pr-learn |
| `~/.claude/pr-learn/profile.json` | your background, for the lessons | pr-learn survey |
| `~/.claude/skills/{review-relay,improve,pr-learn}` | symlinks into this checkout | `install.sh` |
| `~/.local/bin/review-relay` | symlink to `src/review-relay.mjs` (`BIN_DIR` moves it) | `install.sh` |
| `~/.claude/state/pr-loop-<session>.json` | loop-hook state | the hooks (only if you enabled them) |
| `~/.claude/settings.json` | three hook entries, backup alongside | `install.sh --hooks` (or the setup interview) only |
| `~/.zshrc` or `~/.bashrc` | a PATH line for `~/.local/bin` and a line loading `~/.review-relay/env`, each only if you say yes | `scripts/setup.sh` |

Network: GitHub (through `gh`), the Claude API (through the SDK), and, if you use them, Slack (through Claude's connector)
and your Jira site (REST with your token, or through Claude's Atlassian connector). The viewer listens on `127.0.0.1` only.
