// Tests for what the viewer's re-run dialog preselects: the options the last run was started with.
// Run with: npm test
import test from "node:test";
import assert from "node:assert/strict";
import { parseProgress } from "../src/trace-ui.mjs";

test("parseProgress: an auto-effort run is re-run on auto, not on the level auto picked", () => {
  const auto = parseProgress("#7 t\n  ann · abcdef1234 · effort high · claude-opus-5-5\n  effort auto -> high (12 files)\n");
  assert.equal(auto.meta.effort, "high"); assert.equal(auto.meta.asked, "auto");
  const fixed = parseProgress("#7 t\n  ann · abcdef1234 · effort triage · claude-opus-5-5\n  process triage: x (effort high)\n");
  assert.equal(fixed.meta.asked, "triage");
});
