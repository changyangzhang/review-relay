// The words a public branch must never contain (one company's organisation, repositories, teams, processes and code)
// are kept outside the repository, so the repository does not spell out what it guards against. One term per line in
// $REVIEW_RELAY_LEAK_WORDS or ~/.review-relay/leak-words.txt: a plain term matches as a whole word in any case, a line
// written /regex/flags is used as it is, and # starts a comment. Without the file the leak tests are skipped.
// A branch that carries a team's own content has a .team-branch file at its root and skips them too.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const ROOT = new URL("..", import.meta.url).pathname;
export const teamBranch = existsSync(join(ROOT, ".team-branch"));
const FILE = process.env.REVIEW_RELAY_LEAK_WORDS || join(homedir(), ".review-relay", "leak-words.txt");
const esc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function leakWords() {
  if (!existsSync(FILE)) return null;
  return readFileSync(FILE, "utf8").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#")).map((l) => {
    const m = /^\/(.+)\/([a-z]*)$/.exec(l);
    return m ? new RegExp(m[1], m[2]) : new RegExp(`(^|[^\\w-])${esc(l)}(?![\\w])`, "i");
  });
}

export const skipReason = () => (teamBranch ? "a team branch" : leakWords() ? false : `no leak-word list at ${FILE}`);
