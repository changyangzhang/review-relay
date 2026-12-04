// Tests for the per-stage model choice: the built-in defaults, model-config.json, and the list the viewer offers.
// Run with: npm test
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_MODEL, MODELS, STAGE_MODELS, loadModelConfig, modelFor, modelChoices, allowedModel } from "../src/models.mjs";

const file = (content) => {
  const p = join(mkdtempSync(join(tmpdir(), "rr-models-")), "model-config.json");
  writeFileSync(p, typeof content === "string" ? content : JSON.stringify(content));
  return p;
};

test("modelFor: a configured stage wins, then the built-in default, then the run's main model", () => {
  const cfg = { stages: { judge: "claude-sonnet-5-5" }, choices: [] };
  assert.equal(modelFor("judge", "claude-opus-5-5", cfg), "claude-sonnet-5-5");
  assert.equal(modelFor("approval", "claude-opus-5-5", cfg), STAGE_MODELS.approval);
  assert.equal(modelFor("draft", "claude-fable-5-1", cfg), "claude-fable-5-1");
  assert.equal(modelFor("approval", "claude-opus-5-5", { stages: { approval: "claude-opus-5-5" } }), "claude-opus-5-5");
});
test("modelFor: a verifier's name maps to the verify entry; an unknown stage and no config use the main model", () => {
  const cfg = { stages: { verify: "claude-sonnet-5-5" } };
  assert.equal(modelFor("verify 2/5 src/a.go", "claude-opus-5-5", cfg), "claude-sonnet-5-5");
  assert.equal(modelFor("triage", "claude-opus-5-5", cfg), "claude-opus-5-5");
  assert.equal(modelFor("review", "claude-opus-5-5"), "claude-opus-5-5");
});
test("the built-in defaults move only the approval text to a small model", () => {
  assert.deepEqual(STAGE_MODELS, { approval: "claude-haiku-5-5" });
  assert.equal(DEFAULT_MODEL, "claude-opus-5-5");
});
test("loadModelConfig: a missing file is empty; a bad file or bad entries warn and are ignored", () => {
  assert.deepEqual(loadModelConfig(join(tmpdir(), "rr-no-such", "model-config.json")), { stages: {}, choices: [], warning: null });
  const bad = loadModelConfig(file("{not json"));
  assert.deepEqual(bad.stages, {}); assert.match(bad.warning, /cannot read/);
  const mixed = loadModelConfig(file({ stages: { lesson: "claude-sonnet-5-5", verify: "rm -rf /", "Bad Key": "claude-opus-5-5" }, choices: ["claude-opus-4-8", "no spaces allowed"] }));
  assert.deepEqual(mixed.stages, { lesson: "claude-sonnet-5-5" });
  assert.deepEqual(mixed.choices, ["claude-opus-4-8"]);
  assert.match(mixed.warning, /ignored/);
});
test("modelChoices: the built-in list first, default marked, then the config's extra ids without duplicates", () => {
  const list = modelChoices({ stages: {}, choices: ["claude-opus-4-8", "claude-sonnet-5-5"] });
  assert.deepEqual(list.slice(0, MODELS.length).map((m) => m.id), MODELS.map((m) => m.id));
  assert.equal(list[0].id, DEFAULT_MODEL);
  assert.deepEqual(list.map((m) => m.id).filter((id) => id === "claude-sonnet-5-5"), ["claude-sonnet-5-5"]);
  assert.equal(list.at(-1).id, "claude-opus-4-8");
});
test("allowedModel: only a listed id; empty means the default", () => {
  const cfg = { stages: {}, choices: ["claude-opus-4-8"] };
  assert.equal(allowedModel("", cfg), DEFAULT_MODEL);
  assert.equal(allowedModel("claude-haiku-5-5", cfg), "claude-haiku-5-5");
  assert.equal(allowedModel("claude-opus-4-8", cfg), "claude-opus-4-8");
  assert.equal(allowedModel("gpt-5", cfg), null);
});
test("the viewer's fallback list, used before /api/models answers, matches MODELS", async () => {
  const { readFileSync } = await import("node:fs");
  const html = readFileSync(new URL("../src/trace-ui.html", import.meta.url), "utf8");
  const line = html.split("\n").find((l) => l.includes("var M = state.models ||"));
  assert.deepEqual([...line.matchAll(/\{id:'([^']+)'/g)].map((m) => m[1]), MODELS.map((m) => m.id));
});
