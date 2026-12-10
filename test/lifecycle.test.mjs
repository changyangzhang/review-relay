// The lifecycle pass: plain code decides from the added lines whether a change starts long-lived work.
// Run with: npm test
import test from "node:test";
import assert from "node:assert/strict";
import { lifecycleSignals } from "../src/lifecycle.mjs";

const file = (path, ...added) => ({ path, status: "modified", patch: ["@@ -1 +1 @@", ...added.map((l) => "+" + l)].join("\n") });

test("lifecycleSignals: goroutines, tickers, subscriptions, listeners and loops in added code switch the pass on", () => {
  const r = lifecycleSignals([
    file("svc/stream.go", "go func() {", "t := time.NewTicker(25 * time.Second)"),
    file("web/src/poll.ts", "const id = setInterval(refresh, 5000)"),
    file("app/worker.py", "asyncio.create_task(consume())"),
  ]);
  assert.equal(r.run, true);
  assert.deepEqual(r.files, ["svc/stream.go", "web/src/poll.ts", "app/worker.py"]);
  assert.ok(r.signals.some((s) => /goroutine/.test(s)) && r.signals.some((s) => /ticker|timer/.test(s)));
});

test("lifecycleSignals: test files, removed lines and plain code do not", () => {
  assert.equal(lifecycleSignals([file("svc/stream_test.go", "go func() {")]).run, false);
  assert.equal(lifecycleSignals([{ path: "svc/a.go", status: "modified", patch: "@@ -1 +1 @@\n-go func() {\n+x := 1" }]).run, false);
  assert.equal(lifecycleSignals([file("svc/a.go", "return x + 1", "// a goroutine-free change")]).run, false);
  assert.equal(lifecycleSignals([]).run, false);
});

test("lifecycleSignals: a GraphQL subscription or a server-sent event stream counts", () => {
  assert.equal(lifecycleSignals([file("schema/n.graphql", "type Subscription {")]).run, true);
  assert.equal(lifecycleSignals([file("svc/h.go", 'w.Header().Set("Content-Type", "text/event-stream")')]).run, true);
});

test("the lifecycle prompt asks the five questions and keeps the general review's ground", async () => {
  const { lifecyclePrompt } = await import("../src/stages.mjs");
  const p = lifecyclePrompt("u", "h", { files: ["svc/stream.go"], signals: ["goroutine (go func)"] }, "o");
  for (const q of [/middleware, logging and metrics/i, /shutdown/i, /connection pool/i, /outage/i, /per user/i]) assert.match(p, q);
  assert.match(p, /outside the diff/);
  assert.match(p, /"category":"lifecycle"/);
});
