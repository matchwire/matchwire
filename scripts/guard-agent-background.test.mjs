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
const SCRIPT = join(SCRIPTS_DIR, "guard-agent-background.mjs");
// The hooks' one declaration: apm writes it into .claude/settings.json and
// .codex/hooks.json, and `pnpm agents:check` holds those equal to it.
const HOOKS_JSON = join(SCRIPTS_DIR, "..", "hooks.json");

const CLI = "cli";
const DESKTOP = "claude-desktop";

// Subagent hook input carries `agent_id` + `agent_type`; main-session input
// carries neither.
function hookInput({ toolName = "Agent", subagent = true, toolInput = {} } = {}) {
  return JSON.stringify({
    session_id: "s-fixture",
    transcript_path: "/tmp/fixture.jsonl",
    cwd: "/tmp",
    permission_mode: "default",
    hook_event_name: "PreToolUse",
    tool_name: toolName,
    tool_input: toolInput,
    ...(subagent ? { agent_id: "a73ceb8046165e1de", agent_type: "general-purpose" } : {}),
  });
}

// `entrypoint: undefined` deletes the variable so the case runs as an unset runtime.
function runGuard(stdin, { entrypoint }) {
  const env = { ...process.env };
  delete env.CLAUDE_CODE_ENTRYPOINT;
  if (entrypoint !== undefined) env.CLAUDE_CODE_ENTRYPOINT = entrypoint;
  return spawnSync(process.execPath, [SCRIPT], {
    input: stdin,
    encoding: "utf8",
    env,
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

// --- CLI runtime (omission = background) ---------------------------------

test("cli: subagent + run_in_background: true → deny, reason instructs run_in_background: false", () => {
  const result = runGuard(
    hookInput({ toolInput: { prompt: "do the thing", run_in_background: true } }),
    { entrypoint: CLI },
  );
  const reason = assertDenies(result);
  assert.match(reason, /run_in_background: false/);
  assert.match(reason, /main conversation/);
});

test("cli: subagent + run_in_background omitted → deny (omitted means background)", () => {
  const result = runGuard(hookInput({ toolInput: { prompt: "do the thing" } }), {
    entrypoint: CLI,
  });
  const reason = assertDenies(result);
  assert.match(reason, /run_in_background: false/);
  // The exit for a schema without run_in_background: report to main, do not repeat.
  assert.match(reason, /schema/);
  assert.match(reason, /main/);
  assert.match(reason, /do not repeat/);
});

test("cli: subagent + run_in_background: false → empty stdout, exit 0", () => {
  const result = runGuard(
    hookInput({ toolInput: { prompt: "do the thing", run_in_background: false } }),
    { entrypoint: CLI },
  );
  assertPasses(result);
});

test("cli: main session (no depth fields) + background → passes (orchestrator dispatch unaffected)", () => {
  const result = runGuard(
    hookInput({ subagent: false, toolInput: { prompt: "dispatch unit", run_in_background: true } }),
    { entrypoint: CLI },
  );
  assertPasses(result);
});

test("cli: non-Agent/Task tool (Bash) + background in a subagent → passes", () => {
  const result = runGuard(
    hookInput({ toolName: "Bash", toolInput: { command: "sleep 5", run_in_background: true } }),
    { entrypoint: CLI },
  );
  assertPasses(result);
});

test("cli: legacy alias Task in subagent + background → deny, same as Agent", () => {
  const result = runGuard(
    hookInput({ toolName: "Task", toolInput: { prompt: "child", run_in_background: true } }),
    { entrypoint: CLI },
  );
  assertDenies(result);
});

test("cli: malformed stdin (non-JSON) → exit 0, empty stdout, empty stderr (fail-open)", () => {
  const result = runGuard("this is not json {", { entrypoint: CLI });
  assertPasses(result);
});

// --- Unmeasured runtimes stay fail-closed --------------------------------

test("unset CLAUDE_CODE_ENTRYPOINT: subagent + omitted → deny (unmeasured runtime stays closed)", () => {
  const result = runGuard(hookInput({ toolInput: { prompt: "do the thing" } }), {
    entrypoint: undefined,
  });
  const reason = assertDenies(result);
  assert.match(reason, /run_in_background: false/);
});

test("unlisted value sdk-ts: subagent + omitted → deny (pins the foreground-only list by behaviour)", () => {
  const result = runGuard(hookInput({ toolInput: { prompt: "do the thing" } }), {
    entrypoint: "sdk-ts",
  });
  assertDenies(result);
});

// --- Desktop runtime (child schema has no run_in_background) -------------

test("claude-desktop: subagent + run_in_background omitted → passes (omission is the only option)", () => {
  const result = runGuard(hookInput({ toolInput: { prompt: "do the thing" } }), {
    entrypoint: DESKTOP,
  });
  assertPasses(result);
});

test("claude-desktop: subagent + run_in_background: false → passes", () => {
  const result = runGuard(
    hookInput({ toolInput: { prompt: "do the thing", run_in_background: false } }),
    { entrypoint: DESKTOP },
  );
  assertPasses(result);
});

test("claude-desktop: subagent + run_in_background: true → deny, reason says remove the parameter (never `false`)", () => {
  const result = runGuard(
    hookInput({ toolInput: { prompt: "do the thing", run_in_background: true } }),
    { entrypoint: DESKTOP },
  );
  const reason = assertDenies(result);
  assert.match(reason, /run_in_background` removed/);
  assert.doesNotMatch(reason, /run_in_background: false/);
});

test("claude-desktop: subagent + run_in_background: null → deny with the remove-it text (only omission or false passes)", () => {
  const result = runGuard(
    hookInput({ toolInput: { prompt: "do the thing", run_in_background: null } }),
    { entrypoint: DESKTOP },
  );
  const reason = assertDenies(result);
  assert.match(reason, /run_in_background` removed/);
  assert.doesNotMatch(reason, /run_in_background: false/);
});

test("claude-desktop: main session (no depth fields) + omitted or true → passes", () => {
  assertPasses(
    runGuard(hookInput({ subagent: false, toolInput: { prompt: "dispatch unit" } }), {
      entrypoint: DESKTOP,
    }),
  );
  assertPasses(
    runGuard(
      hookInput({
        subagent: false,
        toolInput: { prompt: "dispatch unit", run_in_background: true },
      }),
      { entrypoint: DESKTOP },
    ),
  );
});

// --- Registration ---------------------------------------------------------

test("hooks.json registers the PreToolUse hook (matcher Agent|Task → guard script)", () => {
  const entries = JSON.parse(readFileSync(HOOKS_JSON, "utf8")).hooks?.PreToolUse ?? [];
  const entry = entries.find((candidate) => candidate.matcher === "Agent|Task");
  assert.ok(entry, 'hooks.json must contain a PreToolUse entry with matcher "Agent|Task"');
  const command = entry.hooks.find(
    (hook) =>
      hook.type === "command" && hook.command.includes("node ./scripts/guard-agent-background.mjs"),
  );
  assert.ok(command, "the Agent|Task entry must invoke node ./scripts/guard-agent-background.mjs");
});
