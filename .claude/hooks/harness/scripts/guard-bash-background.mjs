#!/usr/bin/env node
// PreToolUse guard: mechanically deny a SUBAGENT's background `Bash` command.
// A subagent's background Bash stalls the unit forever — the completion
// notification routes only to the top-level conversation, never back to the
// subagent that started the command (measured 2026-08-24: two builders stalled
// the same day waiting on one), and a prose-only rule cannot prevent that
// stalled state. The main session's background Bash (the PR watch)
// passes untouched — that channel is the one place the notification DOES land.
//
// Third guard, not a widened matcher on `guard-agent-background.mjs`, because
// the tools' DEFAULTS point opposite ways and so do the deny conditions:
// `Agent`'s omitted `run_in_background` means background, so omission DENIES
// there; `Bash`'s omitted `run_in_background` means foreground, so omission
// PASSES here — only an explicit `true` is a background request. Folding the
// two into one script would make both the condition and the corrective reason
// a branch on the tool name.
//
// Depth signal, the same measured pair as the sister guards: hook input for
// tool calls made inside a subagent carries `agent_id` + `agent_type`;
// main-session calls carry neither.
//
// Contract, same as `guard-agent-background.mjs` and
// `guard-subagent-sendmessage.mjs`: always exit 0 (never exit 2 — that path
// would turn a guard bug into a hard block); fail OPEN on malformed input (a
// broken guard must never brick a subagent's shell); deny via the PreToolUse
// decision JSON on stdout, whose reason IS the corrective instruction the
// model retries with.
import { readFileSync } from "node:fs";

const DENY_REASON =
  "This Bash call did not start. The completion notice for background work goes " +
  "only to the top-level conversation, never back to the subagent.\n" +
  "Rerun the identical Bash command in the FOREGROUND. Omit `run_in_background` " +
  "or set it to `false`. This keeps the turn alive.\n" +
  "For `pnpm check`, follow `unit` step 7. Run it as one command. If an earlier " +
  "check is still running after a disconnect, read its log for `EXIT=` instead " +
  "of starting it again. For other long commands, split the work if needed " +
  "and run each part in the foreground.\n" +
  "The one exception is a server that never ends, which `verify` step 1 starts " +
  "detached. A check, a test or a build is never detached.";

function isNonEmptyString(value) {
  return typeof value === "string" && value.length > 0;
}

try {
  const input = JSON.parse(readFileSync(0, "utf8"));
  if (typeof input !== "object" || input === null) process.exit(0);

  // Defense in depth beyond the settings matcher: this guard covers ONE tool name.
  if (input.tool_name !== "Bash") process.exit(0);

  // Depth signal: absent in the main session, whose background Bash is the
  // orchestrator's legitimate pattern (the notification DOES route there).
  const inSubagent = isNonEmptyString(input.agent_id) || isNonEmptyString(input.agent_type);
  if (!inSubagent) process.exit(0);

  const toolInput =
    typeof input.tool_input === "object" && input.tool_input !== null ? input.tool_input : {};

  // Strictly `=== true`: the parameter is boolean by schema, and an over-deny
  // here blocks a child's EVERY shell command — so like the sendmessage
  // guard's generous ALLOW side, anything that is not literally `true` (a
  // string "true" included, none observed) passes as the declared residue.
  if (toolInput.run_in_background !== true) process.exit(0);

  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: DENY_REASON,
      },
    }),
  );
  process.exit(0);
} catch {
  // Fail open: unreadable/non-JSON stdin (or any unexpected throw) must never
  // block a shell, and nothing may reach stderr to surface as a hook error.
  process.exit(0);
}
