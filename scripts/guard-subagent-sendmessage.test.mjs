// Acceptance tests for guard-subagent-sendmessage.mjs: a subagent's send to any
// address but `main` denies with a corrective reason naming the two operations
// that exist; `main` passes in every spelling a caller might write; main-session
// input passes regardless (the orchestrator's resume path is untouched); a
// destination hiding in `recipient` is read like one in `to`; non-SendMessage
// tools pass; malformed stdin fails OPEN (exit 0, empty stdout, empty stderr);
// and the package's hooks.json actually registers the second PreToolUse entry.
// The script is driven as a child process with fixture stdin, like the hook
// runtime does.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// The hook sources live in the apm package; this suite stays in scripts/,
// because a file under harness/ moves the package's locked content hash.
const SCRIPTS_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "harness",
  ".apm",
  "hooks",
  "scripts",
);
const SCRIPT = join(SCRIPTS_DIR, "guard-subagent-sendmessage.mjs");
// The hooks' one declaration: apm writes it into .claude/settings.json and
// .codex/hooks.json, and `pnpm agents:check` holds those equal to it.
const HOOKS_JSON = join(SCRIPTS_DIR, "..", "hooks.json");

/**
 * Shaped after the hook input MEASURED on 2026-08-17 rather than after the
 * tool's public schema, because the two differ and the guard reads the former:
 * a `SendMessage` reaching the hook carries `recipient`/`content`/`type`
 * alongside the documented `to`/`message`/`summary`, with `recipient` holding
 * the same value as `to`. Subagent input additionally carries `agent_id` +
 * `agent_type`; main-session input carries neither, and those two keys are the
 * entire difference between the two key sets.
 */
function hookInput({ toolName = "SendMessage", subagent = true, toolInput } = {}) {
  return JSON.stringify({
    session_id: "s-fixture",
    transcript_path: "/tmp/fixture.jsonl",
    cwd: "/tmp",
    permission_mode: "default",
    hook_event_name: "PreToolUse",
    tool_name: toolName,
    tool_input: toolInput ?? sendInput("main"),
    tool_use_id: "toolu_fixture",
    ...(subagent ? { agent_id: "a6d35ddd7edff18f2", agent_type: "general-purpose" } : {}),
  });
}

/** The harness's normalized shape: `recipient` mirrors `to` unless a test splits them. */
const sendInput = (to, recipient = to) => ({
  to,
  summary: "status",
  message: "status",
  type: "message",
  recipient,
  content: "status",
});

function runGuard(stdin) {
  return spawnSync(process.execPath, [SCRIPT], {
    input: stdin,
    encoding: "utf8",
    timeout: 150_000,
  });
}

function assertDenies(result) {
  assert.equal(result.status, 0, "guard must always exit 0 (deny travels via stdout JSON)");
  const decision = JSON.parse(result.stdout);
  assert.equal(decision.hookSpecificOutput.hookEventName, "PreToolUse");
  assert.equal(decision.hookSpecificOutput.permissionDecision, "deny");
  return decision.hookSpecificOutput.permissionDecisionReason;
}

function assertPasses(result) {
  assert.equal(result.status, 0);
  assert.equal(result.stdout, "", "a pass must emit no decision (normal permission flow)");
  assert.equal(result.stderr, "");
}

test("subagent + non-main target → deny, reason names the flare and a NEW Agent call", () => {
  const reason = assertDenies(runGuard(hookInput({ toolInput: sendInput("worker-1") })));
  // Both remedies, each an operation that EXISTS. The flare half must carry the
  // literal address, because a remedy that says "message the top level" without
  // it sends a model back to `ListAgents`, which rosters no ancestor.
  assert.match(reason, /`to: "main"`/);
  assert.match(reason, /fire\s+it\s+and\s+keep\s+working/);
  assert.match(reason, /NEW\s+`Agent`\s+call/);
  assert.match(reason, /`run_in_background: false`/);
  // Only the agent call accepts the background option.
  assert.match(reason, /SendMessage\s+has\s+no\s+synchronous\s+mode/);
  assert.match(reason, /no\s+parameter\s+of\s+it\s+selects\s+one/);
});

test("subagent + `to: main` passes, including whitespace and case variants", () => {
  // The ALLOW side is deliberately generous: `to` is spelled by the caller, and
  // a flare blocked over capitalization would close the only self-rescue route.
  for (const spelling of ["main", "Main", " main ", "  MAIN", "mAiN "]) {
    assertPasses(runGuard(hookInput({ toolInput: sendInput(spelling) })));
  }
});

test("main session send to a child passes (orchestrator resume path unaffected)", () => {
  // LOOP.md step 3 resumes a cut-off builder by messaging the SAME child; that
  // path is measured to work and must survive this guard. This is the pin that
  // goes red if the depth check is ever dropped.
  assertPasses(runGuard(hookInput({ subagent: false, toolInput: sendInput("fixture-builder") })));
  // Including the shape the depth check exists to separate: an off-`main`
  // address that would deny from inside a child.
  assertPasses(runGuard(hookInput({ subagent: false, toolInput: sendInput("judge") })));
});

test("a destination hiding in `recipient` is read like one in `to`", () => {
  // The shape-closure case. Today the harness populates `to` and `recipient`
  // identically, so these two fixtures are CONSTRUCTED rather than observed —
  // they exist because a guard that read `to` alone would be one harness rename
  // away from passing everything, and this is the assertion that fails if
  // someone collapses the fold back into a single property read.
  assertDenies(runGuard(hookInput({ toolInput: sendInput("main", "worker-1") })));
  assertDenies(runGuard(hookInput({ toolInput: { message: "status", recipient: "worker-1" } })));
  // Symmetrically, agreement on `main` still passes through both fields.
  assertPasses(runGuard(hookInput({ toolInput: sendInput("main", "MAIN") })));
  // And the closure must not become an over-denial: a field that states NO
  // destination cannot be read as one, or `to: "main"` beside an empty
  // `recipient` would be denied — the one failure this guard must never cause.
  for (const blank of ["", "   ", undefined, null, 123, {}, []]) {
    assertPasses(runGuard(hookInput({ toolInput: sendInput("main", blank) })));
  }
});

test("non-SendMessage and malformed stdin fail open", () => {
  for (const toolName of ["Bash", "Agent", "Task", "mcp__probe__send_message"]) {
    assertPasses(runGuard(hookInput({ toolName, toolInput: sendInput("worker-1") })));
  }
  assertPasses(runGuard("this is not json {"));
  assertPasses(runGuard(""));
  assertPasses(runGuard("null"));
  // A `tool_input` that is not an object leaves no destination to read: nothing
  // resolves off-`main`, so the guard stays out of the way rather than guessing.
  assertPasses(runGuard(hookInput({ toolInput: "not-an-object" })));
});

test("hooks.json registers the SendMessage matcher", () => {
  const entries = JSON.parse(readFileSync(HOOKS_JSON, "utf8")).hooks?.PreToolUse ?? [];
  const entry = entries.find((candidate) => candidate.matcher === "SendMessage");
  assert.ok(entry, 'hooks.json must contain a PreToolUse entry with matcher "SendMessage"');
  const command = entry.hooks.find(
    (hook) =>
      hook.type === "command" &&
      hook.command.includes("node ./scripts/guard-subagent-sendmessage.mjs"),
  );
  assert.ok(
    command,
    "the SendMessage entry must invoke node ./scripts/guard-subagent-sendmessage.mjs",
  );
});
