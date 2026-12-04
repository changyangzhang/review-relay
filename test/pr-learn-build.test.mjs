// Tests for the pr-learn page builder: boundary conditions and error branches, and a second page in any language the
// learner's profile names. Run with: npm test
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const SKILL = join(dirname(fileURLToPath(import.meta.url)), "..", "skills", "pr-learn");
const example = () => JSON.parse(readFileSync(join(SKILL, "examples", "call-path.example.json"), "utf8"));

function build(...lessons) {
  return buildIn(mkdtempSync(join(tmpdir(), "pr-learn-")), ...lessons);
}
// The second lesson is written as lesson.<lang>.json; "fr" stands for any second language.
function buildIn(dir, ...lessons) {
  const files = lessons.map((l, i) => { const f = join(dir, i ? `lesson.${l.__lang ?? "fr"}.json` : "lesson.json");
    const { __lang, ...body } = l; writeFileSync(f, JSON.stringify(body)); return f; });
  const r = spawnSync("python3", [join(SKILL, "build.py"), ...files, ...(lessons.length === 1 ? ["--en-only"] : [])],
    { env: { ...process.env, PR_LEARN_PAGES: join(dir, "pages"), PR_LEARN_HOME: join(dir, "home") }, encoding: "utf8" });
  return { ...r, pages: join(dir, "pages") };
}

test("the example lesson has boundary conditions and error branches, and builds without a warning about them", () => {
  const ex = example();
  assert.ok(ex.edges?.length >= 2 && ex.errors?.length >= 2);
  const r = build(ex);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /edges|errors/);
});

test("a lesson without them builds, with a warning for each", () => {
  const { edges, errors, ...rest } = example();
  const r = build(rest);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /no 'edges'/);
  assert.match(r.stderr, /no 'errors'/);
});

test("an entry needs what triggers it and what the code then does", () => {
  const ex = example();
  ex.errors[0] = { case: "the read fails" };
  const r = build(ex);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /errors 1/);
});

test("the second-language lesson keeps the same entries, file links and PR marks", () => {
  const en = example(), other = example();
  other.edges = other.edges.slice(1);
  const r = build(en, other);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /edges/);
});

test("the page carries both sections and the template renders them", () => {
  const r = build(example());
  assert.equal(r.status, 0, r.stderr);
  const page = readFileSync(join(r.pages, readdirSync(r.pages).find((f) => f.endsWith(".html"))), "utf8");
  assert.match(page, /"edges":\s*\[/);
  assert.match(page, /"errors":\s*\[/);
  assert.match(page, /edgesTitle:'Boundary conditions'/);
  assert.match(page, /errorsTitle:'Error branches'/);
});

test("a second-language page is named by its language and takes its labels from the learner's local labels file", () => {
  const dir = mkdtempSync(join(tmpdir(), "pr-learn-"));
  mkdirSync(join(dir, "home"));
  writeFileSync(join(dir, "home", "labels.fr.json"), JSON.stringify({ name: "LOCAL-NAME", edgesTitle: "LOCAL-EDGES", htmlLang: "fr-FR" }));
  const r = buildIn(dir, example(), example());
  assert.equal(r.status, 0, r.stderr);
  const files = readdirSync(r.pages);
  const other = readFileSync(join(r.pages, files.find((f) => f.endsWith(".fr.html"))), "utf8");
  const en = readFileSync(join(r.pages, files.find((f) => /-pr-\d+\.html$/.test(f))), "utf8");
  assert.match(other, /"lang":\s*"fr"/);
  assert.match(other, /"labels":\s*\{[^}]*"edgesTitle":\s*"LOCAL-EDGES"/);
  assert.match(en, /"altLabel":\s*"LOCAL-NAME"/);
  assert.match(en, /"altHref":\s*"[^"]+\.fr\.html"/);
  assert.doesNotMatch(en, /"labels"/);
});

test("the second lesson's language comes from its file name or its lang field; without either it is refused", () => {
  const dir = mkdtempSync(join(tmpdir(), "pr-learn-"));
  writeFileSync(join(dir, "a.json"), JSON.stringify(example()));
  writeFileSync(join(dir, "b.json"), JSON.stringify({ ...example(), lang: "de" }));
  writeFileSync(join(dir, "c.json"), JSON.stringify(example()));
  const run = (...f) => spawnSync("python3", [join(SKILL, "build.py"), ...f.map((x) => join(dir, x))],
    { env: { ...process.env, PR_LEARN_PAGES: join(dir, "pages"), PR_LEARN_HOME: join(dir, "home") }, encoding: "utf8" });
  const ok = run("a.json", "b.json");
  assert.equal(ok.status, 0, ok.stderr);
  assert.ok(readdirSync(join(dir, "pages")).some((f) => f.endsWith(".de.html")));
  const bad = run("a.json", "c.json");
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /lesson\.<lang>\.json|"lang"/);
});

test("the prose budget counts characters for text written without spaces, words otherwise, whatever the language", () => {
  const long = (w) => { const ex = example(); ex.phases[0].steps[0].blocks = [{ type: "p", text: w }]; return ex; };
  const dense = build(example(), { ...long("\u4e00".repeat(500)), __lang: "xx" });
  assert.match(dense.stderr, /characters of prose/);
  const spaced = build(example(), { ...long("mot ".repeat(200)), __lang: "yy" });
  assert.match(spaced.stderr, /words of prose/);
});

test("without a local labels file the second-language page builds, with English labels and a warning", () => {
  const r = build(example(), example());
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /labels\.fr\.json/);
});

test("the skill names no language but English: a second language is the learner's local setting", () => {
  for (const f of ["SKILL.md", "build.py", "template.html", "template.path.html", "examples/call-path.example.json", "profile.example.json"]) {
    const text = readFileSync(join(SKILL, f), "utf8");
    assert.doesNotMatch(text, /[\u3400-\u9fff\uff00-\uffef\u3000-\u303f]/, f);
    assert.doesNotMatch(text, /\bzh\b|Chinese/, f);
  }
});
