// Which Claude account a stage's session uses, for the viewer's Settings tab. Worked out the way Claude Code does it:
// the `env` of each settings file the stage loads, layered over the process environment (later files win), then the
// claude.ai login in ~/.claude.json when no key is set. Never the key itself: only where it came from and a short
// fingerprint, so two keys can be told apart.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const readJSON = (f) => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return null; } };
const KEYS = ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"];
const fingerprint = (v) => createHash("sha256").update(String(v)).digest("hex").slice(0, 8);

// sources: the settingSources the stage loads ("user", "project", "local"); cwd: the repository it runs in.
export function claudeAccount({ home = homedir(), cwd = process.cwd(), sources = ["user", "project", "local"], env = process.env } = {}) {
  const files = { user: [join(home, ".claude", "settings.json"), "user settings (~/.claude/settings.json)"],
    project: [join(cwd, ".claude", "settings.json"), "project settings (.claude/settings.json)"],
    local: [join(cwd, ".claude", "settings.local.json"), "local settings (.claude/settings.local.json)"] };
  const vars = {}, from = {};
  for (const k of Object.keys(env ?? {})) if (env[k]) { vars[k] = env[k]; from[k] = "environment"; }
  for (const s of ["user", "project", "local"].filter((x) => sources.includes(x))) {
    const e = readJSON(files[s][0])?.env;
    if (e && typeof e === "object") for (const [k, v] of Object.entries(e)) { if (v) { vars[k] = v; from[k] = files[s][1]; } else { delete vars[k]; delete from[k]; } }
  }
  if (vars.CLAUDE_CODE_USE_BEDROCK || vars.CLAUDE_CODE_USE_VERTEX) {
    const which = vars.CLAUDE_CODE_USE_BEDROCK ? "Bedrock" : "Vertex";
    return { kind: "cloud", provider: which, region: vars.AWS_REGION || vars.CLOUD_ML_REGION || null, from: from.CLAUDE_CODE_USE_BEDROCK || from.CLAUDE_CODE_USE_VERTEX };
  }
  const via = KEYS.find((k) => vars[k]);
  if (via) {
    let host = "api.anthropic.com";
    try { if (vars.ANTHROPIC_BASE_URL) host = new URL(vars.ANTHROPIC_BASE_URL).host; } catch { host = String(vars.ANTHROPIC_BASE_URL); }
    return { kind: vars.ANTHROPIC_BASE_URL ? "gateway" : "api key", host, via, from: from[via], key: fingerprint(vars[via]) };
  }
  const login = readJSON(join(home, ".claude.json"))?.oauthAccount;
  if (login) return { kind: "login", org: login.organizationName ?? null, email: login.emailAddress ?? null, plan: login.billingType ?? null, from: "claude.ai login (~/.claude.json)" };
  return { kind: "none" };
}

// One line for logs and the viewer.
export function accountLine(a) {
  if (!a) return "not recorded";
  if (a.kind === "gateway" || a.kind === "api key") return `${a.kind === "gateway" ? "gateway " + a.host : "Anthropic API"} · ${a.via} from ${a.from} · key ${a.key}`;
  if (a.kind === "login") return `claude.ai login · ${[a.org, a.email].filter(Boolean).join(" · ")}`;
  if (a.kind === "cloud") return `${a.provider}${a.region ? " (" + a.region + ")" : ""} · from ${a.from}`;
  return "no Claude account found";
}
