// The Agent SDK options every stage runs with, and every eval replay too, so a replay differs from the
// run only in what it is asked to change (the model, the effort).
import { sessionSettings } from "./session-settings.mjs";

// gh commands that write. Blocked at the tool layer so a stage cannot post even if a prompt
// is misread — the prompts say so too, but a rule that can fail is worth more than a rule.
export const MUTATING = [
  "Bash(gh pr review:*)", "Bash(gh pr comment:*)", "Bash(gh pr merge:*)",
  "Bash(gh pr close:*)", "Bash(gh pr edit:*)", "Bash(gh api:*--method POST*)",
  "Bash(gh api:*-X POST*)", "Bash(gh api:*--method PATCH*)", "Bash(gh api:*--method PUT*)",
  // Stages can see the user's skills, including the one that launches this pipeline.
  "Skill(review-relay)",
];

export const stageOptions = ({ cwd, model, effort, maxTurns, ...rest }) => ({
  cwd, model, effort, maxTurns,
  permissionMode: "bypassPermissions",
  // Stage sessions are machine-made; keeping them would bury your own chats in `claude --resume`.
  persistSession: false,
  disallowedTools: MUTATING,
  // No MCP servers at all. Stages run with bypassPermissions, and an MCP server's write
  // tools (feature-flag updates, ticket edits, chat messages) are outside MUTATING —
  // a stage could otherwise change things nowhere near GitHub. Git and gh cover reading.
  mcpServers: {},
  strictMcpConfig: true,
  // Load the user's skills (/code-review, /pr-learn) and the repo's CLAUDE.md rules.
  settingSources: ["user", "project", "local"],
  // Keep memory plugins from logging every stage call as a session of their own.
  settings: sessionSettings(),
  ...rest,
});
