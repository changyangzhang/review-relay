---
name: pr-learn
description: Use when the user wants to study or learn from a pull request, open or merged: understand what changed and why by following one concrete example through the code, layer by layer, with the file and function at every hop. Also covers studying a PR before reviewing or merging it. No quiz.
user-invocable: true
disable-model-invocation: false
---

# PR Learn

A walkthrough of one pull request as a **call path**: one concrete input (a user question, a request, a row of data) followed from where it enters, through each layer of the system, to where the effect lands, with the file and function at every hop and the real data at the points that matter. It is built as a self-contained HTML page that stays on disk, in English and, when the profile asks, one other language. It works on an open PR and on a merged one; the best moment is usually while CI runs, before the merge.

There is no quiz, no scoring and no XP. The page is the product; the only conversation afterwards is the learner asking about the PR in the chat. Run it from start to finish. Never ask "shall I continue?"

## Who this teaches

Read the profile first, before anything else:

```bash
cat ~/.claude/pr-learn/profile.json
```

**If the file does not exist, run the survey below and write it.** Do not guess, and do not fall back to teaching a generic reader — a lesson pitched at the wrong level wastes the whole twenty minutes.

The fields and what each one changes:

| Field | What it does |
|---|---|
| `strong_in` | Areas to move through quickly. Do not explain these. |
| `some_experience` | Name the concept, skip the basics. |
| `new_to` | Whole technologies that need building up, not reminding. |
| `never_used` | Specific mechanisms that each get their own step, per the rule below. |
| `analogy_language` | Compare new ideas to this language. `null` means explain in the language itself — no analogies. |
| `plain_english` | `true` means short sentences, one idea each, no idioms. `false` means normal technical English. It changes register only — the step budget is the same either way. |
| `languages` | Pages to build: `["en"]` (default when missing), or `["en","<lang>"]` with a language code (`de`, `ja`, `pt-BR`) for a second page. |
| `notes` | Free text. Read it; it holds what the fields cannot. |

**Anything not listed is unknown.** The four lists are claims, not a complete map. A technology absent from all of them has no claim behind it, so treat it as new. That is the difference between teaching a PR's concurrency model and assuming the reader already knows the framework around it.

Granularity: `strong_in` and `new_to` hold technologies — go, postgres, frontend. `never_used` holds specific mechanisms — goroutines, `select`, row policies. A technology in `strong_in` does not clear a mechanism listed in `never_used`; the narrower field wins.

Only the gaps the diff actually touches matter. A reader new to the frontend learns nothing from a backend PR mentioning React, so ignore the parts of the profile this change does not reach rather than manufacturing relevance for them.

Never assume knowledge the profile does not claim. Pointers, interfaces, struct tags, error wrapping and column-store behaviour all need a one-line explanation the first time unless `strong_in` covers them.

When a session reveals a gap the profile does not list — the learner says they have never used something, or an answer shows they cannot reason about a mechanism — add it to `never_used` and say you did. That is how the profile gets accurate: from what actually happened, not from what they guessed about themselves on day one.

### The survey, when there is no profile yet

Say one line: this happens only the first time. Then **read the PR and give the three-sentence brief first** — it needs no profile, and it gives the questions a context instead of opening with a form. Survey after that, build the page after the answers.

One `AskUserQuestion` call, four questions. Keep to four options each; the tool refuses more.

Fill the options from this PR, not from a fixed list: the main languages, datastores, frameworks and mechanisms its diff touches (for example `Go`, `TypeScript`, `Postgres`, `a message queue`, `goroutines and channels`, `React`).

1. **Which of these do you write confidently?** (multi) — up to four technologies the PR touches
2. **Which have you not used in real code?** (multi) — up to four technologies or mechanisms the PR touches
3. **When something is new to you, should I compare it to a language you know?** — `Yes, TypeScript` · `Yes, Python` · `Yes, Java or C#` · `No, explain it in the language it is written in`
4. **How should the writing read?** — `Short sentences, no idioms — English is not my first language` · `Normal technical English`
5. **Which languages should the page be built in?** — `English only` · `English and one more language` (they name it; take its language code)

Write plain words in the options. The survey that asks whether someone wants simple English must not itself use an idiom.

**Mapping, so two runs of the same answers produce the same file.** Use lowercase technology names, one token each (`go`, `typescript`, `postgres`, `react`, `kafka`), the same spelling every time.

| Answer | Writes |
|---|---|
| Q1 each technology | added to `strong_in` |
| Q2 a technology | added to `new_to` unless Q1 claimed it |
| Q2 a mechanism (goroutines, row policies, ...) | added to `never_used`, one token per mechanism |
| Q3 | `analogy_language`: `"typescript"`, `"python"`, `"java"`, or `null` |
| Q4 | `plain_english`: `true` or `false` |
| Q5 | `languages`: `["en"]`, or `["en","<lang>"]` with the code of the language they named |

`name` is never asked. Take it from `git config user.name`, or leave it out. `some_experience` and `notes` start empty — the survey cannot see them, and they fill in later by hand or from what a session reveals.

Anything in neither answer is simply unlisted, which already means unknown.

**Then show them what you wrote**, in four or five lines, and say: tell me if any of this is wrong and I will fix it before we start. A profile shapes the next twenty minutes; the learner should see it once.

```bash
cat > ~/.claude/pr-learn/profile.json <<'EOF'
{ "name": "", "strong_in": [], "some_experience": [], "new_to": [],
  "never_used": [], "analogy_language": "typescript", "plain_english": true,
  "languages": ["en"], "notes": "" }
EOF
```

An old `progress.json` from the quiz days is ignored; nothing reads it any more.

## Picking the PR

`/pr-learn 1234` or a full PR link — use that PR.

`/pr-learn` with nothing — resolve it from the current worktree. Try the open PR for this branch **first**, because studying a PR before merging it is the point:

```bash
REPO=$(gh repo view --json nameWithOwner -q .nameWithOwner)
BR=$(git rev-parse --abbrev-ref HEAD)
gh pr list --repo "$REPO" --head "$BR" --state open   --limit 1 --json number,title,isDraft
gh pr list --repo "$REPO" --head "$BR" --state merged --limit 1 --json number,title
```

If both are empty, fall back to the PR that merged the current commit:

```bash
gh api "repos/$REPO/commits/$(git rev-parse HEAD)/pulls" --jq '.[] | select(.merged_at != null) | "\(.number) \(.title)"'
```

Say which of the three found it. The commit fallback can land on the PR that produced the commit you are sitting on rather than your own work. If all three are empty, stop and list the five most recent PRs, open and merged, so the learner can rerun with a number.

An explicit number or link always wins, and works whether the PR is open, merged, or a draft.

## Reading the PR

```bash
gh pr view <n> --repo "$REPO" --json number,title,author,state,mergedAt,body,files,additions,deletions,isDraft,reviewDecision,headRefName,headRefOid
gh pr diff <n> --repo "$REPO"
gh pr view <n> --repo "$REPO" --comments
gh api "repos/$REPO/pulls/<n>/comments" --jq '.[] | "\(.path):\(.line) \(.user.login): \(.body)"'
```

Always read the review comments. The pull request description says what the author decided. The review thread says what someone pushed back on and how the author answered. That argument is usually the best material in the whole session, and it is where the sharpest step of the page comes from.

For surrounding code, fetch first so you read the real state and not a stale worktree. Which ref depends on `mergedAt`:

```bash
# merged PR (mergedAt is set)
git fetch -q origin master && git show origin/master:<path>

# open PR (mergedAt is null) — read the PR's own branch
git fetch -q origin pull/<n>/head && git show FETCH_HEAD:<path>
```

Neither touches the working tree or switches branches, so this is safe to run from any worktree, on any branch, with uncommitted work in progress. Never use `gh pr checkout`: it moves the learner's branch.

If the diff is over about 1500 lines, teach the 3 or 4 files that carry the change and say plainly which files you skipped.

**If the PR is merged,** check whether the story has moved on. If it says work was left to a follow-up, search for it and see whether it merged. A decision to defer reads very differently once you know how it turned out, and the learner is studying this weeks later, not on the day.

Decide which case you are in from `state`, not from `mergedAt`. `MERGED` and `OPEN` are the two lessons. `CLOSED` means closed without merging: there is nothing to teach from abandoned code, so say that and stop.

**If the PR is open,** the follow-up check does not apply. Do these instead:

- Say so plainly in the brief, and put the state in `stats`: the word open, the `reviewDecision` in lower case, the line and file counts, then the head branch and the short `headRefOid`. Leave `mergedAt` out of the JSON.
- Read the review thread as a live argument, not as history. `gh pr view --comments` is not enough: it truncates long bodies and never says whether a thread is resolved. Ask for that directly:

  ```bash
  gh api graphql -f query='{repository(owner:"<owner>",name:"<repo>"){pullRequest(number:<n>){
    reviewThreads(first:30){nodes{isResolved isOutdated path line
      comments(first:10){nodes{author{login} body}}}}}}}'
  ```

- Resolution state exists on **inline threads only**. A conversation-level review — a bot's long review body, a plain comment — carries none. So a filter on `isResolved == false` can report nothing live while the three sharpest points sit in an untracked conversation comment. Read those separately, and look for what the author did *not* act on.
- Note whether it is a draft and what `reviewDecision` says. A draft gets a lighter session — the code will still move.
- Frame the session as a review aid: if the learner cannot follow why the code is shaped this way, that is a reason to look again before merging. Say that once, in one sentence, **in the chat**.
- Keep every claim tied to the current head. An open PR can gain commits between the page being built and the learner reading it, so put the head branch name in the brief.

## The session

1. **Brief, in the chat.** Three sentences: what the PR changes, who noticed or why it exists, and what is different now for a user. Put the same three sentences in the page's `brief`. This is the one thing said twice, on purpose, so the chat makes sense on its own.
2. **Build the page** (below), in the languages the profile lists, and open each: `open <page>.html` (and `open <page>.<lang>.html` when the profile lists a second language). Say in two lines that the walkthrough is open, that it stays on disk, and that the diagram's arrows jump to their steps. Do not paste the walkthrough into the chat as well.
3. **Answer questions.** If the learner asks about the PR, answer in plain English (or the language they wrote in), from the code. Nothing is graded or counted.

## The page

**You never write HTML.** You write JSON; `build.py` and the template render it and escape every string. A diff line holding `<-ctx.Done()`, a Go generic or a JSX tag would otherwise close the script element and destroy the page.

**English is always built; a second page too when the profile's `languages` names another language** (skip the rest of this section otherwise). Below, `<lang>` is that language's code. Write the English lesson first as `<scratchpad>/lesson.json`, then `<scratchpad>/lesson.<lang>.json` as a **translation** of it, not a second lesson:

- Same structure: same `layers` ids, same phases and number of steps per phase, same block types in the same order inside each step, same `where` entries, same diagram participants and messages (`from`, `to`, `step`, `kind`), same `layer` and `pr` marks, same `edges` and `errors` entries. `build.py` rejects a mismatch.
- Translate prose only: `heading`, `title`, `lede`, `question`, `brief`, `stats`, labels and subs of layers and participants, diagram `text`, phase and step titles, `blocks` text, `callout` text, `cards`, `oneLine`, `decision`, `footer`, and the `case`, `result` and `seen` of each `edges` and `errors` entry.
- Copy, never translate: code lines, file paths, identifiers, PR numbers, branch names and shas, ids.
- Write the translation the way the profile asks for English: short sentences, one idea each, no idioms. Keep English technical terms (`retryPolicy`, `omitempty`) and explain each once in the translation's language.

```bash
python3 <skill dir>/build.py <scratchpad>/lesson.json <scratchpad>/lesson.<lang>.json   # or: build.py <scratchpad>/lesson.json --en-only
```

The page's own headings and buttons are English in the templates. For the second page, `build.py` reads them from the learner's local `~/.claude/pr-learn/labels.<lang>.json`, next to the profile; its `name` is the link text the English page shows for it (a label it leaves out stays English, and the build warns when the file is missing). Never put translated labels in the skill folder.

It writes `~/.claude/pr-learn/pages/<date>-pr-<n>.html` and `<date>-pr-<n>.<lang>.html` and prints both paths; each page links to the other. Pass `--en-only` instead of the second file when the profile says English only. Fix every warning it prints and build again. **Read `examples/call-path.example.json` before writing the first lesson of a session**: it is the style to match.

### The idea: one question, followed through the layers

Pick ONE concrete input before writing anything. Good ones: a question a user types, a GraphQL request, an order with real numbers, a row. Put it in `question` (the page no longer shows it as a banner; it only guides the steps and `lede`). For a PR with a test fixture, take the input from that test so the values are real and checkable (name the test file where you quote it). The page then follows **that input** from entry to effect. Every step says which file and function it is in, what happens to the input there, and shows the real data at the points where the data changes shape.

Choose the layers the path really crosses, 3 to 7 of them (`Browser`, `GraphQL`, `Chat core`, `Model provider`, `Tools`, `Data` was one; `API`, `Business logic`, `Store`, `Database`, `Pipeline` are others). Use the repo's own layer names, from its CLAUDE.md or AGENTS.md or its directory structure. Each layer gets a colour automatically, in order.

### The JSON

```json
{
  "pr": 123, "repo": "<owner>/<repo>",
  "title": "the PR title",
  "heading": "How <the question> travels through <the system>",
  "eyebrow": "<repo> · <area> · PR #<n>",
  "lede": "One or two sentences: what the page follows and how to read it. Steps marked #123 are the ones this PR added or changed.",
  "question": "The concrete input, in the words a user would use.",
  "brief": "The same three sentences you said in the chat.",
  "stats": "open · review_required · +703 / -5 · rp-branch @ abc1234",
  "source": { "blobBase": "https://github.com/<owner>/<repo>/blob/<full head sha>", "branch": "rp-...", "sha": "abc1234" },
  "layers": [ { "id": "gql", "label": "GraphQL" }, { "id": "tools", "label": "Tools" } ],
  "diagram": {
    "title": "The layers", "intro": "One sentence on how the layers hand the input along.",
    "participants": [ { "id": "G", "label": "GraphQL", "sub": "subscription.go", "layer": "gql" } ],
    "messages": [
      { "kind": "divider", "text": "Every request" },
      { "from": "W", "to": "G", "text": "chatStream(messages)", "step": 5 },
      { "from": "G", "to": "G", "text": "validate", "step": 6 },
      { "from": "G", "to": "W", "kind": "return", "text": "messages" }
    ]
  },
  "phases": [
    { "eyebrow": "Phase 1 · once, at server start", "title": "Wiring the tool in", "intro": "optional",
      "steps": [ {
        "title": "Pass it into the tool options", "layer": "tools", "pr": true,
        "where": [ { "path": "internal/api/handler.go", "line": 255 },
                   { "path": "internal/api/tools.go", "line": 93, "text": "tools.go:93 RegisterFor" }, { "code": "toolHandler" } ],
        "blocks": [ { "type": "p", "text": "Short sentences with `code` inline." },
                    { "type": "code", "label": "optional", "lines": [ { "t": "+ added line", "k": "add" } ] } ] } ] }
  ],
  "edges": [ { "case": "Both calls time out", "input": "Authorize: timeout, timeout", "result": "Charge stops after the second try.",
               "where": [ { "path": "internal/orders/payments.go", "line": 74 } ], "pr": true, "test": "TestChargeGivesUpAfterTwoTimeouts" } ],
  "errors": [ { "case": "The gateway declines the card", "input": "402 card_declined", "result": "Not retried; returns `ErrDeclined`.",
                "seen": "\"Your card was declined\"", "where": [ { "path": "internal/orders/payments.go", "line": 66 } ], "pr": true, "test": null } ],
  "glossary": [ { "term": "word", "def": "one line" } ],
  "oneLine": "The whole PR in one sentence.",
  "decision": { "title": "...", "body": [ "..." ] },
  "cards": [ { "title": "What the next PR adds", "text": "..." } ],
  "footer": "Line numbers are from branch X at sha Y and will drift as the code changes.",
  "date": "2026-10-28"
}
```

Everything except `pr`, `title` and `phases` is optional, but a lesson without `diagram`, `question` and `where` is only a list, and `build.py` warns about each. Block types are `p`, `code`, `table`, `bullets` and `callout`; `code` lines have `k` of `ctx`, `add`, `del` or `note`; a `table` takes `caption`, `headers`, `rows` (strings), `mark` (row indexes shaded green) and `bad` (shaded red); `callout` kinds are `note`, `wrong`, `result`, `go` and `idea`. Inline, a backtick pair becomes `code` and `**x**` becomes bold; nothing else is interpreted.

### The diagram

- It is the whole path at a glance. One participant per component the input passes through (at most 8), each with its `label` and, in `sub`, the file or package. `layer` colours it.
- `messages` are in execution order. A call goes from caller to callee; the answer coming back is `"kind": "return"` (dashed). `from` equal to `to` is a call into itself (a loop). A `"kind": "divider"` row labels a change of phase.
- `step` is the 1-based number of the step that explains this arrow, counted across all phases. The arrow's label then links to that step. Give every non-trivial call a `step`; returns usually need none.
- Labels are short: the function and the one thing that matters about the call. Long ones wrap onto two lines and are cut after that.
- If the system has a setup phase (wiring at server start) and a per-request phase, show only the per-request path in the diagram and cover the wiring in the first phase of steps.

### The steps

- Group steps in **phases** when the story has more than one moment (once at start, then every request; before and after a migration). One phase is fine.
- Each step: a `title` that says what happens at this hop ("The registry runs the handler"), the `layer` it runs in, `where` (file and line, linked to GitHub through `source.blobBase`; a bare function name goes in as `{"code": "name"}`), and `blocks`.
- Mark `"pr": true` on the steps whose code this PR added or changed. That is how the reader sees what is new on a path that is mostly old.
- Show the data. When the input changes shape at a hop, put the real value in a `code` block or a `table`: the JSON the model sees, the SQL that runs, the rows before and after. A claim like "the result is grouped by type" is much weaker than the grouped result.
- At most about 150 words of prose per step (420 characters in a language written without spaces between words). When a step is longer, the fix is a code block, a table or a bullet list, not more prose.
- A tempting wrong reading gets a `callout` of kind `wrong`, with the right answer next to it.
- Order by the path the input takes, never by filename or by diff order. When execution order and understanding order disagree, put both in one step and say which runs first.
- End with `cards` for what sits around the path: the next PR in a stack and what it will do with this, other consumers of the same code, how it is tested. And `oneLine`: the whole PR in one sentence, for someone who skipped the steps.
- `decision`: the single most interesting choice in the PR, where the author picked one option over another, explained in full. Skip it when there isn't one.

### Boundary conditions and error branches

The steps follow one input along the path it really takes. Two sections after them cover what that one input
does not show: `edges` (boundary conditions) and `errors` (error branches). They are built from the code at the head, not from
what the code should do.

- `edges`: 3 to 8 boundary conditions of the code this PR added or changed. Look for empty and missing input (an empty
  list, nil, a missing row), zero and one, the value at a limit and just past it, duplicates, a date on the boundary
  (today, a past end), and two callers at once when the code shares state. Only the ones the code treats differently,
  or should.
- `errors`: every error branch on the path this PR added or changed, and the old ones it now reaches differently.
  For each one: what triggers it, what the code does (returns, wraps, logs, retries, skips or swallows it), and in
  `seen` what the caller or user ends up seeing.
- Each entry: `case` (what triggers it, in plain words), `input` (the real value, copied as code), `result` (what the
  code does, with the actual value where it matters), `where` (file and line, as in a step), `pr: true` when this PR
  added or changed that branch, and `test`: the test that covers it, or `null` when nothing does. An untested branch is
  worth showing: the page marks it "not tested".
- A branch the code does not handle (an empty list that panics, an error that is dropped) is an entry too. Say what
  happens and cite the line. When you are reasoning about it rather than reading it, say so.
- When a branch changes the story of the main path, it gets a step of its own instead, and its entry here only points to
  that step.
- In the translation, translate `case`, `result` and `seen`, and copy `input`, `where`, `test` and `pr`.

### Rules that still apply

- **Mark your guesses as guesses.** The record rarely says why code is shaped a certain way, and working that out is most of the value. When you reason it out, say so: "that looks like why the guard counts predicates, though nothing in the PR says so." Never assert a motive, a history or a duration that no commit, comment or review thread gives.
- **Introduce every name before you use it.** List the identifiers the page will name and check each is defined in one line before the step that uses it.
- **A load-bearing mechanism gets its own step, not a glossary line.** Ask what the change actually turns on (a migration turns on transaction and locking rules, a storage-engine PR on how that engine reads). Check it against `never_used` and `new_to` in the profile; if it is there, or is the kind of thing that would be (`defer`, generics, transaction boundaries, row policies, partitioning), it gets a short step of its own before the step that relies on it, with a two-line example and a comparison in `analogy_language`.
- **Give the actual value.** `stores.Len() == 1` teaches something; "a count check" does not.
- **Name what you cut.** In a shortened snippet write `// cut: the nil-filter guard`, never a bare `// ...`.
- Every idea new to this learner gets a comparison in their `analogy_language` (a `callout` of kind `go`, or a short labelled code block), or a plain explanation when that field is `null`.
- The review thread is the best material on an open PR. Teach what a reviewer pushed back on and how the author answered, as its own step, and look for what the author did *not* act on.

**Line numbers.** For a **merged** PR use current `origin/master`, because that is what the learner opens weeks later; for an **open** PR use the head you fetched. Put the full head sha in `source.blobBase` (`https://github.com/<repo>/blob/<sha>`), so every link is a permalink that survives a force-push, and put the short sha in `stats` and `footer`. Say in the `footer` that line numbers drift.

## Common mistakes

| Mistake | Fix |
|---|---|
| Explaining the code in the abstract | Pick one concrete input and follow it. Every step says what happens to it at that hop. |
| A page with no diagram | A path through several layers needs the sequence diagram. Without it the page is a list. |
| Steps without `where` | Every step names its file and function. Link line numbers through `source.blobBase`. |
| Not marking what the PR changed | `"pr": true` on every step whose code this PR added or changed. |
| Prose-heavy steps | Under about 150 words. Show the data in a code block or a table. |
| Ordering by file or by diff | Order by the path the input takes. |
| Only the main path | Add `edges` and `errors`: the boundary conditions and error branches of the changed code, each with its file:line and its test, or `null` when there is none. |
| Diagram arrows without `step` | Give every non-trivial call a `step` so the arrow links to its explanation. |
| Skipping the second page when the profile asks for it | Build both in the same command. |
| Changing structure in the translation | It is a translation: same layers, steps, block types, diagram arrows. |
| Translating code, paths or identifiers | Copy them. Only prose is translated. |
| Writing the page HTML yourself | Write the JSON and run `build.py`. |
| Pasting the walkthrough into the chat as well | The page is the walkthrough. In the chat, say it is open. |
| Adding a quiz, a score or XP | Gone on purpose. Do not bring it back. |
| Stating a motive no commit or comment gives | Mark it as your own reading, or cut it. |
| Asking the learner anything mid-run | The page is built without questions. The learner reads it, then asks. |

## Legacy format

Older lessons used `steps`, `example`, `quiz` and `written` and were built with `template.html`. `build.py` still builds such a file (a lesson with `phases` uses the new template, one without uses the old one), but do not write new lessons that way.

## Sources

The call-path page (layers, a sequence diagram whose arrows link to steps, a call-stack rail of steps tagged by layer, file:line links, "this PR changed it" marks) follows a hand-written call-path explainer that the original author pointed at as the target. The flow-ordered walkthrough and the rule that difficulty lives in the content are adapted from [explain-diff-html](https://github.com/malav2110/explain-diff-html) (MIT), which grew out of Geoffrey Litt's explain-diff gist.
