// A lesson page is built in English and, when the learner's profile names one, a second language: <stem>.html and
// <stem>.<lang>.html. Nothing here knows which languages exist.
import { basename } from "node:path";

const LANG = /\.([a-z]{2,3}(?:-[A-Za-z0-9]{2,8})?)\.html$/;

export const englishPage = (file) => basename(file).replace(LANG, ".html");

export function otherPages(enFile, files) {
  const stem = englishPage(enFile).replace(/\.html$/, "");
  return files.filter((f) => f.startsWith(stem + ".") && LANG.test(f) && f.replace(LANG, "") === stem)
    .map((f) => ({ file: f, lang: f.match(LANG)[1] })).sort((a, b) => a.lang.localeCompare(b.lang));
}

const PLAIN = "short sentences, one idea each, no idioms.";
export function answerIn(lang) {
  let name = null;
  if (lang && lang !== "en") { try { const n = new Intl.DisplayNames(["en"], { type: "language" }).of(lang); name = n && n !== lang ? n : null; } catch { name = null; } }
  return name ? `Answer in ${name}: ${PLAIN} Keep identifiers and code in English.` : `Answer in English: ${PLAIN}`;
}
