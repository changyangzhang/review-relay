// Which model each stage runs on. A run has one main model (--model, or the viewer's dropdown); a stage
// that needs less judgement can run on a cheaper one. Built-in defaults below, overridden per stage by
// model-config.json in $REVIEW_RELAY_HOME (or REVIEW_RELAY_MODEL_CONFIG).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { HOME_DIR } from "./config.mjs";

export const DEFAULT_MODEL = "claude-opus-5-5";

// What the viewer offers, default first. model-config.json "choices" adds to it.
export const MODELS = [
  { id: "claude-opus-5-5", label: "Opus 5.5 (default)" },
  { id: "claude-sonnet-5-5", label: "Sonnet 5.5" },
  { id: "claude-haiku-5-5", label: "Haiku 5.5" },
  { id: "claude-fable-5-1", label: "Fable 5.1" },
];

// The approval stage only rewrites the judge's reasoning, with everything in its prompt and no tools.
export const STAGE_MODELS = { approval: "claude-haiku-5-5" };

const ID = /^[a-z0-9][\w.-]{0,63}$/;
const STAGE = /^[a-z][a-z0-9-]{0,31}$/;

export const modelConfigFile = () => process.env.REVIEW_RELAY_MODEL_CONFIG ?? join(HOME_DIR, "model-config.json");

// { stages: {kind: model}, choices: [model], warning }. Never throws: a bad file only warns.
export function loadModelConfig(file = modelConfigFile()) {
  const empty = { stages: {}, choices: [], warning: null };
  if (!existsSync(file)) return empty;
  let raw;
  try { raw = JSON.parse(readFileSync(file, "utf8")); } catch (e) { return { ...empty, warning: `cannot read ${file}: ${e.message}` }; }
  const stages = {}, choices = [], bad = [];
  for (const [k, v] of Object.entries(raw?.stages ?? {})) {
    if (STAGE.test(k) && typeof v === "string" && ID.test(v)) stages[k] = v; else bad.push(k);
  }
  for (const v of Array.isArray(raw?.choices) ? raw.choices : []) {
    if (typeof v === "string" && ID.test(v)) choices.push(v); else bad.push(String(v));
  }
  return { stages, choices, warning: bad.length ? `${file}: ignored ${bad.join(", ")}` : null };
}

// "verify 3/7 a.go" is the verify stage.
export const modelFor = (stageName, main, config = { stages: {} }) => {
  const kind = stageName.split(" ")[0];
  return config.stages?.[kind] ?? STAGE_MODELS[kind] ?? main;
};

export const modelChoices = (config = { choices: [] }) => [
  ...MODELS,
  ...[...new Set(config.choices ?? [])].filter((id) => !MODELS.some((m) => m.id === id)).map((id) => ({ id, label: id })),
];

// The model the viewer may start a run with: a listed id, or the default for an empty value; null otherwise.
export function allowedModel(value, config) {
  const v = String(value ?? "").trim();
  if (!v) return DEFAULT_MODEL;
  return modelChoices(config).some((m) => m.id === v) ? v : null;
}
