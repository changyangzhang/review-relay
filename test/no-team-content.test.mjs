// main is shared: no tracked file names one company's organisation, repositories, teams, tickets or code. The words
// to look for are kept outside the repository (see leak-words.mjs). Run with: npm test
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT, leakWords, skipReason } from "./leak-words.mjs";

test("no tracked file names one company's organisation, repositories, teams, tickets or code", { skip: skipReason() }, () => {
  const words = leakWords();
  const files = execFileSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf8" }).split("\n").filter((f) => f && !/\.(png|jpe?g|gif|ico|webp)$/.test(f));
  const hits = [];
  for (const f of files) {
    let text; try { text = readFileSync(join(ROOT, f), "utf8"); } catch { continue; }
    text = text.replace(/data:[\w/+.-]+;base64,[A-Za-z0-9+/=]+/g, "");   // embedded images are not text
    text.split("\n").forEach((line, i) => { for (const w of words) if (w.test(line)) hits.push(`${f}:${i + 1} ${w}`); });
  }
  assert.deepEqual(hits, []);
});
