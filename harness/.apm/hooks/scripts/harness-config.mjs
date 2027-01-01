// The consumer-side values of the harness, read from `<root>/harness.config.mjs`
// (docs/decisions/0250). The public tree has no such file: no file means these DEFAULTS,
// which are the public tree's own values. A consumer (EE, site, infra)
// keeps one `harness.config.mjs` at its repository root with a `default`
// export of plain values — never functions, never a capability set — and only
// the keys this module knows: an unknown key or a wrong type is a hard error
// naming the file and the key, so a typo cannot fall back to a default in
// silence. `mw-sync-agents` reads `agentViews` (the AGENTS.md budget); the
// hooks read `launcher`, `stopGate` and `formatters`; the bins read `launcher`,
// `worktree` and `repository`; `mw-harness-learning` reads `learning`;
// `schedules` holds the scheduled runs' definitions (docs/decisions/0271);
// `mw-watch-pr` reads `watch` (docs/decisions/0087); `mw-error-apply` reads
// `errorReader` (docs/decisions/0209); the filing rule of `loop-issues`
// reads `filing` (docs/decisions/0239); `mw-progress-append` reads `ledger`
// (docs/decisions/0110); `main-reds-file.mjs` reads `mainReds`
// (docs/decisions/0262); a
// key this module does not know cannot be spelled by a consumer, and that is
// the point.
//
// `node:` built-ins only: `harness/.apm/hooks/scripts/` holds a byte copy of
// this file beside the hooks (read through `hook-common.mjs`), which run
// before the install that would provide anything else.
import { existsSync } from "node:fs";
import { join, posix } from "node:path";
import { pathToFileURL } from "node:url";

export const HARNESS_CONFIG_FILE = "harness.config.mjs";

export const HARNESS_CONFIG_DEFAULTS = Object.freeze({
  agentViews: Object.freeze({
    // AGENTS.md's red line.
    agentsMdByteBudget: 24_576,
    // The subdocs AGENTS.md must keep a pointer to; may be empty.
    agentsMdPointers: Object.freeze(["docs/domain-conventions.md", "docs/product-canon.md"]),
  }),
  // The words the hooks put in front of every tool command they spawn, and
  // `mw-worktree-create` in front of its install (whitespace-split, no shell):
  // "mise exec --" where PATH's tools are not the pinned ones. Empty means the
  // command as spelled. It applies to the install, the stop gate's checks and
  // the formatters.
  launcher: "",
  stopGate: Object.freeze({
    // The Stop hook's checks, in the order they run. `key` names the test seam
    // MW_STOP_GATE_<KEY>_CMD; `command` is what runs behind the launcher and
    // what the summary calls the check.
    checks: Object.freeze([
      Object.freeze({ key: "agents", command: "pnpm agents:check" }),
      Object.freeze({ key: "lint", command: "pnpm run lint" }),
      Object.freeze({ key: "typecheck", command: "pnpm run typecheck" }),
    ]),
    // What the gate keeps of its 8,000-char stderr budget for its own fixed
    // lines; the rest is split across the failing checks' output tails.
    fixedTextReserve: 800,
  }),
  // The post-write formatters: an edited file goes, as the last argument, to
  // the first row whose `extensions` (lower-case, no dot) hold its own; a row
  // without `extensions` takes every other file and may only come last.
  formatters: Object.freeze([
    Object.freeze({
      extensions: Object.freeze(["md", "yml", "yaml"]),
      command: "pnpm exec prettier --write --ignore-unknown",
    }),
    Object.freeze({ command: "pnpm exec biome format --write --files-ignore-unknown=true" }),
  ]),
  // The bins' values. `mw-worktree-create <name>` makes
  // `../<prefix><name>` and `mw-worktree-clean <name>` finds it by the same
  // prefix; `carryOver` lists the files of THIS checkout (repository-relative
  // paths, plain files) the new worktree gets a copy of — a missing one warns
  // and continues, and `.env` alone has its `just ee-dev` block dropped on the
  // way (docs/decisions/0248). The main worktree's PROGRESS.md ledger is
  // carried by rule (docs/decisions/0110), never by this list.
  worktree: Object.freeze({
    prefix: "matchwire-",
    carryOver: Object.freeze([".env"]),
  }),
  // The `owner/repo` six tools run against when neither `REPO` nor
  // `GH_REPO` is set: automerge-gate, automerge-stack, watch-pr, open-stack,
  // main-reds and scheduled-runs. What null does differs by reader:
  // automerge-gate, automerge-stack and watch-pr print their usage and exit
  // 2; open-stack asks `gh repo view`; main-reds and scheduled-runs pass
  // `{owner}/{repo}` for gh to fill from the checkout it runs in. The public
  // tree's loop always sets `REPO`, so null changes nothing there.
  repository: null,
  // What `mw-harness-learning` holds a repair-learning run to; the
  // defaults are the public tree's behaviour. `artifactNaming`: "any" admits
  // any `.md` under artifacts/harness-learning/solutions/, "material" only
  // `<material digest>.md` (and then one record per material). `storeBytes`:
  // a ceiling in bytes over that root and the component cache together, or
  // null for none. `targets`: null lets a decision name any tracked file as
  // its repair target; an object narrows it — `allow` (required: an exact
  // path, or a prefix when it ends in "/"), and four deny lists that win over
  // `allow`: `denySegments` (a path segment, exactly), `denySegmentPrefixes`
  // (the start of a segment), `denyNamePatterns` (regular-expression sources
  // tested on the file name) and `denyNameWords` (substrings of the file name,
  // whatever the case).
  learning: Object.freeze({ artifactNaming: "any", storeBytes: null, targets: null }),
  // The scheduled runs this repository expects, as definitions only
  // (docs/decisions/0271): nothing here registers or starts one. An entry's id
  // names the run; the task that runs it on a machine is named
  // `<taskPrefix><id>`, and `<taskPrefix><id>-<n>` under a further Claude
  // account. `prompt` is the one line the task is registered with:
  // `/` and a skill's name, then that skill's arguments one space apart, and
  // never a procedure. Two ids may start one skill with different arguments.
  // `cron` is five fields, read in the local time of the machine it is
  // registered on. `staleAfterHours` is how long after its last start a run
  // counts as stopped. `model` is the model the task runs on; a Claude entry
  // without it runs on `SCHEDULE_MODEL_DEFAULT`, never on whatever the
  // application's default is that day. `title`
  // is the name the application shows for the task under every account; an
  // entry without it shows `<taskPrefix><id>`, never the numbered name. The
  // default defines no run. A consumer's `entries` lay
  // over these id by id: an object replaces the fields it spells (an id not
  // listed here needs `cron`, and gets the prompt `/<id>` and 48 hours unless
  // it says otherwise), and null removes the id.
  schedules: Object.freeze({
    taskPrefix: "mw-",
    entries: Object.freeze({}),
  }),
  // What `mw-watch-pr` does when a watch has had nothing to say for
  // `quietNotice.afterMinutes` (docs/decisions/0087): it prints one line and
  // starts `quietNotice.command` once, without ending the watch. `command` is
  // an argument list — the program, then its arguments — started with no
  // shell; the notice text is appended as its last argument. null starts
  // nothing, and the line alone is printed: where a notice goes is each
  // repository's own choice, so the default names no program.
  watch: Object.freeze({
    quietNotice: Object.freeze({ afterMinutes: 60, command: null }),
  }),
  // What `mw-error-apply` works for, in the repository that holds the queue of
  // production errors (docs/decisions/0209). `repository` is the `owner/repo`
  // the isolated reader's patch is made against and published to; null, the
  // default, means this repository has no such step, and the bin stops before
  // it reads anything.
  errorReader: Object.freeze({ repository: null }),
  // Where a procedure files what it finds (docs/decisions/0239). `bugLabel` is
  // the GitHub label, in this repository, that takes a bug of the application
  // found by a run scoped to something else. null, the default, names no such
  // label, and every filing goes where the scope sends it.
  filing: Object.freeze({ bugLabel: null }),
  // What the loop ledger accepts (docs/decisions/0110).
  // `pullRequestRepositories` lists the `owner/repo` names, other than the
  // repository of the issue, that the pull request of a `done` line may be in:
  // a repository whose issues track changes that land in sibling repositories
  // names those here. The default names none, and `mw-progress-append`
  // then refuses a pull request outside the repository of its issue.
  ledger: Object.freeze({ pullRequestRepositories: Object.freeze([]) }),
  // What the filing of the failures on `main` leaves out (docs/decisions/0262).
  // `unfiledWorkflows` lists the workflow files whose failed jobs never become
  // an issue of this repository, for a repository whose issues are public. The
  // default lists none.
  mainReds: Object.freeze({ unfiledWorkflows: Object.freeze([]) }),
});

const isPlainObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const fail = (message) => {
  throw new Error(`${HARNESS_CONFIG_FILE}: ${message}`);
};
const expectKeys = (object, known, at) => {
  for (const key of Object.keys(object)) {
    if (!known.includes(key)) fail(`unknown key ${at}${key} (known: ${known.join(", ")})`);
  }
};
const stringList = (value, at) => {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    fail(`${at} must be a list of strings, got ${JSON.stringify(value)}`);
  }
  return [...value];
};
const positiveInteger = (value, at) => {
  if (!Number.isInteger(value) || value <= 0) {
    fail(`${at} must be a positive integer, got ${JSON.stringify(value)}`);
  }
  return value;
};
// A blank string is never a usable value here (a command is whitespace-split
// downstream, a key is a name), so blank counts as empty.
const string = (value, at, { empty = false } = {}) => {
  if (typeof value !== "string" || (!empty && value.trim().length === 0)) {
    fail(`${at} must be a${empty ? "" : " non-empty"} string, got ${JSON.stringify(value)}`);
  }
  return value;
};
const CHECK_KEY = /^[a-z][a-z0-9]*$/;
const EXTENSION = /^[a-z0-9]+$/;
// The same characters `mw-worktree-create` admits in a name: a `/` would nest
// the path and break the `endsWith` match `mw-worktree-clean` finds it by.
const WORKTREE_PREFIX = /^[A-Za-z0-9._-]+$/;
// `<owner>/<repo>`: each side needs a character that is not a dot, so `../..`
// is not a repository. Two checks per side, each one pass over the text: one
// expression for both would backtrack on a long run of one character.
const REPOSITORY_SIDE = /^[A-Za-z0-9_.-]+$/;
const isRepository = (value) => {
  const sides = value.split("/");
  return (
    sides.length === 2 && sides.every((side) => REPOSITORY_SIDE.test(side) && /[^.]/.test(side))
  );
};

/** `stopGate` laid over its defaults: the check table and the reserve. */
function stopGateOf(given) {
  const stopGate = structuredClone(HARNESS_CONFIG_DEFAULTS.stopGate);
  if (given === undefined) return stopGate;
  if (!isPlainObject(given)) fail("stopGate must be an object");
  expectKeys(given, Object.keys(HARNESS_CONFIG_DEFAULTS.stopGate), "stopGate.");
  if ("checks" in given) {
    if (!Array.isArray(given.checks) || given.checks.length === 0) {
      fail("stopGate.checks must be a non-empty list of { key, command }");
    }
    const keys = new Set();
    stopGate.checks = given.checks.map((check, index) => {
      const at = `stopGate.checks[${index}]`;
      if (!isPlainObject(check)) fail(`${at} must be an object { key, command }`);
      expectKeys(check, ["key", "command"], `${at}.`);
      const key = string(check.key, `${at}.key`);
      if (!CHECK_KEY.test(key)) {
        fail(
          `${at}.key must match /^[a-z][a-z0-9]*$/ (it names the seam MW_STOP_GATE_<KEY>_CMD), got ${JSON.stringify(key)}`,
        );
      }
      if (keys.has(key)) fail(`${at}.key ${JSON.stringify(key)} is already a check`);
      keys.add(key);
      return { key, command: string(check.command, `${at}.command`) };
    });
  }
  if ("fixedTextReserve" in given) {
    stopGate.fixedTextReserve = positiveInteger(
      given.fixedTextReserve,
      "stopGate.fixedTextReserve",
    );
  }
  return stopGate;
}

/**
 * Repository-relative paths, each spelled one way: `worktree-create` matches
 * `.env` by name for the block rule (docs/decisions/0248), and `./.env` must
 * not slip past it.
 */
function plainRepositoryPaths(value, at) {
  const items = stringList(value, at);
  const seen = new Set();
  for (const item of items) {
    if (item.trim().length === 0) fail(`${at} must not hold an empty path`);
    if (item.startsWith("/")) {
      fail(`${at} paths are relative to the repository root, got ${JSON.stringify(item)}`);
    }
    if (item.split("/").includes("..")) {
      fail(
        `${at} paths must stay inside the repository (no ".." segment), got ${JSON.stringify(item)}`,
      );
    }
    if (
      item !== item.trim() ||
      item.startsWith("./") ||
      item.endsWith("/") ||
      item !== posix.normalize(item)
    ) {
      fail(
        `${at} paths are spelled plainly (no leading "./", no trailing "/", no "//" or "/./", no surrounding whitespace), got ${JSON.stringify(item)}`,
      );
    }
    if (seen.has(item)) fail(`${at} lists ${JSON.stringify(item)} twice`);
    seen.add(item);
  }
  return items;
}

/** `worktree` laid over its defaults: the prefix and the carry-over list. */
function worktreeOf(given) {
  const worktree = structuredClone(HARNESS_CONFIG_DEFAULTS.worktree);
  if (given === undefined) return worktree;
  if (!isPlainObject(given)) fail("worktree must be an object");
  expectKeys(given, Object.keys(HARNESS_CONFIG_DEFAULTS.worktree), "worktree.");
  if ("prefix" in given) {
    const prefix = string(given.prefix, "worktree.prefix");
    if (!WORKTREE_PREFIX.test(prefix)) {
      fail(
        `worktree.prefix must match /^[A-Za-z0-9._-]+$/ (it is the start of the directory name ../<prefix><name>), got ${JSON.stringify(prefix)}`,
      );
    }
    worktree.prefix = prefix;
  }
  if ("carryOver" in given) {
    worktree.carryOver = plainRepositoryPaths(given.carryOver, "worktree.carryOver");
  }
  return worktree;
}

const LEARNING_ARTIFACT_NAMINGS = ["any", "material"];
const LEARNING_TARGET_LISTS = [
  "allow",
  "denySegments",
  "denySegmentPrefixes",
  "denyNamePatterns",
  "denyNameWords",
];
// The helper's own bounds on a rule list (harness-learning-core.ts `targetsSchema`).
const LEARNING_RULES = 200;
const LEARNING_RULE_LENGTH = 200;

/** `learning` laid over its defaults: the record's name, the ceiling, the targets. */
function learningOf(given) {
  const learning = structuredClone(HARNESS_CONFIG_DEFAULTS.learning);
  if (given === undefined) return learning;
  if (!isPlainObject(given)) fail("learning must be an object");
  expectKeys(given, Object.keys(HARNESS_CONFIG_DEFAULTS.learning), "learning.");
  if ("artifactNaming" in given) {
    if (!LEARNING_ARTIFACT_NAMINGS.includes(given.artifactNaming)) {
      fail(
        `learning.artifactNaming must be one of ${LEARNING_ARTIFACT_NAMINGS.map((name) => JSON.stringify(name)).join(", ")}, got ${JSON.stringify(given.artifactNaming)}`,
      );
    }
    learning.artifactNaming = given.artifactNaming;
  }
  if ("storeBytes" in given && given.storeBytes !== null) {
    learning.storeBytes = positiveInteger(given.storeBytes, "learning.storeBytes");
    // 1e300 is an integer to Number.isInteger and no byte count to anything else.
    if (!Number.isSafeInteger(learning.storeBytes)) {
      fail(`learning.storeBytes must be a safe integer of bytes, got ${given.storeBytes}`);
    }
  }
  if ("targets" in given && given.targets !== null) {
    if (!isPlainObject(given.targets)) fail("learning.targets must be an object or null");
    expectKeys(given.targets, LEARNING_TARGET_LISTS, "learning.targets.");
    if (!("allow" in given.targets)) {
      fail(
        "learning.targets.allow is required — without it no target is permitted; write null for learning.targets to permit any tracked file",
      );
    }
    const targets = {};
    for (const key of LEARNING_TARGET_LISTS) {
      const at = `learning.targets.${key}`;
      const rules = key in given.targets ? stringList(given.targets[key], at) : [];
      if (rules.length > LEARNING_RULES) fail(`${at} holds more than ${LEARNING_RULES} rules`);
      for (const rule of rules) {
        if (rule.length === 0 || rule.length > LEARNING_RULE_LENGTH) {
          fail(
            `${at} rules are 1 to ${LEARNING_RULE_LENGTH} characters, got ${JSON.stringify(rule)}`,
          );
        }
        if (key === "denyNamePatterns") {
          try {
            new RegExp(rule);
          } catch (error) {
            fail(
              `${at} holds ${JSON.stringify(rule)}, which is no regular expression: ${error.message}`,
            );
          }
        }
      }
      targets[key] = rules;
    }
    if (targets.allow.length === 0) {
      fail(
        "learning.targets.allow must name at least one path — an empty list permits no target; write null for learning.targets to permit any tracked file",
      );
    }
    learning.targets = targets;
  }
  return learning;
}

const SCHEDULE_ID = /^[a-z][a-z0-9-]*$/;
const SCHEDULE_TASK_PREFIX = /^[a-z][a-z0-9-]*-$/;
// Only compare interprets daily wall times. Other crons belong to the scheduler.
const SCHEDULE_CRON = /^\S+(?: \S+){4}$/;
// One line: `/` and a skill's name, then arguments one space apart. What the
// arguments mean is the skill's; this reader knows no skill.
const SCHEDULE_PROMPT = /^\/[a-z][a-z0-9-]*(?: \S+)*$/;
// A model id as the application's model menu spells it. Which ids exist is the
// application's to say: it refuses an unknown one when the task is registered.
const SCHEDULE_MODEL = /^[a-z0-9][a-z0-9.-]*$/;
/** The model of a Claude entry that names none (docs/decisions/0271). */
export const SCHEDULE_MODEL_DEFAULT = "claude-opus-5-6";
const SCHEDULE_STALE_AFTER_HOURS = 48;
// The name the application shows: one line, so no control or line-separator
// character, and nothing blank around it.
const SCHEDULE_TITLE = /^(?!\s)[^\p{Cc}\p{Zl}\p{Zp}]*(?<!\s)$/u;
const SCHEDULE_TITLE_LENGTH = 80;

// What an entry leaves out once every layer is laid: a Claude run's model, and
// the title, which is its first account's name and holds no number.
const withDefaults = (schedules) => {
  for (const [id, entry] of Object.entries(schedules.entries)) {
    // A Codex entry has its own model menu, so it keeps the application's default.
    if (entry.runtime !== "codex") entry.model ??= SCHEDULE_MODEL_DEFAULT;
    entry.title ??= schedules.taskPrefix + id;
  }
  return schedules;
};

/**
 * `schedules` laid over `base` (the defaults, unless a caller hands another):
 * the task prefix, and the entries id by id.
 */
export function schedulesOf(given, base = HARNESS_CONFIG_DEFAULTS.schedules) {
  const schedules = structuredClone(base);
  if (given === undefined) return withDefaults(schedules);
  if (!isPlainObject(given)) fail("schedules must be an object");
  expectKeys(given, Object.keys(HARNESS_CONFIG_DEFAULTS.schedules), "schedules.");
  if ("taskPrefix" in given) {
    const taskPrefix = string(given.taskPrefix, "schedules.taskPrefix");
    if (!SCHEDULE_TASK_PREFIX.test(taskPrefix)) {
      fail(
        `schedules.taskPrefix must match /^[a-z][a-z0-9-]*-$/ (a task is named <taskPrefix><id>), got ${JSON.stringify(taskPrefix)}`,
      );
    }
    schedules.taskPrefix = taskPrefix;
  }
  if ("entries" in given) {
    if (!isPlainObject(given.entries)) {
      fail(
        "schedules.entries must be an object of <id>: { prompt?, cron?, staleAfterHours?, model?, runtime?, title? } or null",
      );
    }
    for (const [id, entry] of Object.entries(given.entries)) {
      const at = `schedules.entries.${id}`;
      if (!SCHEDULE_ID.test(id)) {
        fail(`${at}: an id must match /^[a-z][a-z0-9-]*$/ (a task is named <taskPrefix><id>)`);
      }
      if (entry === null) {
        delete schedules.entries[id];
        continue;
      }
      if (!isPlainObject(entry)) {
        fail(
          `${at} must be an object { prompt?, cron?, staleAfterHours?, model?, runtime?, title? } or null`,
        );
      }
      expectKeys(
        entry,
        ["prompt", "cron", "staleAfterHours", "model", "runtime", "title"],
        `${at}.`,
      );
      // Own entries only: `constructor` is a well-formed id and no entry.
      const resolved = Object.hasOwn(schedules.entries, id)
        ? schedules.entries[id]
        : { staleAfterHours: SCHEDULE_STALE_AFTER_HOURS };
      if ("runtime" in entry) {
        if (entry.runtime !== "claude" && entry.runtime !== "codex") {
          fail(`${at}.runtime must be claude or codex`);
        }
        if (entry.runtime !== (resolved.runtime ?? "claude")) delete resolved.model;
        resolved.runtime = entry.runtime;
      }
      if (entry.prompt === false) {
        resolved.prompt = false;
      } else if ("prompt" in entry) {
        const prompt = string(entry.prompt, `${at}.prompt`);
        if (!SCHEDULE_PROMPT.test(prompt)) {
          fail(
            `${at}.prompt must be one line — "/" and a skill's name, then its arguments one space apart, no surrounding whitespace — got ${JSON.stringify(prompt)}`,
          );
        }
        resolved.prompt = prompt;
      }
      if ("cron" in entry) {
        const cron = string(entry.cron, `${at}.cron`);
        if (!SCHEDULE_CRON.test(cron)) {
          fail(`${at}.cron must be five fields one space apart, got ${JSON.stringify(cron)}`);
        }
        resolved.cron = cron;
      } else if (resolved.cron === undefined) {
        fail(`${at}.cron is required — the defaults hold no entry of that id to take it from`);
      }
      if ("staleAfterHours" in entry) {
        resolved.staleAfterHours = positiveInteger(entry.staleAfterHours, `${at}.staleAfterHours`);
      }
      if ("model" in entry) {
        const model = string(entry.model, `${at}.model`);
        if (!SCHEDULE_MODEL.test(model)) {
          fail(
            `${at}.model must be a model id as the application's model menu spells it (/^[a-z0-9][a-z0-9.-]*$/), got ${JSON.stringify(model)}`,
          );
        }
        if (resolved.runtime === "codex" && /^claude(?:-|$)/.test(model)) {
          fail(`${at}.model cannot be a Claude model for codex`);
        }
        resolved.model = model;
      }
      if ("title" in entry) {
        const title = string(entry.title, `${at}.title`);
        if (!SCHEDULE_TITLE.test(title) || [...title].length > SCHEDULE_TITLE_LENGTH) {
          fail(
            `${at}.title must be one line of 1 to ${SCHEDULE_TITLE_LENGTH} characters with no control character and no surrounding whitespace, got ${JSON.stringify(title)}`,
          );
        }
        resolved.title = title;
      }
      schedules.entries[id] = {
        prompt: resolved.prompt ?? `/${id}`,
        cron: resolved.cron,
        staleAfterHours: resolved.staleAfterHours,
        ...(resolved.runtime === undefined ? {} : { runtime: resolved.runtime }),
        ...(resolved.model === undefined ? {} : { model: resolved.model }),
        ...(resolved.title === undefined ? {} : { title: resolved.title }),
      };
    }
  }
  return withDefaults(schedules);
}

// A further Claude account shares the definition unless the numbered name
// belongs to another definition in this checkout (ADR-0271).
export function taskOwnerFor({ taskPrefix, entries }) {
  const names = new Map(Object.keys(entries).map((id) => [taskPrefix + id, id]));
  return ({ runtime, name }) => {
    if (typeof name !== "string" || names.has(name)) return names.get(name);
    const further = /^(.+)-(?:[2-9]|[1-9]\d+)$/.exec(name);
    return runtime === "claude" && further ? names.get(further[1]) : undefined;
  };
}

/** `watch` laid over its defaults: the quiet notice's threshold and command. */
function watchOf(given) {
  const watch = structuredClone(HARNESS_CONFIG_DEFAULTS.watch);
  if (given === undefined) return watch;
  if (!isPlainObject(given)) fail("watch must be an object");
  expectKeys(given, Object.keys(HARNESS_CONFIG_DEFAULTS.watch), "watch.");
  if (given.quietNotice === undefined) return watch;
  const notice = given.quietNotice;
  if (!isPlainObject(notice)) fail("watch.quietNotice must be an object");
  expectKeys(notice, Object.keys(HARNESS_CONFIG_DEFAULTS.watch.quietNotice), "watch.quietNotice.");
  if ("afterMinutes" in notice) {
    const minutes = notice.afterMinutes;
    if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes <= 0) {
      fail(
        `watch.quietNotice.afterMinutes must be a number above 0, got ${JSON.stringify(minutes)}`,
      );
    }
    watch.quietNotice.afterMinutes = minutes;
  }
  if ("command" in notice && notice.command !== null) {
    const command = notice.command;
    if (
      !Array.isArray(command) ||
      command.length === 0 ||
      !command.every((word) => typeof word === "string" && word.length > 0)
    ) {
      fail(
        `watch.quietNotice.command must be null or a non-empty list of non-empty strings (the program, then its arguments — no shell reads it), got ${JSON.stringify(command)}`,
      );
    }
    watch.quietNotice.command = [...command];
  }
  return watch;
}

/** A key that names a repository: null (the default) or one `owner/repo`. */
function repositoryOf(given, at = "repository") {
  if (given === undefined || given === null) return null;
  const repository = string(given, at);
  if (!isRepository(repository)) {
    fail(`${at} must be "<owner>/<repo>", got ${JSON.stringify(repository)}`);
  }
  return repository;
}

/** `errorReader` laid over its defaults: the repository a reader's patch goes to. */
function errorReaderOf(given) {
  if (given === undefined) return structuredClone(HARNESS_CONFIG_DEFAULTS.errorReader);
  if (!isPlainObject(given)) fail("errorReader must be an object");
  expectKeys(given, Object.keys(HARNESS_CONFIG_DEFAULTS.errorReader), "errorReader.");
  return { repository: repositoryOf(given.repository, "errorReader.repository") };
}

// GitHub's own limit on the length of a label's name.
const LABEL_MAX = 50;

/** `filing` laid over its defaults: the label that takes a bug of the application. */
function filingOf(given) {
  if (given === undefined) return structuredClone(HARNESS_CONFIG_DEFAULTS.filing);
  if (!isPlainObject(given)) fail("filing must be an object");
  expectKeys(given, Object.keys(HARNESS_CONFIG_DEFAULTS.filing), "filing.");
  if (given.bugLabel === undefined || given.bugLabel === null) return { bugLabel: null };
  const bugLabel = string(given.bugLabel, "filing.bugLabel");
  // `gh` splits a list of labels at a comma.
  if (bugLabel.length > LABEL_MAX || bugLabel !== bugLabel.trim() || /[\p{Cc},]/u.test(bugLabel)) {
    fail(
      `filing.bugLabel must be null or the name of a label: one line of at most ${LABEL_MAX} characters, with no comma and no space at either end, got ${JSON.stringify(bugLabel)}`,
    );
  }
  return { bugLabel };
}

const WORKFLOW_FILE = /^[^/\s]+\.ya?ml$/;

/** `mainReds` laid over its defaults: the workflows whose failures are not filed. */
function mainRedsOf(given) {
  const mainReds = structuredClone(HARNESS_CONFIG_DEFAULTS.mainReds);
  if (given === undefined) return mainReds;
  if (!isPlainObject(given)) fail("mainReds must be an object");
  expectKeys(given, Object.keys(HARNESS_CONFIG_DEFAULTS.mainReds), "mainReds.");
  if ("unfiledWorkflows" in given) {
    const at = "mainReds.unfiledWorkflows";
    mainReds.unfiledWorkflows = stringList(given.unfiledWorkflows, at);
    for (const file of mainReds.unfiledWorkflows) {
      // A path would match no run, and the failure would be filed in public.
      if (!WORKFLOW_FILE.test(file)) {
        fail(
          `${at} must hold names of workflow files, such as "ci.yml", got ${JSON.stringify(file)}`,
        );
      }
    }
  }
  return mainReds;
}

/** `ledger` laid over its defaults: the repositories a `done` line's pull request may be in. */
function ledgerOf(given) {
  const ledger = structuredClone(HARNESS_CONFIG_DEFAULTS.ledger);
  if (given === undefined) return ledger;
  if (!isPlainObject(given)) fail("ledger must be an object");
  expectKeys(given, Object.keys(HARNESS_CONFIG_DEFAULTS.ledger), "ledger.");
  if ("pullRequestRepositories" in given) {
    const at = "ledger.pullRequestRepositories";
    const repositories = stringList(given.pullRequestRepositories, at);
    const seen = new Set();
    for (const repository of repositories) {
      if (!isRepository(repository)) {
        fail(`${at} must list "<owner>/<repo>" names, got ${JSON.stringify(repository)}`);
      }
      if (seen.has(repository)) fail(`${at} lists ${JSON.stringify(repository)} twice`);
      seen.add(repository);
    }
    ledger.pullRequestRepositories = repositories;
  }
  return ledger;
}

/** `formatters` validated row by row; a catch-all row only at the end. */
function formattersOf(given) {
  if (given === undefined) return structuredClone(HARNESS_CONFIG_DEFAULTS.formatters);
  if (!Array.isArray(given) || given.length === 0) {
    fail("formatters must be a non-empty list of { extensions?, command }");
  }
  const taken = new Set();
  return given.map((row, index) => {
    const at = `formatters[${index}]`;
    if (!isPlainObject(row)) fail(`${at} must be an object { extensions?, command }`);
    expectKeys(row, ["extensions", "command"], `${at}.`);
    const command = string(row.command, `${at}.command`);
    if (row.extensions === undefined) {
      if (index !== given.length - 1) {
        fail(
          `${at} has no extensions, so it takes every file and the rows after it never run; put it last`,
        );
      }
      return { command };
    }
    const extensions = stringList(row.extensions, `${at}.extensions`);
    if (extensions.length === 0) {
      fail(
        `${at}.extensions must name at least one extension (omit it for the row that takes every other file)`,
      );
    }
    for (const extension of extensions) {
      if (!EXTENSION.test(extension)) {
        fail(
          `${at}.extensions must be lower-case extensions without the dot, got ${JSON.stringify(extension)}`,
        );
      }
      // The first row wins, so a later row naming the same extension would
      // never see it — the same silence the catch-all rule refuses.
      if (taken.has(extension)) {
        fail(
          `${at}.extensions names ${JSON.stringify(extension)}, which an earlier row already takes, so this row would never see it`,
        );
      }
      taken.add(extension);
    }
    return { extensions, command };
  });
}

/** Validate a `default` export against the defaults' shape and lay it over them. */
export function resolveHarnessConfig(config) {
  if (!isPlainObject(config)) {
    fail(`the default export must be an object, got ${JSON.stringify(config)}`);
  }
  expectKeys(config, Object.keys(HARNESS_CONFIG_DEFAULTS), "");
  const agentViews = structuredClone(HARNESS_CONFIG_DEFAULTS.agentViews);
  if (config.agentViews !== undefined) {
    if (!isPlainObject(config.agentViews)) fail("agentViews must be an object");
    expectKeys(config.agentViews, Object.keys(HARNESS_CONFIG_DEFAULTS.agentViews), "agentViews.");
    const given = config.agentViews;
    if ("agentsMdByteBudget" in given) {
      agentViews.agentsMdByteBudget = positiveInteger(
        given.agentsMdByteBudget,
        "agentViews.agentsMdByteBudget",
      );
    }
    if ("agentsMdPointers" in given) {
      agentViews.agentsMdPointers = stringList(
        given.agentsMdPointers,
        "agentViews.agentsMdPointers",
      );
    }
  }
  const launcher =
    config.launcher === undefined
      ? HARNESS_CONFIG_DEFAULTS.launcher
      : string(config.launcher, "launcher", { empty: true });
  const stopGate = stopGateOf(config.stopGate);
  const formatters = formattersOf(config.formatters);
  const worktree = worktreeOf(config.worktree);
  const repository = repositoryOf(config.repository);
  const learning = learningOf(config.learning);
  const schedules = schedulesOf(config.schedules);
  const watch = watchOf(config.watch);
  const errorReader = errorReaderOf(config.errorReader);
  const filing = filingOf(config.filing);
  const ledger = ledgerOf(config.ledger);
  const mainReds = mainRedsOf(config.mainReds);
  return {
    agentViews,
    launcher,
    stopGate,
    formatters,
    worktree,
    repository,
    learning,
    schedules,
    watch,
    errorReader,
    filing,
    ledger,
    mainReds,
  };
}

/**
 * The resolved config of the repository at `root`: the defaults when it has
 * no `harness.config.mjs`, else the file's `default` export laid over them.
 * Async because the file is a module (a consumer may compute a value), so the
 * callers — `mw-sync-agents`, the hooks and the bins —
 * `await` it at top level.
 */
export async function loadHarnessConfig(root) {
  const path = join(root, HARNESS_CONFIG_FILE);
  if (!existsSync(path)) return structuredClone(HARNESS_CONFIG_DEFAULTS);
  let module;
  try {
    module = await import(pathToFileURL(path).href);
  } catch (error) {
    // A bare specifier the file imports: it is read before any install, where
    // no package can resolve, so the file itself must stay dependency-free.
    if (error?.code === "ERR_MODULE_NOT_FOUND" && /Cannot find package/.test(error.message)) {
      throw new Error(
        `${HARNESS_CONFIG_FILE} cannot have dependencies — it is read before the install ` +
          `that would provide them, so import nothing but node: built-ins there: ${error.message}`,
        { cause: error },
      );
    }
    throw new Error(`${HARNESS_CONFIG_FILE}: ${error.message}`, { cause: error });
  }
  if (!("default" in module)) fail("the file has no default export");
  return resolveHarnessConfig(module.default);
}
