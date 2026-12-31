// Acceptance tests for guard-bash-background.mjs: subagent + explicit
// `run_in_background: true` denies with a corrective reason (foreground rerun
// prescription + where the notification actually routes); explicit `false` AND
// omission both pass — the mirror image of guard-agent-background, because
// Bash's default is foreground where Agent's is background; main-session input
// passes regardless (`watch-pr` lives on that channel); non-Bash
// tools pass; malformed stdin fails OPEN (exit 0, empty stdout, empty stderr);
// and the package's hooks.json actually registers the third PreToolUse entry. The
// script is driven as a child process with fixture stdin, like the hook
// runtime does — and because each spawn costs this lane time,
// each case below is one spawn and the set is the
// acceptance minimum, not an enumeration.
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
const SCRIPT = join(SCRIPTS_DIR, "guard-bash-background.mjs");
// The hooks' one declaration: apm writes it into .claude/settings.json and
// .codex/hooks.json, and `pnpm agents:check` holds those equal to it.
const HOOKS_JSON = join(SCRIPTS_DIR, "..", "hooks.json");

// Subagent hook input carries `agent_id` + `agent_type`; main-session input
// carries neither (the same measured pair the sister guards read).
function hookInput({ toolName = "Bash", subagent = true, toolInput = {} } = {}) {
  return JSON.stringify({
    session_id: "s-fixture",
    transcript_path: "/tmp/fixture.jsonl",
    cwd: "/tmp",
    permission_mode: "default",
    hook_event_name: "PreToolUse",
    tool_name: toolName,
    tool_input: toolInput,
    ...(subagent ? { agent_id: "a1b2c3d4e5f601234", agent_type: "general-purpose" } : {}),
  });
}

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

test("subagent + run_in_background: true → deny; reason prescribes the foreground rerun and names where the notification routes", () => {
  const reason = assertDenies(
    runGuard(hookInput({ toolInput: { command: "pnpm check", run_in_background: true } })),
  );
  // The prescription: rerun the same command foreground — waiting on a
  // foreground command is what keeps the turn alive.
  assert.match(reason, /Rerun\s+the\s+identical\s+Bash\s+command\s+in\s+the\s+FOREGROUND/);
  assert.match(reason, /keeps\s+the\s+turn\s+alive/);
  assert.match(reason, /only\s+to\s+the\s+top-level\s+conversation/);
  assert.match(reason, /never\s+back\s+to\s+the\s+subagent/);
});

test("subagent + omitted or explicit false passes — omission means FOREGROUND here, the inverse of the Agent guard's default", () => {
  // One spawn per arm. This asymmetry is why a third script exists instead of
  // a widened `Agent|Task|Bash` matcher: Agent's omission denies, Bash's must
  // pass, and a shared script would branch both condition and reason.
  assertPasses(runGuard(hookInput({ toolInput: { command: "pnpm check" } })));
  assertPasses(
    runGuard(hookInput({ toolInput: { command: "pnpm check", run_in_background: false } })),
  );
});

test("main session (no depth fields) + background → passes (watch-pr channel untouched)", () => {
  assertPasses(
    runGuard(
      hookInput({
        subagent: false,
        toolInput: { command: "node packages/harness/src/watch-pr.mjs", run_in_background: true },
      }),
    ),
  );
});

test("non-Bash tool + background in a subagent → this guard passes (that tool is the Agent guard's job)", () => {
  assertPasses(
    runGuard(
      hookInput({ toolName: "Agent", toolInput: { prompt: "child", run_in_background: true } }),
    ),
  );
});

test("malformed stdin fails open: non-JSON, null, non-object tool_input", () => {
  assertPasses(runGuard("this is not json {"));
  assertPasses(runGuard("null"));
  // A non-object `tool_input` states no background request to read.
  assertPasses(runGuard(hookInput({ toolInput: "not-an-object" })));
});

test("hooks.json registers the Bash matcher", () => {
  const entries = JSON.parse(readFileSync(HOOKS_JSON, "utf8")).hooks?.PreToolUse ?? [];
  const entry = entries.find((candidate) => candidate.matcher === "Bash");
  assert.ok(entry, 'hooks.json must contain a PreToolUse entry with matcher "Bash"');
  const command = entry.hooks.find(
    (hook) =>
      hook.type === "command" && hook.command.includes("node ./scripts/guard-bash-background.mjs"),
  );
  assert.ok(command, "the Bash entry must invoke node ./scripts/guard-bash-background.mjs");
});
