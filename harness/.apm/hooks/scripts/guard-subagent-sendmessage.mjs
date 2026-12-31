#!/usr/bin/env node
// PreToolUse guard: mechanically deny a SUBAGENT's `SendMessage` to any address
// but `main`. A child's send to a peer or to its own child lands in a turn that
// has already ended — nothing wakes the sender, and nothing wakes the addressee
// either — so the send reads as progress while the unit is stopped. `main` is
// the one address that resolves from a nested child and arrives verbatim, which
// is why it is the only one left open.
//
// Depth signal, MEASURED rather than assumed (2026-08-17, nested `claude -p`
// carrying a `SendMessage` matcher): a child's hook input for this tool carries
// `agent_id` + `agent_type`; the identical send from the main session carries
// NEITHER, and those two keys are the whole difference between the two key
// sets. So the orchestrator's own resume path — messaging a builder it cut off
// — passes this guard untouched.
//
// Contract, same as `guard-agent-background.mjs`: always exit 0 (never exit 2 —
// that path would turn a guard bug into a hard block); fail OPEN on malformed
// input; deny via the PreToolUse decision JSON on stdout, whose reason IS the
// corrective instruction the model retries with.
import { readFileSync } from "node:fs";

// Both remedies name operations that EXIST. `run_in_background` is named for
// `Agent` alone: named for the send, it would set a model looking for a knob
// that the send does not have.
const DENY_REASON =
  "This message did not go through. As a subagent, you can message only " +
  "the main conversation. SendMessage has no synchronous mode and no parameter " +
  "of it selects one. See `agent-runtime` under In Claude Code.\n" +
  'For help, send the issue, stage and what you need with `to: "main"`. ' +
  "The result is `queued`, so fire it and keep working in this turn.\n" +
  "For another permitted round of work, make a NEW `Agent` call. Include " +
  "the context in the prompt. Set `run_in_background: false` where supported " +
  "and omit the parameter in a foreground-only runtime. Wait for the result.";

// Every field the hook input has been MEASURED to carry a destination in. The
// tool's PUBLIC schema declares `to` alone (with `additionalProperties: false`,
// so a model cannot pass the others), but the guard does not read the schema —
// it reads what the harness hands the hook, and that input carries `recipient`
// beside `to`, both populated with the same value on both sides of the depth
// split. Reading `to` alone would leave the guard one harness rename away from
// passing everything, so the check below is a fold over this list rather than a
// single property read; a new spelling is one entry here.
const DESTINATION_FIELDS = ["to", "recipient"];

const ALLOWED_TARGET = "main";

function isNonEmptyString(value) {
  return typeof value === "string" && value.length > 0;
}

function isNonBlankString(value) {
  return typeof value === "string" && value.trim() !== "";
}

try {
  const input = JSON.parse(readFileSync(0, "utf8"));
  if (typeof input !== "object" || input === null) process.exit(0);

  // Defense in depth beyond the settings matcher: this guard covers ONE tool name.
  if (input.tool_name !== "SendMessage") process.exit(0);

  // Depth signal: absent in the main session, where addressing a child by name
  // is the orchestrator's legitimate resume path.
  const inSubagent = isNonEmptyString(input.agent_id) || isNonEmptyString(input.agent_type);
  if (!inSubagent) process.exit(0);

  const toolInput =
    typeof input.tool_input === "object" && input.tool_input !== null ? input.tool_input : {};

  // Normalization is deliberately generous on the ALLOW side: `to` is a value
  // the caller spells, and blocking a flare over `"Main"` or `" main "` would
  // close the one self-rescue route that exists. Over-allowing costs a stall
  // this guard failed to catch; over-denying CAUSES one.
  //
  // Only non-blank STRINGS are read, for the same reason: a blank or non-string
  // field states no destination, and `to: "main"` beside an empty `recipient`
  // is a flare that must not be denied over the empty half. The residue is
  // declared rather than closed — a destination arriving as a number or a
  // nested object would be skipped, and no such shape has been observed.
  const offTarget = DESTINATION_FIELDS.map((field) => toolInput[field])
    .filter((value) => isNonBlankString(value))
    .some((value) => value.trim().toLowerCase() !== ALLOWED_TARGET);
  if (!offTarget) process.exit(0);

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
  // block a send, and nothing may reach stderr to surface as a hook error.
  process.exit(0);
}
