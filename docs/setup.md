# Setup

One command walks you through everything, one question at a time:

```bash
git clone https://github.com/changyangzhang/review-relay.git && cd review-relay
./scripts/setup.sh
```

It shows each command before it runs it, changes nothing you say no to, and can be run again at any time: what is
already set up is reported and skipped. The steps below are what it asks, in order, with the commands to do each one
by hand if you prefer. The goal at the end: the review-loop hooks fire on your next `gh pr create` or `git push`, and
every stage they start has the tools and tokens it needs.

## What you need

| | Required | Where it comes from |
|---|---|---|
| Node 20+, git, `gh` | yes | `brew install node git gh` (the interview offers this when Homebrew is there) |
| Claude access | yes | a logged-in Claude Code (`claude`, then `/login`) or `ANTHROPIC_API_KEY` |
| A GitHub login with write access | yes, to post | `gh auth login`; reading works without write access |
| A local clone of the repository you review | yes | `git clone ...` |
| `jq` | for the hooks | `brew install jq` |
| `python3` | for lesson pages | `brew install python` |
| A Jira API token or PAT | optional | [id.atlassian.com → API tokens](https://id.atlassian.com/manage-profile/security/api-tokens) (Cloud), or your profile → Personal Access Tokens (Data Center) |
| A Slack connection in Claude | optional | the claude.ai Slack connector or the Claude Code Slack plugin |

## The interview

### 1. Tools

Checks `node`, `git`, `gh`, `jq`, `python3` and `claude`. Anything missing is listed with what needs it, and with
Homebrew it offers `brew install <the missing ones>`.

### 2. The command and the skills

```bash
./install.sh
```

Installs the npm package, links `review-relay` into `~/.local/bin` (`BIN_DIR` moves it) and the `/review-relay`,
`/improve` and `/pr-learn` skills into `~/.claude/skills`. If `~/.local/bin` is not on your PATH it offers to add
`export PATH="$HOME/.local/bin:$PATH"` to your shell profile (`~/.zshrc` for zsh, `~/.bashrc` otherwise).

### 3. Claude access

```bash
claude auth status        # "loggedIn": true
```

If you are not logged in: run `claude`, type `/login`, and press Enter in the interview when done. `ANTHROPIC_API_KEY`
in the environment works too.

### 4. GitHub and your repository

```bash
gh auth status            # or: gh auth login
cd ~/path/to/your-clone && gh repo view --json nameWithOwner
gh api repos/<owner>/<name> --jq .permissions.push    # true: you can post reviews
```

It asks for the path of your clone and checks that `gh` knows which repository it is and that you can post reviews there.
Then it offers `export REVIEW_RELAY_REPO="<your clone>"` in your profile, so reviews started from the viewer run in that
clone (the hooks use the folder you pushed from).

### 5. Jira (optional)

The requirements check reads the issue a PR links to. It asks for your Jira site, then:

- **Jira Cloud** (`*.atlassian.net`): an API token and your email, or the Atlassian connector in Claude (no token).
- **Data Center / Server**: a personal access token.
- **Project keys** (`ABC, DEF`), so only those keys are looked up.

It writes `~/.review-relay/jira-config.json` (site, email, keys; never the token) and puts the token in
`~/.review-relay/env` as `export JIRA_API_TOKEN='...'` (or `JIRA_PAT`), mode 600. Then it offers to test it against
`/rest/api/.../myself`. By hand: copy `config/jira-config.example.json` and set the variables in your profile.

### 6. Database pass (optional)

Copies `config/db-config.example.json` to `~/.review-relay/db-config.json` for you to edit: which paths mean "this PR
touches this database" and which repository docs hold your SQL rules. Without it a generic SQL check runs on `*.sql` and
migration folders. See [Configuration](configuration.md#database-pass-db-configjson).

### 7. Slack inbox (optional)

Asks for your Slack member ID (Slack profile → ⋯ → Copy member ID), the channel IDs where review requests are posted and
which Slack connection your Claude has. It writes `~/.review-relay/inbox-config.json`; add `mentionGroups` there later.
See [Configuration](configuration.md#slack-inbox-optional).

### Team steps

Every `scripts/setup.d/*.sh` runs here (`REVIEW_RELAY_SETUP_D` moves the folder), so a team branch can add its own
questions (a reviewer CLI login, for example) with the same helpers: `step`, `ask`, `ask_secret`, `yes`, `ok`, `warn`,
`show`, `set_env`, `write_json` and `keep_existing`.

## Defaults for your team

A team that reviews the same repository can ship its answers so each person only presses Enter. Put a
`config/setup-defaults.sh` on the team's branch (`REVIEW_RELAY_SETUP_DEFAULTS` moves it); the interview sources it first and
shows its values in the [brackets]. Nothing in it is a secret: tokens are still typed by each person.

```bash
SETUP_NAME="Acme web"                              # shown at the start
DEF_REPO="$HOME/src/acme-web"                      # the clone path offered
DEF_JIRA=Y                                         # offer Jira with yes as the default
DEF_JIRA_URL="https://acme.atlassian.net"
DEF_JIRA_HOW=2                                     # 1 an API token, 2 the Atlassian connector in Claude
DEF_JIRA_KEYS="WEB, API"
DEF_DB_PRESET="$ROOT/config/acme/db-config.json"   # copied as your database pass rules
DEF_DB_NAME="acme-web"
DEF_SLACK_HOW=1                                    # 1 the claude.ai Slack connector, 2 the Claude Code Slack plugin
```

### The hooks

```bash
./install.sh --hooks
```

Adds three Claude Code hooks to `~/.claude/settings.json` (a backup is kept as `settings.json.bak-review-relay`):

| Hook | Script | What it does |
|---|---|---|
| `PostToolUse` (Bash) | `hooks/pr-loop-arm.sh` | after `gh pr create` or `git push` of 50+ changed lines on a branch with an open PR, arms the loop |
| `Stop` | `hooks/pr-loop-stop.sh` | keeps the session going: review, fix, push, review again, until the judge approves (at most 4 rounds) |
| `PreToolUse` (Bash) | `hooks/pr-loop-guard.sh` | stops a needless second review once the PR is approved |

When the interview created `~/.review-relay/env`, it offers to load it from your profile with
`[ -f ~/.review-relay/env ] && . ~/.review-relay/env`, so the reviews the hooks start see your tokens.

### Check

Confirms all three hooks are in `settings.json` and point at scripts that exist (a moved checkout breaks them: run
`./install.sh --hooks` again), that the `/review-relay` skill the loop runs is installed, then runs
`scripts/doctor.sh` from your clone with the env file loaded.

## After setup

1. Open a new terminal (or `source ~/.zshrc`), so PATH and the tokens are loaded.
2. Start a **new** Claude Code session in your clone: hooks and skills are read when a session starts.
3. Try one review by hand: `review-relay <pr-number>`, and watch it with `review-relay trace`.
4. The loop starts by itself the next time Claude runs `gh pr create` or `git push` on a change of 50+ lines
   (`PR_LOOP_MIN_LINES`, at most `PR_LOOP_MAX` rounds).

## When the hook does not fire

| Symptom | Check |
|---|---|
| nothing happens after a push | the session started before the hooks were added: start a new one. The change is under 50 lines: lower `PR_LOOP_MIN_LINES`. The branch has no open PR. |
| `jq: command not found` in the hook output | install jq; the hooks do nothing without it |
| the loop says `review-relay: command not found` | `~/.local/bin` is not on the PATH Claude Code sees: add it to your profile and restart Claude Code |
| a review runs without Jira | the env file is not loaded in that shell: `grep review-relay/env ~/.zshrc` |
| hooks point at an old path | you moved the checkout: run `./install.sh --hooks` again (it skips entries already there, so remove the old three first) |

To turn the loop off, remove the three entries from `~/.claude/settings.json`. `./install.sh --uninstall` removes the links;
your configs in `~/.review-relay/` are left alone.
