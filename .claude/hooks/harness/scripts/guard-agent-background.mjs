#!/usr/bin/env node
// PreToolUse guard:
// mechanically deny background `Agent`/`Task` child launches made INSIDE a
// subagent. A subagent's background child stalls the unit forever — completion
// notifications route to the main conversation, never back to the spawning
// subagent, and a prose-only rule cannot prevent that stalled state.
//
// Depth signal: hook input for tool calls made inside a subagent carries `agent_id` +
// `agent_type`; main-session calls carry neither.
//
// Runtime signal: what an OMITTED `run_in_background` means depends on the
// runtime, and the hook input carries no runtime field, so the guard reads the
// harness-set enumeration `CLAUDE_CODE_ENTRYPOINT` from its own environment
// (the hook is spawned by the same `claude` process that holds it).
//   - Claude Code CLI (value presumed `cli`, unmeasured): the child's Agent
//     schema has `run_in_background` and omission means background, so only
//     an explicit `false` passes.
//   - Claude desktop app (`claude-desktop`): the child's Agent schema has NO
//     `run_in_background`, so a child can only launch foreground children and
//     omission is the only thing it can send; omission passes, explicit `true`
//     denies. Listed in FOREGROUND_ONLY_ENTRYPOINTS below.
//   - Any other or unset value: unmeasured, kept fail-closed (the CLI rule),
//     with an exit sentence in the deny so a schema-less child stops retrying.
//
// Contract: always exit 0 (never exit 2 — that path would turn a guard bug
// into a hard block); fail OPEN on malformed input (a broken guard must never
// brick subagent spawning — the failure it prevents is a stall, not a data
// hazard); deny via the PreToolUse decision JSON on stdout, whose reason IS
// the corrective instruction the model retries with.
import { readFileSync } from "node:fs";

// Runtimes whose CHILD Agent schema lacks `run_in_background` (omission =
// foreground, the only option). Enumerated on the foreground-only side so an
// unknown or unset runtime keeps the stall protection instead of losing it
// silently — a wrong deny shows up in one run, a stall does not.
const FOREGROUND_ONLY_ENTRYPOINTS = ["claude-desktop"];

const STALL_SENTENCE =
  "This Agent/Task call did not start. Only the main conversation receives " +
  "notice when a background child finishes. See `agent-runtime` under In Claude Code.\n";

const DENY_REASON_BACKGROUND_DEFAULT =
  STALL_SENTENCE +
  "If the schema supports `run_in_background`, retry the same call with " +
  "`run_in_background: false`. Stay in this turn until the child returns.\n" +
  "If the schema lacks that parameter, do not repeat the call. Send the issue, " +
  'stage and what you need to `to: "main"`. For a review, ask the driver to ' +
  "start the judge (`unit` step 7).";

const DENY_REASON_FOREGROUND_ONLY =
  STALL_SENTENCE +
  "This runtime runs children only in the foreground. Retry the same call " +
  "with `run_in_background` removed. Stay in this turn until the child returns.";

function isNonEmptyString(value) {
  return typeof value === "string" && value.length > 0;
}

function deny(reason) {
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: reason,
      },
    }),
  );
  process.exit(0);
}

try {
  const input = JSON.parse(readFileSync(0, "utf8"));
  if (typeof input !== "object" || input === null) process.exit(0);

  // Defense in depth beyond the settings matcher: only Agent (and its legacy
  // alias Task) launches are guarded here; a subagent's background Bash is the
  // sister guard's job (guard-bash-background.mjs, whose default runs opposite:
  // Bash omits to foreground in every runtime, so omission passes there).
  if (input.tool_name !== "Agent" && input.tool_name !== "Task") process.exit(0);

  // Depth signal: absent in the main session, where background dispatch is
  // the orchestrator's legitimate pattern (notifications DO route there).
  const inSubagent = isNonEmptyString(input.agent_id) || isNonEmptyString(input.agent_type);
  if (!inSubagent) process.exit(0);

  const toolInput =
    typeof input.tool_input === "object" && input.tool_input !== null ? input.tool_input : {};
  if (toolInput.run_in_background === false) process.exit(0);

  const foregroundOnly = FOREGROUND_ONLY_ENTRYPOINTS.includes(process.env.CLAUDE_CODE_ENTRYPOINT);
  if (foregroundOnly) {
    if (toolInput.run_in_background === undefined) process.exit(0);
    deny(DENY_REASON_FOREGROUND_ONLY);
  }

  deny(DENY_REASON_BACKGROUND_DEFAULT);
} catch {
  // Fail open: unreadable/non-JSON stdin (or any unexpected throw) must never
  // block spawning, and nothing may reach stderr to surface as a hook error.
  process.exit(0);
}
