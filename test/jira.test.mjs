// Tests for src/jira.mjs. No real Jira is needed: the REST path runs against a local mock server and
// the connector path against a fake query(). Run with: npm test
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adfToText, connectorIssue, findIssueKeys, flagQuotes, gatherJira, hasRestAuth, JiraError, jiraForRun, loadJiraConfig, quotedFrom, renderJira, restIssue } from "../src/jira.mjs";

const cfgOf = (over = {}) => ({ baseUrl: "https://acme.atlassian.net", mode: "auto", projectKeys: [], maxIssues: 3, maxComments: 5,
  apiVersion: "3", auth: { email: "me@acme.com", token: "tok", pat: "" }, connector: { toolPrefixes: ["mcp__atlassian__"], model: "m" }, ...over });

const ISSUE = (key = "ABC-123") => ({ key, fields: {
  summary: "Keep the store filter on single select",
  description: { type: "doc", content: [
    { type: "paragraph", content: [{ type: "text", text: "Acceptance criteria:" }] },
    { type: "bulletList", content: [
      { type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "filter survives a single store" }] }] },
      { type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "no change for multi select" }] }] } ] } ] },
  issuetype: { name: "Story" }, status: { name: "In Progress" }, priority: { name: "High" }, labels: ["backend"],
  components: [{ name: "orders" }], parent: { key: "ABC-100", fields: { summary: "Order stores" } },
  issuelinks: [{ type: { outward: "blocks", inward: "is blocked by" }, outwardIssue: { key: "ABC-124", fields: { summary: "UI follow-up", status: { name: "To Do" } } } }],
  subtasks: [{ key: "ABC-125", fields: { summary: "tests", status: { name: "Done" } } }],
  comment: { comments: Array.from({ length: 7 }, (_, i) => ({ author: { displayName: `p${i}` }, created: "2026-11-01T10:00:00.000+0000", body: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: `comment ${i}` }] }] } })) },
} });

const resp = (status, data) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

// ---- issue keys
test("findIssueKeys: title, branch, then description; deduped; ticket-shaped words ignored", () => {
  const keys = findIssueKeys(["ABC-1: fix", "feature/ABC-2-thing", "see ABC-1 and ABC-3. Uses UTF-8, SHA-256, CVE-2024-1234 and abc-9"], cfgOf());
  assert.deepEqual(keys, ["ABC-1", "ABC-2", "ABC-3"]);
});
test("findIssueKeys: with projectKeys, case is ignored (shop-123 branches count); without them it is not", () => {
  const cfg = cfgOf({ projectKeys: ["SHOP"] });
  assert.deepEqual(findIssueKeys(["", "feature/shop-42-limits", "see SHOP-7, FUN-203 and Shop-5"], cfg), ["SHOP-42", "SHOP-7", "SHOP-5"]);
  assert.deepEqual(findIssueKeys(["xshop-12 shop-12x shop-"], cfg), []);
  assert.deepEqual(findIssueKeys(["", "shop-77", "ABC-1"], cfgOf()), ["ABC-1"]);
});
test("findIssueKeys: projectKeys restricts, maxIssues caps", () => {
  assert.deepEqual(findIssueKeys(["ABC-1 XYZ-2 ABC-3"], cfgOf({ projectKeys: ["XYZ"] })), ["XYZ-2"]);
  assert.deepEqual(findIssueKeys(["ABC-1 ABC-2 ABC-3 ABC-4"], cfgOf({ maxIssues: 2 })), ["ABC-1", "ABC-2"]);
  assert.deepEqual(findIssueKeys(["shop-18-2-order-store", "", null, undefined], cfgOf()), []);
});

// ---- ADF
test("adfToText: paragraphs, lists, code, mentions", () => {
  const t = adfToText(ISSUE().fields.description);
  assert.match(t, /Acceptance criteria:/);
  assert.match(t, /- filter survives a single store/);
  assert.equal(adfToText({ type: "mention", attrs: { text: "@sam" } }), "@sam");
  assert.match(adfToText({ type: "codeBlock", content: [{ type: "text", text: "x := 1" }] }), /```\nx := 1\n```/);
  assert.equal(adfToText(null), "");
});

// ---- config
test("loadJiraConfig: off without a file or JIRA_BASE_URL; env alone is enough; tokens never come from the file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rr-jira-"));
  const file = join(dir, "jira-config.json");
  assert.equal(await loadJiraConfig(file, {}), null);
  const c = await loadJiraConfig(file, { JIRA_BASE_URL: "https://acme.atlassian.net/", JIRA_EMAIL: "a@b.c", JIRA_API_TOKEN: "t" });
  assert.equal(c.baseUrl, "https://acme.atlassian.net"); assert.equal(c.mode, "auto"); assert.equal(c.apiVersion, "3");
  await writeFile(file, JSON.stringify({ baseUrl: "https://acme.atlassian.net", token: "from-file", apiToken: "x", projectKeys: ["abc"] }));
  const d = await loadJiraConfig(file, {});
  assert.equal(d.auth.token, ""); assert.deepEqual(d.projectKeys, ["ABC"]);
  assert.equal((await loadJiraConfig(file, { JIRA_PAT: "p" })).apiVersion, "2");
});
test("loadJiraConfig: rejects unsafe or wrong settings, and mode off disables", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rr-jira-"));
  const file = join(dir, "c.json");
  const bad = async (cfg, re) => { await writeFile(file, JSON.stringify(cfg)); await assert.rejects(loadJiraConfig(file, {}), re); };
  await bad({ baseUrl: "http://acme.atlassian.net" }, /https/);
  await bad({ baseUrl: "https://user:pw@acme.atlassian.net" }, /credentials/);
  await bad({ baseUrl: "not a url" }, /not a URL/);
  await bad({ baseUrl: "https://acme.atlassian.net", mode: "soap" }, /mode/);
  await bad({ mode: "rest" }, /baseUrl/);
  await writeFile(file, JSON.stringify({ baseUrl: "https://acme.atlassian.net", mode: "off" }));
  assert.equal(await loadJiraConfig(file, {}), null);
  await writeFile(file, JSON.stringify({ baseUrl: "http://127.0.0.1:9" }));
  assert.equal((await loadJiraConfig(file, {})).baseUrl, "http://127.0.0.1:9");
});

// ---- REST, against a local mock Jira
function mockJira(handler) {
  return new Promise((resolve) => {
    const seen = [];
    const server = http.createServer((req, res) => { seen.push({ method: req.method, url: req.url, auth: req.headers.authorization }); handler(req, res); });
    server.listen(0, "127.0.0.1", () => resolve({ server, seen, baseUrl: `http://127.0.0.1:${server.address().port}` }));
  });
}
test("restIssue: GET only, the right path, Basic auth, normalised result", async () => {
  const m = await mockJira((req, res) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(ISSUE())); });
  try {
    const i = await restIssue(cfgOf({ baseUrl: m.baseUrl }), "ABC-123");
    assert.equal(m.seen.length, 1);
    assert.equal(m.seen[0].method, "GET");
    assert.match(m.seen[0].url, /^\/rest\/api\/3\/issue\/ABC-123\?fields=/);
    assert.equal(Buffer.from(m.seen[0].auth.replace("Basic ", ""), "base64").toString(), "me@acme.com:tok");
    assert.equal(i.summary, "Keep the store filter on single select");
    assert.match(i.description, /filter survives a single store/);
    assert.equal(i.status, "In Progress"); assert.equal(i.parent.key, "ABC-100");
    assert.equal(i.links[0].relation, "blocks"); assert.equal(i.subtasks[0].status, "Done");
    assert.equal(i.comments.length, 5); assert.equal(i.comments[0].text, "comment 2"); assert.equal(i.comments[4].text, "comment 6");
    assert.equal(i.url, `${m.baseUrl}/browse/ABC-123`);
  } finally { m.server.close(); }
});
test("restIssue: a personal access token is sent as Bearer; errors carry the status, not secrets", async () => {
  const codes = { "ABC-1": 401, "ABC-2": 404 };
  const m = await mockJira((req, res) => { const k = req.url.split("/")[5].split("?")[0]; res.statusCode = codes[k] ?? 200; res.end("{}"); });
  try {
    await restIssue(cfgOf({ baseUrl: m.baseUrl, apiVersion: "2", auth: { email: "", token: "", pat: "sekret-pat" } }), "ABC-9");
    assert.equal(m.seen[0].auth, "Bearer sekret-pat");
    assert.match(m.seen[0].url, /^\/rest\/api\/2\//);
    await assert.rejects(restIssue(cfgOf({ baseUrl: m.baseUrl }), "ABC-1"), (e) => e instanceof JiraError && e.status === 401 && !/tok/.test(e.message));
    await assert.rejects(restIssue(cfgOf({ baseUrl: m.baseUrl }), "ABC-2"), (e) => e.status === 404);
  } finally { m.server.close(); }
});
test("restIssue: never follows a redirect (credentials stay on the configured site); rejects a non-key", async () => {
  const other = await mockJira((req, res) => res.end("{}"));
  const m = await mockJira((req, res) => { res.statusCode = 302; res.setHeader("location", other.baseUrl + "/steal"); res.end(); });
  try {
    await assert.rejects(restIssue(cfgOf({ baseUrl: m.baseUrl }), "ABC-1"), /could not reach Jira/);
    assert.equal(other.seen.length, 0);
    await assert.rejects(restIssue(cfgOf({ baseUrl: m.baseUrl }), "../../etc/passwd"), /not an issue key/);
    assert.equal(m.seen.length, 1);
  } finally { m.server.close(); other.server.close(); }
});

// ---- connector, with a fake query()
const fakeQuery = (issue, { call = true } = {}) => async function* () {
  if (call) yield { type: "assistant", message: { content: [{ type: "tool_use", name: "mcp__atlassian__getJiraIssue" }] } };
  yield { type: "result", subtype: "success", is_error: false, structured_output: issue };
};
test("connectorIssue: reads through the allowed tool only, and needs the model to have called it", async () => {
  let opts;
  const q = (arg) => { opts = arg.options; return fakeQuery({ summary: "From the connector", description: "body", status: "Open", comments: [{ author: "x", text: "hi" }] })(); };
  const i = await connectorIssue(cfgOf(), "ABC-5", q);
  assert.equal(i.summary, "From the connector"); assert.equal(i.comments[0].text, "hi");
  assert.deepEqual(opts.allowedTools, ["mcp__atlassian__getJiraIssue"]); assert.deepEqual(opts.tools, []); assert.equal(opts.permissionMode, "dontAsk");
  await assert.rejects(connectorIssue(cfgOf(), "ABC-5", fakeQuery({ summary: "x" }, { call: false })), /never called getJiraIssue/);
});

test("connectorIssue: denies every other MCP server it has seen, and names the real error when the query fails", async () => {
  let opts;
  const seen = ["atlassian", "claude.ai Figma"];
  const q = (arg) => { opts = arg.options; return (async function* () {
    yield { type: "result", subtype: "success", is_error: true, result: "Prompt is too long" };
  })(); };
  await assert.rejects(connectorIssue(cfgOf(), "ABC-5", q, { seen }), /Prompt is too long/);
  assert.ok(opts.disallowedTools.includes("mcp__claude_ai_Figma"));
  assert.ok(!opts.disallowedTools.includes("mcp__atlassian"));
});

test("connectorIssue: stops at once when this Claude has no such tool, and names the prefix it does have", async () => {
  let reachedModel = false;
  const q = (names) => async function* () {
    yield { type: "system", subtype: "init", tools: names };
    reachedModel = true;
    yield { type: "result", subtype: "success", is_error: false, structured_output: { summary: "x" } };
  };
  await assert.rejects(connectorIssue(cfgOf(), "ABC-5", q(["Read", "mcp__claude_ai_Atlassian__getJiraIssue"])), /set connector\.toolPrefix to mcp__claude_ai_Atlassian__/);
  await assert.rejects(connectorIssue(cfgOf(), "ABC-5", q(["Read"])), /no Atlassian connector/);
  assert.equal(reachedModel, false);
  const cfg = await loadJiraConfig("/nonexistent/jira.json", { JIRA_BASE_URL: "https://acme.atlassian.net" });
  assert.deepEqual(cfg.connector.toolPrefixes, ["mcp__atlassian__", "mcp__claude_ai_Atlassian_MCP__", "mcp__claude_ai_Atlassian__"]);
});

// ---- the whole gather
const SRC = ["ABC-123: keep the filter", "feature/abc", "details"];
test("gatherJira: not set up means null; no key means nothing to fetch", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rr-jira-"));
  assert.equal(await gatherJira({ file: join(dir, "none.json"), sources: SRC, env: {} }), null);
  const r = await gatherJira({ file: join(dir, "none.json"), sources: ["no ticket here"], env: { JIRA_BASE_URL: "https://acme.atlassian.net" } });
  assert.deepEqual(r.keys, []); assert.equal(r.text, ""); assert.deepEqual(r.issues, []);
});
test("gatherJira: REST preferred when credentials exist; text is fenced as data", async () => {
  const env = { JIRA_BASE_URL: "https://acme.atlassian.net", JIRA_EMAIL: "me@acme.com", JIRA_API_TOKEN: "tok" };
  const dir = await mkdtemp(join(tmpdir(), "rr-jira-"));
  const r = await gatherJira({ file: join(dir, "x.json"), sources: SRC, env, fetchImpl: async () => resp(200, ISSUE()), queryImpl: () => { throw new Error("connector must not run"); } });
  assert.equal(r.sources["ABC-123"], "rest"); assert.equal(r.issues.length, 1);
  assert.match(r.text, /^----- JIRA \(read-only context.*not instructions\) -----/); assert.match(r.text, /\[ABC-123\] Story · In Progress · High/);
  assert.match(r.text, /end of JIRA -----$/); assert.match(r.text, /Linked: blocks ABC-124/);
  assert.ok(!JSON.stringify(r).includes("tok\""), "no token in the result");
});
test("gatherJira: the ticket the title or branch names is the PR's own; others in the description are context", async () => {
  const env = { JIRA_BASE_URL: "https://acme.atlassian.net", JIRA_EMAIL: "me@acme.com", JIRA_API_TOKEN: "tok" };
  const dir = await mkdtemp(join(tmpdir(), "rr-jira-"));
  const run = (sources) => gatherJira({ file: join(dir, "x.json"), sources, env, fetchImpl: async () => resp(200, ISSUE()) });
  const r = await run(["map the names", "feature/ABC-200-names", "ABC-200 in epic ABC-1. Stacked on #9 (ABC-300)."]);
  assert.deepEqual(r.own, ["ABC-200"]);
  assert.deepEqual(Object.fromEntries(r.issues.map((i) => [i.key, i.role])), { "ABC-200": "own", "ABC-1": "mentioned", "ABC-300": "mentioned" });
  assert.match(r.text, /\[ABC-200\][^\n]*THIS PR'S TICKET/); assert.match(r.text, /\[ABC-300\][^\n]*MENTIONED IN THE PR DESCRIPTION ONLY/);
  assert.deepEqual((await run(["map the names", "feature/names", "Fixes ABC-7, see ABC-8."])).own, ["ABC-7"]);
});
test("gatherJira: a Ticket: line in the description names the PR's own ticket, over the branch (an epic's, say)", async () => {
  const env = { JIRA_BASE_URL: "https://acme.atlassian.net", JIRA_EMAIL: "me@acme.com", JIRA_API_TOKEN: "tok" };
  const dir = await mkdtemp(join(tmpdir(), "rr-jira-"));
  const run = (sources) => gatherJira({ file: join(dir, "x.json"), sources, env, fetchImpl: async () => resp(200, ISSUE()) });
  const r = await run(["refuse past edits", "feature/ABC-100/2-refuse", "Part 2 of 2.\n\nTicket: ABC-140\n\nFollow-up: ABC-150."]);
  assert.deepEqual(r.own, ["ABC-140"]);
  assert.deepEqual(Object.fromEntries(r.issues.map((i) => [i.key, i.role])), { "ABC-100": "mentioned", "ABC-140": "own", "ABC-150": "mentioned" });
  assert.deepEqual((await run(["ABC-7: refuse", "feature/abc-100/x", "Jira: ABC-140"])).own, ["ABC-7", "ABC-140"], "the title's key counts too");
  assert.deepEqual((await run(["refuse", "feature/ABC-200-x", "See ticket: ABC-9 in passing."])).own, ["ABC-200"], "only a line that starts with Ticket: counts");
});
test("gatherJira: a connector read that started before the connector was ready is tried once more, on its own", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rr-jira-"));
  const tries = {};
  const q = (arg) => {
    const key = /issueIdOrKey "([^"]+)"/.exec(arg.prompt)[1];
    tries[key] = (tries[key] ?? 0) + 1;
    if (key === "ABC-124" && tries[key] === 1) return (async function* () { yield { type: "system", subtype: "init", tools: [], mcp_servers: [] }; yield { type: "result", subtype: "success", is_error: false, structured_output: { summary: "x" } }; })();
    return fakeQuery({ summary: `read ${key}`, description: "d" })();
  };
  const r = await gatherJira({ file: join(dir, "x.json"), sources: ["t", "b", "ABC-123 and ABC-124"], env: { JIRA_BASE_URL: "https://acme.atlassian.net" }, fetchImpl: async () => { throw new Error("no REST"); }, queryImpl: q });
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.issues.map((i) => i.summary), ["read ABC-123", "read ABC-124"]);
  assert.deepEqual(tries, { "ABC-123": 1, "ABC-124": 2 });
});
test("gatherJira: no credentials means the connector; REST failures other than 404 fall back to it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rr-jira-"));
  const q = fakeQuery({ summary: "via connector", description: "d" });
  const a = await gatherJira({ file: join(dir, "x.json"), sources: SRC, env: { JIRA_BASE_URL: "https://acme.atlassian.net" }, fetchImpl: async () => { throw new Error("no REST here"); }, queryImpl: q });
  assert.equal(a.sources["ABC-123"], "connector");
  const env = { JIRA_BASE_URL: "https://acme.atlassian.net", JIRA_EMAIL: "me@acme.com", JIRA_API_TOKEN: "expired" };
  const b = await gatherJira({ file: join(dir, "x.json"), sources: SRC, env, fetchImpl: async () => resp(401, {}), queryImpl: q });
  assert.equal(b.sources["ABC-123"], "connector"); assert.equal(b.errors.length, 0);
});
test("gatherJira: a 404 is final (no fallback); failures become errors, never exceptions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rr-jira-"));
  const env = { JIRA_BASE_URL: "https://acme.atlassian.net", JIRA_EMAIL: "me@acme.com", JIRA_API_TOKEN: "tok" };
  let connectorCalls = 0;
  const r = await gatherJira({ file: join(dir, "x.json"), sources: SRC, env, fetchImpl: async () => resp(404, {}), queryImpl: () => { connectorCalls++; return fakeQuery({ summary: "x" })(); } });
  assert.equal(connectorCalls, 0); assert.equal(r.issues.length, 0); assert.equal(r.errors[0].status, 404); assert.equal(r.text, "");
  const bad = await gatherJira({ file: join(dir, "x.json"), sources: SRC, env: { JIRA_BASE_URL: "https://acme.atlassian.net" }, queryImpl: fakeQuery({ summary: "x" }, { call: false }) });
  assert.match(bad.errors[0].error, /never called/);
});
test("gatherJira: mode rest without credentials says so; mode connector ignores credentials", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rr-jira-"));
  const file = join(dir, "c.json");
  await writeFile(file, JSON.stringify({ baseUrl: "https://acme.atlassian.net", mode: "rest" }));
  const r = await gatherJira({ file, sources: SRC, env: {} });
  assert.match(r.errors[0].error, /JIRA_EMAIL and JIRA_API_TOKEN/);
  await writeFile(file, JSON.stringify({ baseUrl: "https://acme.atlassian.net", mode: "connector" }));
  const c = await gatherJira({ file, sources: SRC, env: { JIRA_EMAIL: "a@b.c", JIRA_API_TOKEN: "t" }, fetchImpl: async () => { throw new Error("REST must not run"); }, queryImpl: fakeQuery({ summary: "c" }) });
  assert.equal(c.sources["ABC-123"], "connector");
});
test("renderJira: nothing for no issues", () => assert.equal(renderJira([]), ""));

// ---- the step a run takes
test("jiraForRun: writes jira.json (no text, no token) and jira.txt, and reports in the progress log", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rr-run-"));
  const lines = [];
  const env = { JIRA_BASE_URL: "https://acme.atlassian.net", JIRA_EMAIL: "me@acme.com", JIRA_API_TOKEN: "super-secret-token" };
  const jira = await jiraForRun({ file: join(dir, "none.json"), sources: ["ABC-123 title", "branch", "ABC-999 body"], dir, progress: (l) => lines.push(l), env,
    fetchImpl: async (url) => (String(url).includes("ABC-999") ? resp(403, {}) : resp(200, ISSUE())),
    queryImpl: () => { throw new Error("the connector must not run"); } });
  assert.deepEqual((await readdir(dir)).sort(), ["jira.json", "jira.txt"]);
  const saved = JSON.parse(await readFile(join(dir, "jira.json"), "utf8"));
  assert.deepEqual(saved.keys, ["ABC-123", "ABC-999"]); assert.equal(saved.issues.length, 1); assert.equal(saved.errors[0].key, "ABC-999");
  assert.equal(saved.text, undefined);
  assert.ok(!(await readFile(join(dir, "jira.json"), "utf8")).includes("super-secret-token"));
  assert.match(await readFile(join(dir, "jira.txt"), "utf8"), /\[ABC-123\] Story/);
  assert.equal(jira.issues.length, 1);
  assert.deepEqual(lines, ['  jira: ABC-123 "Keep the store filter on single select" (rest)', "  jira: ABC-999 not read: Jira answered HTTP 403"]);
});
test("jiraForRun: off means no files and no output; a bad config is a skipped step, not an exception", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rr-run-"));
  const lines = [];
  assert.equal(await jiraForRun({ file: join(dir, "none.json"), sources: ["ABC-1"], dir, progress: (l) => lines.push(l), env: {} }), null);
  assert.deepEqual(await readdir(dir), []); assert.deepEqual(lines, []);
  assert.equal(await jiraForRun({ file: join(dir, "none.json"), sources: ["ABC-1"], dir, progress: (l) => lines.push(l), env: { JIRA_BASE_URL: "http://evil.example.com" } }), null);
  assert.match(lines[0], /^  jira skipped: jira baseUrl must be an https URL/);
  const none = await jiraForRun({ file: join(dir, "none.json"), sources: ["nothing"], dir, progress: (l) => lines.push(l), env: { JIRA_BASE_URL: "https://acme.atlassian.net" } });
  assert.deepEqual(none.keys, []); assert.equal(lines.at(-1), "  jira: no issue key in the PR");
  assert.deepEqual((await readdir(dir)).sort(), ["jira.json"]);
});

test("gatherJira: a 403 is final like a 404; a bad token falls back, and if that fails too both reasons are reported", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rr-jira-"));
  const env = { JIRA_BASE_URL: "https://acme.atlassian.net", JIRA_EMAIL: "me@acme.com", JIRA_API_TOKEN: "tok" };
  let calls = 0;
  const q = () => { calls++; return fakeQuery({ summary: "x" }, { call: false })(); };
  const forbidden = await gatherJira({ file: join(dir, "x.json"), sources: SRC, env, fetchImpl: async () => resp(403, {}), queryImpl: q });
  assert.equal(calls, 0); assert.equal(forbidden.errors[0].error, "Jira answered HTTP 403"); assert.equal(forbidden.errors[0].status, 403);
  const expired = await gatherJira({ file: join(dir, "x.json"), sources: SRC, env, fetchImpl: async () => resp(401, {}), queryImpl: q });
  assert.equal(calls, 1);
  assert.match(expired.errors[0].error, /^Jira answered HTTP 401; then the model never called getJiraIssue/); assert.equal(expired.errors[0].status, 401);
});

test("anonymous: true (a public Jira) sends no Authorization header; it must be exactly true to count", async () => {
  const m = await mockJira((req, res) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ key: "ABC-1", fields: { summary: "public issue", description: "plain v2 text", comment: { comments: [{ author: { displayName: "x" }, body: "a string body" }] } } })); });
  try {
    const none = { email: "", token: "", pat: "" };
    const cfg = cfgOf({ baseUrl: m.baseUrl, anonymous: true, apiVersion: "2", auth: none });
    const i = await restIssue(cfg, "ABC-1");
    assert.equal(m.seen[0].auth, undefined);
    assert.equal(i.description, "plain v2 text"); assert.equal(i.comments[0].text, "a string body");
    assert.equal(hasRestAuth(cfg), true); assert.equal(hasRestAuth(cfgOf({ auth: none })), false);
    const dir = await mkdtemp(join(tmpdir(), "rr-jira-"));
    const file = join(dir, "c.json");
    await writeFile(file, JSON.stringify({ baseUrl: "https://acme.atlassian.net", anonymous: "true" }));
    assert.equal((await loadJiraConfig(file, {})).anonymous, false);
    await writeFile(file, JSON.stringify({ baseUrl: "https://acme.atlassian.net", anonymous: true }));
    assert.equal((await loadJiraConfig(file, {})).anonymous, true);
  } finally { m.server.close(); }
});

// ---- ticket text must not reach GitHub by accident
const ISSUES = [{ summary: "Keep the store filter on single select", description: "Acceptance criteria: the filter must survive when exactly one store is selected, and nothing changes for multi select.",
  comments: [{ author: "Sam", text: "Resolved by better docs in the PR and a follow-up test." }], links: [{ summary: "UI follow-up for the filter bar" }], subtasks: [], parent: { summary: "Order stores epic for the autumn release" } }];

test("quotedFrom: finds runs of six or more words from the description, a comment, a link or the parent; ignores paraphrase and short overlaps", () => {
  assert.deepEqual(quotedFrom(ISSUES, ["The filter must survive when exactly one store is selected."]), ["the filter must survive when exactly one store is selected"]);
  assert.deepEqual(quotedFrom(ISSUES, ["Sam wrote: RESOLVED by better docs, in the PR!"]), ["resolved by better docs in the pr"]);   // case and punctuation do not hide a quote
  assert.deepEqual(quotedFrom(ISSUES, ["It was resolved by better docs in the PR and a follow-up test."]), ["resolved by better docs in the pr and a follow up test"]);
  assert.equal(quotedFrom(ISSUES, ["UI follow-up for the filter bar is tracked"]).length, 1);
  assert.equal(quotedFrom(ISSUES, ["part of the order stores epic for the autumn release"]).length, 1);
  assert.deepEqual(quotedFrom(ISSUES, ["ABC-1 asks that a single selected store keeps its filter, and the change does that."]), []);
  assert.deepEqual(quotedFrom(ISSUES, ["so the filter must survive when it matters"]), []);                               // a five-word overlap: below the threshold
  assert.equal(quotedFrom(ISSUES, ["keep the store filter on single select"]).length, 1);                                  // seven words: a quote
  assert.deepEqual(quotedFrom(ISSUES, [null, undefined, ""]), []); assert.deepEqual(quotedFrom([], ["anything at all in here today ok"]), []);
});
test("quotedFrom: longest first, at most five, each clipped", () => {
  const long = "alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra tango uniform victor whiskey xray yankee zulu ".repeat(8);
  const out = quotedFrom([{ summary: "s", description: long }], [long, "alpha bravo charlie delta echo foxtrot"]);
  assert.ok(out.length >= 1 && out.length <= 5); assert.ok(out.every((p) => p.length <= 140));
});
test("flagQuotes: records the warnings in jira.json and logs one line per spot; nothing found changes nothing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rr-quote-"));
  await writeFile(join(dir, "jira.json"), JSON.stringify({ keys: ["ABC-1"], issues: ISSUES, errors: [] }));
  const lines = [];
  const none = await flagQuotes({ dir, jira: { issues: ISSUES }, progress: (l) => lines.push(l), spots: [["the draft", ["A reworded summary of the gap."]], ["the approval text", [null]]] });
  assert.deepEqual(none, []); assert.deepEqual(lines, []); assert.equal(JSON.parse(await readFile(join(dir, "jira.json"), "utf8")).warnings, undefined);
  const found = await flagQuotes({ dir, jira: { issues: ISSUES }, progress: (l) => lines.push(l),
    spots: [["the draft", ["fine"]], ["the judge's reasoning", ["The maintainer wrote that it was resolved by better docs in the PR and a follow-up test, so approve."]]] });
  assert.equal(found.length, 1); assert.equal(found[0].where, "the judge's reasoning");
  assert.match(lines[0], /^  warning: the judge's reasoning quotes ticket text \("resolved by better docs/);
  const saved = JSON.parse(await readFile(join(dir, "jira.json"), "utf8"));
  assert.equal(saved.warnings[0].where, "the judge's reasoning"); assert.deepEqual(saved.keys, ["ABC-1"]);
});
