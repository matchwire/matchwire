// The AGENTS.md instruction budget, shared by `mw-sync-agents` and its
// suites (ADR-0003). The skills and hooks themselves are deployed by
// `apm install` from the `harness/` package (ADR-0053); nothing here
// generates them.
import { HARNESS_CONFIG_DEFAULTS } from "./harness-config.mjs";

// --- AGENTS.md instruction budget gate (ADR-0003) ---------------------------
//
// The root instruction file must stay inside every runtime's injection budget:
// Codex injects at most `project_doc_max_bytes` (default 32,768 bytes) of
// AGENTS.md and silently truncates the rest — sections past the limit never
// reach the model. The budget below (75% of that limit) leaves growth headroom
// and fails loudly BEFORE truncation can happen. The remedy is structural,
// never a config bump (ADR-0003). A domain bullet moves into the canonical
// subdoc, whose pointer reference must always survive in the root (it is the
// only path agents have to the moved conventions). Any other rule moves by the
// order of rule homes: a check first, then the rule file of the one surface it
// binds, and the root only for what binds every unit. Evidence and history may
// move into the ADR that a rule cites; the rule itself never does, because an
// ADR holds reasons and no reader opens one to find a rule. The gate names the
// order, because a gate that names only the domain move prints a remedy that
// cannot be taken once that move is used up.
// A gate that says nothing until it says "stop" makes every unit that wants to
// add a line measure the budget by hand first (ADR-0003). So the gate reports
// where the file sits on the GREEN path too, in one line that sets no exit code.
// The numbers and the pointers below are the PUBLIC tree's values, and they
// live in harness-config.mjs as the defaults a consumer's
// `harness.config.mjs` lays its own over; `mw-sync-agents` passes the resolved
// values in as options, and these exports stay the defaults for every caller
// that pins the public line (harness-pins.test.mjs).
const { agentsMdByteBudget, agentsMdPointers } = HARNESS_CONFIG_DEFAULTS.agentViews;
export const AGENTS_MD_BYTE_BUDGET = agentsMdByteBudget; // 24 KiB = 75% of Codex's 32,768-byte injection limit
export const [DOMAIN_CONVENTIONS_DOC, PRODUCT_CANON_DOC] = agentsMdPointers;

/** Thousands separators without ICU, so the output cannot vary by locale. */
const commas = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");

/**
 * GitHub Actions renders a line as an annotation only when it carries the
 * workflow-command prefix; outside CI that prefix is noise.
 */
export const annotate = (level, message, ci) => `${ci ? `::${level}::` : ""}${message}`;

/**
 * ADR-0003's remedy as text: the domain move names the first pointer (the
 * canonical subdoc), and a tree with no pointer (a consumer whose
 * `agentsMdPointers` is empty) is told the order of rule homes alone — an
 * instruction to move a bullet into a subdoc nobody declared would ask for
 * nothing that can be done. The text names no directory: each tree keeps its
 * surface rule files where its own AGENTS.md points.
 */
const remedy = (pointers) =>
  (pointers.length === 0
    ? "Move a rule "
    : `Move a domain bullet from §Conventions into ${pointers[0]} (the canonical subdoc). ` +
      "Move any other rule ") +
  `by the order of rule homes (ADR-0003): make it a check whose error ` +
  `message names the fix; when no check can hold it and it binds one path or task, move it ` +
  `into that surface's rule file, which AGENTS.md points to by reference; keep in AGENTS.md ` +
  `only a rule that binds every unit. Evidence and history may move into the ADR that a rule ` +
  `cites, but never the rule itself: an ADR is not a place to move a rule to.`;

/**
 * The gate, plus the one thing the red line alone never said: where the file
 * sits right now. Pure: a function of the file's text.
 *
 * `byteBudget` and `pointers` default to the public tree's values; the
 * command passes a consumer's.
 *
 * @returns {{errors: string[], report: string}} — `errors` alone sets the exit
 * code; `report` is the one line printed red or green.
 */
export function checkInstructionBudget(
  agentsMd,
  { byteBudget = AGENTS_MD_BYTE_BUDGET, pointers = agentsMdPointers } = {},
) {
  const errors = [];
  const bytes = Buffer.byteLength(agentsMd, "utf8");
  const headroom = byteBudget - bytes;
  const pct = ((bytes / byteBudget) * 100).toFixed(1);
  const report = `AGENTS.md ${commas(bytes)} B / ${commas(byteBudget)} B (${commas(headroom)} B left, ${pct}%)`;

  if (bytes >= byteBudget) {
    errors.push(
      `AGENTS.md is ${bytes} bytes — at or over the ${byteBudget}-byte budget ` +
        `(Codex truncates at 32,768 bytes; the budget keeps headroom below that). ` +
        `${remedy(pointers)} ` +
        `In any case, never raise project_doc_max_bytes instead.`,
    );
  }

  for (const pointer of pointers) {
    if (!agentsMd.includes(pointer)) {
      errors.push(
        `AGENTS.md does not reference ${pointer} — the pointer bullet is the only path ` +
          `agents have to that canonical subdoc (ADR-0003); restore it.`,
      );
    }
  }
  return { errors, report };
}

/**
 * A merged hook file (`.claude/settings.json`, `.codex/hooks.json`) without
 * the hooks whose command runs one of `deployedHookFiles` — the package's, by
 * apm's lock — so `mw-sync-agents` can let `apm install` add them again once.
 * A matcher group left empty, an event left empty and an empty `hooks` go
 * with them; the repository's own hooks and every other key stay. Undefined
 * when nothing is left. Pure: the input is not changed.
 */
export function withoutDeployedHooks(settings, deployedHookFiles) {
  if (settings === null || typeof settings !== "object" || Array.isArray(settings)) return settings;
  // The path must end where a word of the command ends (a quote, a space, a
  // shell operator or the end), so a repository's own `stop-gate.mjs.local`
  // is not taken out and a hand-edited `stop-gate.mjs; true` is.
  const runsDeployedScript = (hook) =>
    typeof hook?.command === "string" &&
    deployedHookFiles.some((path) => {
      let at = hook.command.indexOf(path);
      while (at !== -1) {
        const next = hook.command[at + path.length];
        if (next === undefined || /[\s"'`;&|)]/.test(next)) return true;
        at = hook.command.indexOf(path, at + 1);
      }
      return false;
    });
  const result = { ...settings };
  const events = settings.hooks;
  if (events !== null && typeof events === "object" && !Array.isArray(events)) {
    const keptEvents = {};
    for (const [event, groups] of Object.entries(events)) {
      if (!Array.isArray(groups)) {
        keptEvents[event] = groups;
        continue;
      }
      const kept = groups
        .map((group) =>
          Array.isArray(group?.hooks)
            ? { ...group, hooks: group.hooks.filter((hook) => !runsDeployedScript(hook)) }
            : group,
        )
        .filter((group) => !Array.isArray(group?.hooks) || group.hooks.length > 0);
      if (kept.length > 0) keptEvents[event] = kept;
    }
    if (Object.keys(keptEvents).length > 0) result.hooks = keptEvents;
    else delete result.hooks;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}
