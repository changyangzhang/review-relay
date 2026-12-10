<p align="center"><img src="docs/images/logo.svg" alt="review-relay logo" width="72"></p>

# review-relay

Review a pull request with a pipeline of Claude agents that you control from code, then read, edit and post the
result from a local web UI with live tracing of every agent step. **Nothing is posted without your yes.**

![The pipeline: gather, then review, db and requirements, then one verifier per finding, then draft and judge, then your two decisions, post and approve; architecture (not verified) goes straight to draft and judge, and lesson feeds nothing](docs/images/pipeline.png)

## Key points

- **Every finding is verified by a fresh agent** that has not seen the reviewer's reasoning, reads the code at the PR
  head, and knows what has already been said on the PR, so repeats are dropped instead of posted again. High and
  medium findings get one each; low-severity ones share one, and one that comes back blocking is checked again alone.
- **Optional stages run only when they apply:** a database pass for SQL and schema changes, a lifecycle pass for
  long-lived work (streams, listeners, background loops) and the server code it meets, a requirements check
  against the linked Jira issue, an architecture pass against the repo's ADRs, rules and CODEOWNERS, and a lesson page.
- **A re-run after new commits reviews only those commits** (`--full` for the whole PR); a rebase, or new commits
  that are most of the change, gets a full review.
- **Nothing confirmed is lost between runs:** a re-run keeps earlier runs' confirmed findings even when this run's
  finders missed them (verified again only where their file changed), and re-checks earlier architecture concerns. In a process run, the changes
  the judge asks for are checked (callers, flag-off behaviour, written rules) before they are drafted.
- **The judge decides on the merge, not the wording:** `approve`, `approve-with-comments` or `wait`, plus a private
  release-risk assessment. It never sees the draft, and never holds your own or too-new posts, or another team's
  existing gap, against the author.
- **Process mode:** `--effort <process>` reviews under a named process (`processes/<name>.json`) that ends in one of
  its own outcomes and one PR comment, instead of approve or wait.
- **One main model, cheaper where it is safe:** Opus 5.5 by default (or `--model`, or the viewer's dropdown); the approval
  text runs on Haiku, and `model-config.json` sets any stage's model. The viewer shows each step's cost and model.
- **Evals per agent:** `npm run eval -- <agent> --model <id>` replays past runs and compares with what they produced;
  `npm test` checks the code around the agents without calling a model.
- **You decide:** post and approve are two separate actions, in the CLI or the viewer. Stages cannot write to GitHub.

## Quick start

You need Node 20+, git, the [GitHub CLI](https://cli.github.com) logged in, and Claude access (a logged-in
[Claude Code](https://claude.com/claude-code) or `ANTHROPIC_API_KEY`).

```bash
git clone https://github.com/changyangzhang/review-relay.git && cd review-relay
./scripts/setup.sh                    # a step-by-step interview: install, logins, tokens, the loop hooks

cd ~/path/to/the-repo-you-review
~/path/to/review-relay/scripts/doctor.sh   # checks everything, changes nothing

review-relay 1234                     # review PR #1234 (effort picked from its size)
review-relay trace                    # the viewer at http://127.0.0.1:7878
```

In Claude Code: `/review-relay 1234`. A review takes about 5-15 minutes and, for a small PR, roughly $1-3.
[Setup](docs/setup.md) explains each step of the interview and how to do it by hand; `./install.sh` alone installs
just the command and skills.

## Commands

```
review-relay <pr> [--effort auto|low|medium|high|xhigh|max|<process>] [--model <id>] [--learn] [--stack] [--full]
review-relay post <pr>             post the drafted review (a COMMENT review)
review-relay approve <pr>          approve, with text that matches what was posted
review-relay resume <pr>           finish a run cut off after review (failed verifiers, then draft and judge)
review-relay draft <pr>            write the review a review-loop run skipped
review-relay architecture <pr>     add the architecture pass to a finished run
review-relay plan <file>           the architecture pass on an implementation plan, before any code
review-relay trace                 the viewer
```

## Learn more

| Doc | What is in it |
|---|---|
| [Setup](docs/setup.md) | the setup interview step by step: tools, logins, Jira and Slack tokens, the loop hooks, and what to check when a hook does not fire |
| [Usage](docs/usage.md) | every command, effort and `--effort auto`, process mode, the skills, the review-loop hooks, the run files, cost, known limits |
| [The viewer](docs/viewer.md) | live tracing, the flow diagram, editing and posting, Ask Claude, the Slack inbox |
| [Configuration](docs/configuration.md) | environment variables, Jira, database and architecture passes, process files, Slack, troubleshooting |
| [Evals](docs/evals.md) | replaying past runs per agent on another model or prompt, and the bar each agent must pass |
| [Architecture](docs/architecture.md) | why a pipeline, how it is built on the Agent SDK, the design decisions, the safety model, extending it |
| [Dependencies](docs/dependencies.md) | what has to be installed |
| [Intro deck](docs/review-relay-intro.html) | a 30-minute talk; open it in a browser, click a pipeline box for each agent, N shows speaker notes |

## License

[MIT](LICENSE). The lesson-page idea of a flow-ordered walkthrough is adapted from
[explain-diff-html](https://github.com/malav2110/explain-diff-html) (MIT).
