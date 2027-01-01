// Direct slash commands bypass the Skill tool. Model calls must belong to
// this checkout's scheduled turn before Claude may load the procedure.
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { loadHarnessConfig, readHookInput, taskOwnerFor } from "./hook-common.mjs";

const skill = "file-main-reds";
// A label or a milestone of a repository, or a Project of its owner.
const target =
  /^https:\/\/github\.com\/(?:[\w-]+\/[\w.-]+\/(?:labels\/[^\s/?#"'<>]+|milestone\/[1-9]\d*)|(?:orgs|users)\/[\w-]+\/projects\/[1-9]\d*)$/u;

async function admitted(): Promise<boolean> {
  const input = readHookInput();
  const name = input.tool_input?.skill;
  if (input.tool_name !== "Skill") return true;
  if (typeof name !== "string") return false;
  if (name.trim().replace(/^\//, "") !== skill) return true;

  const args = input.tool_input.args;
  const root = process.env.CLAUDE_PROJECT_DIR;
  if (
    name !== skill ||
    typeof args !== "string" ||
    !target.test(args) ||
    !root ||
    !input.session_id ||
    !input.prompt_id ||
    input.agent_id
  )
    return false;

  const { schedules } = await loadHarnessConfig(root);
  const entries: Record<string, { runtime?: string; prompt: string }> = schedules.entries;
  const entry = entries[skill];
  if (!entry || (entry.runtime ?? "claude") !== "claude" || entry.prompt !== `/${skill} ${args}`) {
    return false;
  }

  // Desktop starts a fresh session per scheduled turn. Stop at its first
  // user row. Neither a later tool result nor pasted text establishes origin.
  const stream = createReadStream(input.transcript_path, { end: 64 * 1024 - 1 });
  try {
    const lines = createInterface({ input: stream });
    for await (const line of lines) {
      const row = JSON.parse(line);
      if (row.type !== "user") continue;
      if (
        row.sessionId !== input.session_id ||
        row.promptId !== input.prompt_id ||
        row.origin?.subkind !== "scheduled-trigger" ||
        row.rowSource !== "desktop-task" ||
        row.promptSource !== "system" ||
        typeof row.message?.content !== "string"
      )
        return false;

      const parts = row.message.content.split("\n");
      const task = /^<scheduled-task name="([^"]+)" file="[^"]*\/SKILL\.md">$/.exec(parts[0]);
      return (
        parts.length === 5 &&
        task !== null &&
        taskOwnerFor(schedules)({ runtime: "claude", name: task[1] }) === skill &&
        parts[2] === "" &&
        parts[3] === entry.prompt &&
        parts[4] === "</scheduled-task>"
      );
    }
  } finally {
    stream.destroy();
  }
  return false;
}

if (!(await admitted().catch(() => false))) {
  console.log(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason:
          "The scheduled filing request could not be verified. Stop before recording or filing. Use the direct slash command for manual filing.",
      },
    }),
  );
}
