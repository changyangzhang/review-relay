// Every agent the pipeline runs on a model, in pipeline order. A stage that runs no prompt of ours (an external
// reviewer a branch adds, say) has nothing to replay and is not here.
import review from "./review.mjs";
import db from "./db.mjs";
import requirements from "./requirements.mjs";
import architecture from "./architecture.mjs";
import processStage from "./process.mjs";
import verify from "./verify.mjs";
import draft from "./draft.mjs";
import judge from "./judge.mjs";
import approval from "./approval.mjs";
import lesson from "./lesson.mjs";

export const AGENTS = [review, db, requirements, architecture, processStage, verify, draft, judge, approval, lesson];
export const agentNamed = (name) => AGENTS.find((a) => a.name === name) ?? null;
