// One-line summary of the last SDK `result` message in a claude-code-action
// execution file, for the fail-closed annotation in claude-review.yml
// (docs/decisions/0004). The action writes that file on success AND
// on failure, and `show_full_output` only sanitizes the LOG — so the 429 that
// killed both attempts in seconds is legible here and nowhere else.
// `summarize` returns exactly one line for any execution-file text, and for
// `undefined` when there is no file to read (the caller embeds the line in an
// `::error::`, whose grammar ends at a newline): control
// characters are flattened and the result text capped at 120 code points, not
// bytes — the `·` before the reset time must survive whole. Permission denials
// are counted under fixed labels only: tool names are untrusted and inputs can
// carry secrets, so neither reaches the line.

/** Cap, in code points, on the result text embedded in the one-line summary. */
const RESULT_CAP_CODE_POINTS = 120;

/** The only tool labels the denial count may print; anything else is `other`. */
const DENIAL_TOOLS = [
  "Read",
  "Glob",
  "Grep",
  "Write",
  "Edit",
  "Bash",
  "Agent",
  "Task",
  "Skill",
  "SendMessage",
];

/** Cap, in code points, on the denial-count segment of the one-line summary. */
const DENIAL_SUMMARY_CAP = 320;

/** The two statuses a rerun cannot repair; every other red keeps the step's own guidance. */
const READINGS = {
  429: "session/rate limit; a rerun before the reset that the result text quotes fails the same way — wait, then 'gh run rerun --failed'",
  401: "the token was rejected; reissue CLAUDE_CODE_OAUTH_TOKEN (ADR-0004), a rerun reads the same secret",
};

/** `-` for a missing field; strings lose control characters (U+0000–001F, U+007F) and, when capped, everything past `cap` code points. */
function field(value, cap = Number.POSITIVE_INFINITY) {
  if (value === undefined || value === null) return "-";
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the control range IS the subject
  return [...String(value).replace(/[\u0000-\u001f\u007f]/g, " ")].slice(0, cap).join("");
}

function isResultMessage(m) {
  return m !== null && typeof m === "object" && m.type === "result";
}

/** `permission_denials` of the final result as bounded counts per fixed label — never a name or an input. */
function denialSummary(last) {
  if (!Object.hasOwn(last, "permission_denials")) return "permission_denials missing";
  const denials = last.permission_denials;
  if (!Array.isArray(denials)) return "permission_denials invalid";
  if (denials.length === 0) return "permission_denials 0";
  const counts = new Map(
    [...DENIAL_TOOLS, "other", "missing-name", "invalid"].map((name) => [name, 0]),
  );
  for (const denial of denials) {
    let name = "invalid";
    if (denial !== null && typeof denial === "object" && !Array.isArray(denial)) {
      if (!Object.hasOwn(denial, "tool_name")) name = "missing-name";
      else if (typeof denial.tool_name === "string") {
        name = DENIAL_TOOLS.includes(denial.tool_name) ? denial.tool_name : "other";
      }
    }
    counts.set(name, counts.get(name) + 1);
  }
  const tools = [...counts]
    .filter(([, count]) => count > 0)
    .map(([name, count]) => `${name}:${count}`)
    .join(",");
  return field(`permission_denials ${denials.length} [${tools}]`, DENIAL_SUMMARY_CAP);
}

/** The one-line summary of an execution file's text (`undefined` = no readable file). */
export function summarize(text) {
  if (text === undefined) return "last SDK result: unavailable (no execution file)";
  let messages;
  try {
    messages = JSON.parse(text);
  } catch {
    return "last SDK result: unavailable (unreadable JSON)";
  }
  if (!Array.isArray(messages)) return "last SDK result: unavailable (not a message array)";
  const last = messages.filter((m) => isResultMessage(m)).at(-1);
  if (last === undefined) {
    return `last SDK result: none (${messages.length} messages, model never returned a result)`;
  }
  const result = typeof last.result === "string" ? field(last.result, RESULT_CAP_CODE_POINTS) : "-";
  const line =
    `last SDK result: subtype '${field(last.subtype)}', is_error ${field(last.is_error)}, ` +
    `error '${field(last.error)}', api_error_status ${field(last.api_error_status)}, ` +
    `num_turns ${field(last.num_turns)}, duration_ms ${field(last.duration_ms)}, result '${result}'`;
  const status = last.api_error_status;
  const reading = Object.hasOwn(READINGS, status) ? READINGS[status] : undefined;
  const diagnostic = `${line}, ${denialSummary(last)}`;
  return reading ? `${diagnostic} — reading: ${reading}` : diagnostic;
}
