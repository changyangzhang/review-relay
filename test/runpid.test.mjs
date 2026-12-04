// Tests for the shared live-process check on a run's pid file. Run with: npm test
import test from "node:test";
import assert from "node:assert/strict";
test("livePidSync: another live process is live, this process and a missing or dead pid are not", async () => {
  const { livePidSync } = await import("../src/runpid.mjs");
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const d = mkdtempSync(join(tmpdir(), "pid-"));
  assert.equal(livePidSync(join(d, "none.pid")), null);
  writeFileSync(join(d, "self.pid"), String(process.pid));
  assert.equal(livePidSync(join(d, "self.pid")), null);
  writeFileSync(join(d, "parent.pid"), String(process.ppid));
  assert.equal(livePidSync(join(d, "parent.pid")), process.ppid);
  writeFileSync(join(d, "dead.pid"), "999999");
  assert.equal(livePidSync(join(d, "dead.pid")), null);
});
