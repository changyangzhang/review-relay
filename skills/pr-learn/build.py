#!/usr/bin/env python3
"""Build pr-learn lesson pages from lesson JSON files: English, and optionally one other language.

Usage: python3 build.py lesson.json lesson.<lang>.json
       python3 build.py lesson.json --en-only      (English only, on purpose)

The first file is the English lesson. The second is a translation of it into the language the learner's profile
names, with the same structure: for a quiz lesson the same quiz order, option order, `correct` index and topics,
which is what lets one answer code and one key file grade either page. Its language is the <lang> in its file
name, or its "lang" field.

Writes, into ~/.claude/pr-learn/pages/:
    <date>-pr-<n>.html         the English page
    <date>-pr-<n>.<lang>.html  the second page
    <date>-pr-<n>.key.json     correct answers and topic tags, plus both sets of written
                               questions, for grading later (quiz lessons only)

Every '<' in the embedded JSON becomes \\u003c, so no diff line, Go generic,
or JSX tag can close the script element and break the document.
"""
import json, os, re, sys, datetime


# Text written without spaces between words (Han, kana, Hangul and Thai scripts) is measured in characters; text
# with spaces in words. Decided from the text itself, so it holds for any language.
DENSE = re.compile(r"[\u0e00-\u0e7f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uff00-\uffef]")


def dense(texts):
    chars = "".join(t for t in texts if t).replace(" ", "")
    return bool(chars) and len(DENSE.findall(chars)) / len(chars) > 0.3

LETTERS = "ABCD"
BLOCK_TYPES = {"p", "table", "code", "bullets", "callout"}


def load(path):
    with open(path) as f:
        return json.load(f)


def fail(msg):
    sys.exit(msg)


def check_lesson(data, lang, label):
    """Validate one lesson file. Length rules count words, or characters for text written without spaces."""
    for field in ("pr", "title", "quiz"):
        if not data.get(field):
            fail(f"{label}: missing required field: {field}")

    quiz = data["quiz"]
    if len(quiz) != 6:
        fail(f"{label}: expected 6 quiz questions, got {len(quiz)}")
    for i, q in enumerate(quiz, 1):
        if len(q.get("options", [])) != 4:
            fail(f"{label}: question {i}: expected 4 options, got {len(q.get('options', []))}")
        if not isinstance(q.get("correct"), int) or not 0 <= q["correct"] <= 3:
            fail(f"{label}: question {i}: 'correct' must be an index 0-3")
        if not q.get("topic"):
            fail(f"{label}: question {i}: missing topic tag")
        if dense(q["options"]):
            lens = [len(o) for o in q["options"]]
            limit = 1.6
        else:
            lens = [len(o.split()) for o in q["options"]]
            limit = 1.35
        if min(lens) and max(lens) > min(lens) * limit:
            print(f"  warning: {label}: question {i} options vary in length: {lens}", file=sys.stderr)
    longest_is_correct = sum(
        1 for q in quiz
        if max(range(4), key=lambda i: len(q["options"][i])) == q["correct"]
    )
    if longest_is_correct > 1:
        print(f"  warning: {label}: the correct option is the longest one in "
              f"{longest_is_correct} of 6 questions; aim for at most 1", file=sys.stderr)

    steps = data.get("steps") or []
    if len(steps) > 12:
        fail(f"{label}: {len(steps)} steps; the most a lesson can carry is 12")
    if steps and not data.get("example"):
        print(f"  warning: {label}: no 'example'. Carry ONE worked example (real rows and numbers "
              f"from the PR's tests) through every step.", file=sys.stderr)
    if steps and not any(
        b.get("type") == "table" for st in steps for b in (st.get("blocks") or [])
    ) and not (data.get("example") or {}).get("tables"):
        print(f"  warning: {label}: no table anywhere. Show the example's rows before and after "
              f"the change as tables.", file=sys.stderr)
    if steps and not data.get("oneLine"):
        print(f"  warning: {label}: no 'oneLine' closing summary.", file=sys.stderr)
    for i, st in enumerate(steps, 1):
        if st.get("blocks"):
            prose = []
            for b in st["blocks"]:
                t = b.get("type")
                if t not in BLOCK_TYPES:
                    fail(f"{label}: step {i}: unknown block type {t!r}; use one of {sorted(BLOCK_TYPES)}")
                if t == "table":
                    n = len(b.get("headers") or [])
                    if not n or not b.get("rows"):
                        fail(f"{label}: step {i}: a table needs headers and rows")
                    for r in b["rows"]:
                        if len(r) != n:
                            fail(f"{label}: step {i}: table row {r!r} has {len(r)} cells, headers have {n}")
                if t == "p":
                    prose.append(b.get("text", ""))
                if t == "callout":
                    prose.append(b.get("text", "") + " ".join(b.get("items") or []))
                if t == "bullets":
                    prose.append(" ".join(b.get("items") or []))
        else:
            prose = (st.get("body") or []) + (st.get("after") or [])
        if dense(prose):
            size, unit, budget = sum(len(t) for t in prose), "characters", 280
        else:
            size, unit, budget = sum(len(t.split()) for t in prose), "words", 110
        if size > budget:
            print(f"  warning: {label}: step {i} is {size} {unit} of prose; the budget is {budget}. "
                  f"Move the point into a table or a result row.", file=sys.stderr)

    written = data.get("written") or []
    if len(written) != 2:
        fail(f"{label}: expected 2 written questions in 'written', got {len(written)}")
    for i, w in enumerate(written, 7):
        for field in ("q", "topic", "good"):
            if not w.get(field):
                fail(f"{label}: written question {i}: missing '{field}'")


def check_parity(en, tr):
    """The second lesson must be a translation, not a different quiz."""
    if en["pr"] != tr["pr"]:
        fail(f"the two lessons are for different PRs: {en['pr']} vs {tr['pr']}")
    for i, (a, b) in enumerate(zip(en["quiz"], tr["quiz"]), 1):
        if a["correct"] != b["correct"]:
            fail(f"question {i}: correct index differs (English {a['correct']}, translation {b['correct']}); "
                 f"the two pages share one answer code, so the option order must match")
        if a["topic"] != b["topic"]:
            fail(f"question {i}: topic differs (English {a['topic']}, translation {b['topic']})")
    if len(en.get("steps") or []) != len(tr.get("steps") or []):
        fail("the two lessons have a different number of steps")
    if bool(en.get("example")) != bool(tr.get("example")):
        fail("only one of the two lessons has an 'example'")
    if len((en.get("example") or {}).get("tables") or []) != len((tr.get("example") or {}).get("tables") or []):
        fail("the two lessons have a different number of example tables")
    for i, (a, b) in enumerate(zip(en.get("steps") or [], tr.get("steps") or []), 1):
        ta = [x.get("type") for x in a.get("blocks") or []]
        tb = [x.get("type") for x in b.get("blocks") or []]
        if ta != tb:
            fail(f"step {i}: block layout differs between the two lessons (English {ta}, translation {tb}); "
                 f"translate block for block")
        for x, y in zip(a.get("blocks") or [], b.get("blocks") or []):
            if x.get("type") == "table" and (
                    len(x.get("rows") or []) != len(y.get("rows") or [])
                    or len(x.get("headers") or []) != len(y.get("headers") or [])):
                fail(f"step {i}: a table has a different shape in the two lessons")
        def code_lines(st):
            if st.get("blocks"):
                return sum(len(x.get("lines") or []) for x in st["blocks"] if x.get("type") == "code")
            return len((st.get("code") or {}).get("lines") or [])
        la, lb = code_lines(a), code_lines(b)
        if la != lb:
            print(f"  warning: step {i} has {la} code lines in English and {lb} in the translation; "
                  f"code is copied, not translated", file=sys.stderr)
    for a, b in zip(en["written"], tr["written"]):
        if a["topic"] != b["topic"]:
            fail(f"written question topic differs (English {a['topic']}, translation {b['topic']})")


# ---- the call-path format (template.path.html): phases of steps, a layered diagram, no quiz ----
def path_steps(data):
    return [st for ph in data.get("phases") or [] for st in ph.get("steps") or []]


# Boundary conditions and error branches: each entry says what triggers it and what the code then does.
SIDE_SECTIONS = {
    "edges": "no 'edges'. List the boundary conditions of the code this PR changed (empty, missing, zero, one, "
             "at and just past a limit, duplicates, a date on the boundary): the input, what the code does, where, "
             "and the test that covers it.",
    "errors": "no 'errors'. List the error branches on the path this PR added or changed: what triggers each one, "
              "what the code does (return, wrap, log, retry, skip), what the caller or user then sees, where, and the "
              "test that covers it.",
}


def check_side_sections(data, label):
    for key, hint in SIDE_SECTIONS.items():
        items = data.get(key)
        if not items:
            print(f"  warning: {label}: {hint}", file=sys.stderr)
            continue
        if not isinstance(items, list):
            fail(f"{label}: '{key}' must be a list")
        if len(items) > 10:
            fail(f"{label}: {len(items)} {key}; keep the ones that teach something (10 at most)")
        for i, it in enumerate(items, 1):
            if not isinstance(it, dict) or not it.get("case") or not it.get("result"):
                fail(f"{label}: {key} {i} needs 'case' (what triggers it) and 'result' (what the code then does)")


def check_side_parity(en, tr):
    for key in SIDE_SECTIONS:
        a, b = en.get(key) or [], tr.get(key) or []
        if len(a) != len(b):
            fail(f"'{key}' has {len(a)} entries in English and {len(b)} in the translation; translate entry for entry")
        for i, (x, y) in enumerate(zip(a, b), 1):
            if bool(x.get("pr")) != bool(y.get("pr")) or json.dumps(x.get("where")) != json.dumps(y.get("where")) \
                    or x.get("input") != y.get("input") or x.get("test") != y.get("test"):
                fail(f"{key} {i}: 'where', 'input', 'test' or the PR mark differs between the two lessons; copy them")


def check_path_lesson(data, lang, label):
    for field in ("pr", "title", "phases", "repo"):
        if not data.get(field):
            fail(f"{label}: missing required field: {field} (repo is owner/name)")
    steps = path_steps(data)
    if not steps:
        fail(f"{label}: 'phases' has no steps")
    if len(steps) > 18:
        fail(f"{label}: {len(steps)} steps; a walkthrough this long stops being read (18 at most)")
    layer_ids = {l.get("id") for l in data.get("layers") or []}
    for i, st in enumerate(steps, 1):
        if not st.get("title"):
            fail(f"{label}: step {i} has no title")
        if not st.get("blocks"):
            fail(f"{label}: step {i} has no blocks")
        if st.get("layer") and layer_ids and st["layer"] not in layer_ids:
            fail(f"{label}: step {i} uses layer {st['layer']!r}, which is not in 'layers'")
        prose = []
        for b in st["blocks"]:
            t = b.get("type")
            if t not in BLOCK_TYPES:
                fail(f"{label}: step {i}: unknown block type {t!r}; use one of {sorted(BLOCK_TYPES)}")
            if t == "table":
                n = len(b.get("headers") or [])
                if not n or not b.get("rows"):
                    fail(f"{label}: step {i}: a table needs headers and rows")
                for r in b["rows"]:
                    if len(r) != n:
                        fail(f"{label}: step {i}: table row {r!r} has {len(r)} cells, headers have {n}")
            if t == "p":
                prose.append(b.get("text", ""))
            if t == "callout":
                prose.append(b.get("text", "") + " ".join(b.get("items") or []))
            if t == "bullets":
                prose.append(" ".join(b.get("items") or []))
        if dense(prose):
            size, unit, budget = sum(len(t) for t in prose), "characters", 420
        else:
            size, unit, budget = sum(len(t.split()) for t in prose), "words", 150
        if size > budget:
            print(f"  warning: {label}: step {i} is {size} {unit} of prose; the budget is {budget}. "
                  f"Cut it, or move the point into a code block, table or the diagram.", file=sys.stderr)
    dia = data.get("diagram") or {}
    if not dia.get("participants"):
        print(f"  warning: {label}: no 'diagram'. A path through several layers needs the sequence "
              f"diagram; without it this is only a list.", file=sys.stderr)
    else:
        ids = {p.get("id") for p in dia["participants"]}
        for j, m in enumerate(dia.get("messages") or [], 1):
            if m.get("kind") == "divider":
                continue
            if m.get("from") not in ids or m.get("to") not in ids:
                fail(f"{label}: diagram message {j} uses a participant that is not declared")
            if m.get("step") and not 1 <= m["step"] <= len(steps):
                fail(f"{label}: diagram message {j} points at step {m['step']}, but there are {len(steps)} steps")
    if not any(st.get("where") for st in steps):
        print(f"  warning: {label}: no step has 'where'. Every step should say which file and function "
              f"it is.", file=sys.stderr)
    if not (data.get("source") or {}).get("blobBase"):
        print(f"  warning: {label}: no source.blobBase, so file:line cannot link to GitHub.", file=sys.stderr)
    check_side_sections(data, label)
    if data.get("quiz") or data.get("written"):
        print(f"  note: {label}: quizzes are not part of this format; 'quiz' and 'written' are ignored.", file=sys.stderr)


def check_path_parity(en, tr):
    if en["pr"] != tr["pr"]:
        fail(f"the two lessons are for different PRs: {en['pr']} vs {tr['pr']}")
    if [l.get("id") for l in en.get("layers") or []] != [l.get("id") for l in tr.get("layers") or []]:
        fail("the two lessons declare different layers")
    pa, pb = en.get("phases") or [], tr.get("phases") or []
    if [len(p.get("steps") or []) for p in pa] != [len(p.get("steps") or []) for p in pb]:
        fail("the two lessons have different phases or a different number of steps per phase")
    for i, (a, b) in enumerate(zip(path_steps(en), path_steps(tr)), 1):
        ta = [x.get("type") for x in a.get("blocks") or []]
        tb = [x.get("type") for x in b.get("blocks") or []]
        if ta != tb:
            fail(f"step {i}: block layout differs between the two lessons (English {ta}, translation {tb}); translate block for block")
        if a.get("layer") != b.get("layer") or bool(a.get("pr")) != bool(b.get("pr")):
            fail(f"step {i}: layer or PR mark differs between the two lessons")
        wa = a.get("where") if isinstance(a.get("where"), list) else ([a["where"]] if a.get("where") else [])
        wb = b.get("where") if isinstance(b.get("where"), list) else ([b["where"]] if b.get("where") else [])
        if len(wa) != len(wb):
            fail(f"step {i}: 'where' has a different number of entries in the two lessons")
    da, db = en.get("diagram") or {}, tr.get("diagram") or {}
    if [p.get("id") for p in da.get("participants") or []] != [p.get("id") for p in db.get("participants") or []]:
        fail("the two lessons' diagrams have different participants")
    ma, mb = da.get("messages") or [], db.get("messages") or []
    if len(ma) != len(mb) or [(m.get("from"), m.get("to"), m.get("step"), m.get("kind")) for m in ma] != [(m.get("from"), m.get("to"), m.get("step"), m.get("kind")) for m in mb]:
        fail("the two lessons' diagrams have different messages; translate the text only, keep from/to/step/kind")
    check_side_parity(en, tr)


# The page's own labels (section titles, buttons) are English in the templates. A page in another language takes them
# from the learner's local pr-learn folder, next to profile.json: labels.<lang>.json. Its "name" is how the other page
# links to this one. A label it leaves out stays English.
def load_labels(lang):
    if lang == "en":
        return {}
    home = os.path.expanduser(os.environ.get("PR_LEARN_HOME", "~/.claude/pr-learn"))
    path = os.path.join(home, f"labels.{lang}.json")
    if not os.path.exists(path):
        print(f"  warning: no {path}; the {lang} page's headings and buttons stay in English.", file=sys.stderr)
        return {}
    try:
        with open(path) as f:
            labels = json.load(f)
    except json.JSONDecodeError as e:
        fail(f"{path} is not valid JSON: {e}")
    if not isinstance(labels, dict):
        fail(f"{path} must be a JSON object of labels")
    return labels


def render(tpl, data, lang, date, alt_href, labels=None, alt_label=None):
    page = {k: v for k, v in data.items() if k != "written"}
    page["lang"] = lang
    page["date"] = date
    if labels:
        page["labels"] = labels
    if alt_label:
        page["altLabel"] = alt_label
    if alt_href:
        page["altHref"] = alt_href
    blob = json.dumps(page, ensure_ascii=False).replace("<", "\\u003c")
    marker = '<script id="lesson" type="application/json">{}</script>'
    if marker not in tpl:
        fail("template.html no longer has the lesson placeholder")
    return tpl.replace(marker, '<script id="lesson" type="application/json">' + blob + '</script>', 1)


def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    flags = {a for a in sys.argv[1:] if a.startswith("--")}
    if flags - {"--en-only"} or not 1 <= len(args) <= 2:
        fail("usage: build.py lesson.json lesson.<lang>.json   (or: build.py lesson.json --en-only)")
    en_only = "--en-only" in flags
    if len(args) == 1 and not en_only:
        fail("no second lesson given. Pass the translation as lesson.<lang>.json, in the language the profile's "
             "'languages' names, or pass --en-only to build English only on purpose.")
    if len(args) == 2 and en_only:
        fail("--en-only conflicts with a second lesson file")

    en = load(args[0])
    tr = load(args[1]) if len(args) == 2 else None
    lang = None
    if tr:
        m = re.search(r"\.([a-z]{2,3}(?:-[A-Za-z0-9]{2,8})?)\.json$", os.path.basename(args[1]))
        lang = tr.get("lang") or (m.group(1) if m else None)
        if not lang or not re.fullmatch(r"[a-z]{2,3}(-[A-Za-z0-9]{2,8})?", lang):
            fail(f"name the second lesson's language: call it lesson.<lang>.json (for example lesson.de.json) "
                 f"or give it a \"lang\" field")
        if lang == "en":
            fail("the second lesson is a translation; its language cannot be en")
    is_path = "phases" in en
    if tr and ("phases" in tr) != is_path:
        fail("one lesson uses the call-path format ('phases') and the other does not")
    if is_path:
        check_path_lesson(en, "en", "English lesson")
        if tr:
            check_path_lesson(tr, lang, f"{lang} lesson")
            check_path_parity(en, tr)
    else:
        check_lesson(en, "en", "English lesson")
        if tr:
            check_lesson(tr, lang, f"{lang} lesson")
            check_parity(en, tr)

    date = en.get("date") or datetime.date.today().isoformat()

    here = os.path.dirname(os.path.abspath(__file__))
    with open(os.path.join(here, "template.path.html" if is_path else "template.html")) as f:
        tpl = f.read()

    out_dir = os.path.expanduser(os.environ.get("PR_LEARN_PAGES", "~/.claude/pr-learn/pages"))
    os.makedirs(out_dir, exist_ok=True)
    stem = f"{date}-pr-{en['pr']}"
    en_path = os.path.join(out_dir, stem + ".html")
    tr_path = os.path.join(out_dir, stem + f".{lang}.html")
    key_path = os.path.join(out_dir, stem + ".key.json")

    tr_labels = load_labels(lang) if tr else {}
    with open(en_path, "w") as f:
        f.write(render(tpl, en, "en", date, os.path.basename(tr_path) if tr else None, alt_label=tr_labels.get("name") or lang))
    if tr:
        with open(tr_path, "w") as f:
            f.write(render(tpl, tr, lang, date, os.path.basename(en_path), labels=tr_labels, alt_label="English"))

    print(en_path)
    if tr:
        print(tr_path)
    if is_path:
        return          # no quiz, so nothing to grade and no key file
    key = {
        "pr": en["pr"],
        "date": date,
        "correct": "".join(LETTERS[q["correct"]] for q in en["quiz"]),
        "topics": [q["topic"] for q in en["quiz"]],
        "shapes": [q.get("shape", "") for q in en["quiz"]],
        "written": en["written"],
    }
    if tr:
        key["written_" + lang] = tr["written"]
    with open(key_path, "w") as f:
        json.dump(key, f, indent=2, ensure_ascii=False)
    print(key_path)


if __name__ == "__main__":
    main()
