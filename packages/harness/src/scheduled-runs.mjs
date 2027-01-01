#!/usr/bin/env node
// Whether the runs a repository expects on a schedule are still starting
// (docs/decisions/0271). A scheduled run is registered on one machine, and a
// machine that has stopped cannot say so. So the run leaves a mark where CI
// can read it, and CI turns red when the mark grows old.
//
// `record <id>` is the mark: the skill a definition's prompt starts runs it
// first — a skill written for one definition under its own name, a skill
// that may run under any definition under the name the prompt hands it as
// `--scheduled-run <id>` — and it
// writes the instant into the repository variable `MW_SCHEDULED_RUNS`, a JSON
// object of `<id>: <ISO-8601 UTC instant>`. Only the id it was given changes.
// The clock is read here and is no argument, so a record is always of now.
// The read and the write are two requests: two runs recording different ids
// in the same second can lose one of the two marks, and the loser's next run
// writes it again.
//
// `judge` is the reading: the variable's value arrives in the environment (a
// workflow's `vars`), the definitions come from the config's `schedules`, and
// GitHub is not asked anything. An id with no mark, or a mark older than its
// `staleAfterHours`, is red. A value that cannot be read is refused, never
// judged: exit 0 green, 1 red, 2 refused — `renovate-liveness.mjs`'s codes,
// because the same workflow runs both.
//
// The lane that runs `judge` can stop too, and then nothing turns red. `record`
// therefore looks back once: after its write it reads that workflow's newest
// successful run and says one line when there is none inside three days. The
// line changes no exit code — the mark was written. When the machine and the
// lane stop together nobody says anything; ADR-0271 leaves that gap open.
// It looks back the same way at `main-reds.yml`, which files the failures on
// `main` and cannot file the failure that keeps it from filing (ADR-0262). A
// repository without that workflow gets no line about it.
//
// `plan` is the third reading, and the only one of a machine. A registration
// lives in the Claude desktop application, which keeps one set of tasks per
// account and starts only the open account's. Its task tools reach that one
// account. So the command reads everything itself and takes no input: the
// definitions, the main checkout, the account the application has open (it
// tells every session, in two environment values), the file the application
// keeps per account and organization, and the folder the session was opened
// in. It prints one line per definition, one `retired` line per task whose
// definition is gone, then one `step` per call that makes the open account
// equal the definitions — the tool and its exact arguments — and one line per
// other account, named by the first eight characters of its two identifiers.
// `reconcile-schedules` carries the steps out and asks
// nobody: the maintainer typing that command is the agreement (ADR-0271).
// The command writes nothing: exit 0 nothing to do, 1 steps or a definition
// this session cannot register, 2 an account, a file or a config it cannot
// read. Another account is shown and never counted, because nothing here
// reaches it.
//
// `node:` built-ins and two siblings only: the workflow's own run has no
// install.
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { loadHarnessConfig, taskOwnerFor } from "./harness-config.mjs";
import { repoRoot } from "./repo-root.mjs";

export const VARIABLE = "MW_SCHEDULED_RUNS";
/** The workflow that runs `judge`, by the file name every repository gives it. */
export const LANE_WORKFLOW = "renovate-liveness.yml";
/** The workflow that files the failures on `main`, by the file name every repository gives it. */
export const FILING_WORKFLOW = "main-reds.yml";
/** Both run daily; three days is two missed runs and a late start. */
export const LANE_STALE_HOURS = 72;
/** How far ahead of this clock a mark may be: two machines' clocks, not a forgery bound. */
export const CLOCK_SKEW_MS = 5 * 60_000;
export const EXIT = Object.freeze({ green: 0, red: 1, refused: 2 });

const HOUR_MS = 3_600_000;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
const USAGE = [
  "usage: [REPO=<owner>/<repo>] pnpm exec mw-scheduled-runs record <id>   # writes now into the repository variable",
  `       ${VARIABLE}=<the variable's value> pnpm exec mw-scheduled-runs judge   # 0 green, 1 red, 2 refused`,
  "       pnpm exec mw-scheduled-runs plan   # 0 nothing to do, 1 steps to carry out, 2 unreadable; writes nothing",
  "  <id> is an entry of the config's schedules.entries; the clock is read here, never accepted",
  "  plan takes no input: it reads the open Claude account from the session's environment",
  "  and this machine's Claude task files of every account",
].join("\n");

/** A value this command will not judge or overwrite. */
class Refused extends Error {}

const isPlainObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const hours = (ms) => (ms / HOUR_MS).toFixed(1);
/** The first word of a prompt: `/` and the skill it starts. */
const skillOf = (prompt) => prompt.split(/\s/, 1)[0];

/** The variable's value as an object of marks; an unset or blank variable holds none. */
export function parseMarks(raw) {
  if (raw === undefined || raw === null || raw.trim() === "") return {};
  let marks;
  try {
    marks = JSON.parse(raw);
  } catch (error) {
    throw new Refused(`${VARIABLE} is not JSON — ${error.message}`);
  }
  if (!isPlainObject(marks)) {
    throw new Refused(`${VARIABLE} is not a JSON object of <id>: <instant>`);
  }
  return marks;
}

/** One mark as epoch milliseconds, or a refusal naming the id. */
function instantOf(id, value, now) {
  if (typeof value !== "string" || !INSTANT.test(value) || Number.isNaN(Date.parse(value))) {
    throw new Refused(
      `${VARIABLE}.${id} is not an ISO-8601 UTC instant, got ${JSON.stringify(value)}`,
    );
  }
  const at = Date.parse(value);
  if (at - now > CLOCK_SKEW_MS) {
    throw new Refused(`${VARIABLE}.${id} is in the future (${value})`);
  }
  return at;
}

/**
 * The verdict over the config's entries. Marks of ids the config does not
 * define are counted and not read: an entry removed from the config leaves
 * its last mark behind, and that is no error.
 *
 * @param {{raw: string | undefined, schedules: {taskPrefix: string, entries: Record<string, {prompt: string | false, staleAfterHours: number, title: string}>}, now: number}} input
 * @returns {{code: number, lines: string[]}}
 */
export function judge({ raw, schedules, now }) {
  const ids = Object.keys(schedules.entries).sort();
  if (ids.length === 0) {
    return { code: EXIT.green, lines: ["scheduled-runs: no scheduled run to judge"] };
  }
  const marks = parseMarks(raw);
  const lines = [];
  let code = EXIT.green;
  for (const id of ids) {
    const { prompt, staleAfterHours: limit, title } = schedules.entries[id];
    const skill = prompt === false ? undefined : skillOf(prompt).slice(1);
    // A definition named otherwise than its skill is recorded only when its prompt hands the name over.
    const named = skill === id ? "" : `does the prompt carry \`--scheduled-run ${id}\`, and `;
    const look =
      `Look at the scheduled task ${schedules.taskPrefix}${id}, shown as ${JSON.stringify(title)}, on the maintainer's machine (is it registered under the account that is open, is its application open), ` +
      (prompt === false
        ? `and check the local prompt configuration and \`record ${id}\`.`
        : `and at this repository's ${skill} skill (${named}does it still start with \`record ${id}\`).`);
    if (!Object.hasOwn(marks, id)) {
      code = EXIT.red;
      lines.push(`scheduled-runs: RED ${id} — no start is recorded in ${VARIABLE}. ${look}`);
      continue;
    }
    const at = instantOf(id, marks[id], now);
    const age = Math.max(0, now - at);
    if (age > limit * HOUR_MS) {
      code = EXIT.red;
      lines.push(
        `scheduled-runs: RED ${id} — last start ${marks[id]}, ${hours(age)} h ago (limit ${limit} h). ${look}`,
      );
    } else {
      lines.push(
        `scheduled-runs: ok ${id} — last start ${marks[id]}, ${hours(age)} h ago (limit ${limit} h)`,
      );
    }
  }
  const strangers = Object.keys(marks).filter((id) => !Object.hasOwn(schedules.entries, id));
  if (strangers.length > 0) {
    lines.push(
      `scheduled-runs: ${strangers.length} recorded id(s) the config does not define, not read`,
    );
  }
  return { code, lines };
}

/** One `gh api` call; never throws — the caller reads the status. */
function ghApi(args) {
  const run = spawnSync("gh", ["api", ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 16 * 1024 * 1024,
  });
  return {
    status: run.error ? 1 : run.status,
    stdout: run.stdout ?? "",
    stderr: run.error ? String(run.error.message) : (run.stderr ?? ""),
  };
}
const firstLine = (text) => text.split("\n").find(Boolean) ?? "no output";

/** The workflows `record` looks back at. */
const LANES = [
  { workflow: LANE_WORKFLOW, does: "reports a stopped scheduled run" },
  { workflow: FILING_WORKFLOW, does: "files the failures on main", optional: true },
];
const LANE_TAIL =
  "read its newest run: it is red, or the workflow is disabled, or its runner takes no jobs";

/** A lane's newest successful run: its instant, null when it has none, or why it could not be read. */
function laneNewest(api, repo, workflow) {
  const read = api([`repos/${repo}/actions/workflows/${workflow}/runs?status=success&per_page=1`]);
  const unread = (why) => ({
    absent: /HTTP 404/.test(why),
    unread: `scheduled-runs: could not read ${workflow}'s runs — ${why}`,
  });
  if (read.status !== 0) return unread(firstLine(read.stderr));
  let newest;
  try {
    newest = JSON.parse(read.stdout).workflow_runs?.[0];
  } catch (error) {
    return unread(error.message);
  }
  if (newest === undefined) return { at: null };
  const at = Date.parse(newest.updated_at ?? newest.created_at);
  if (Number.isNaN(at)) return unread("its newest successful run carries no time");
  return { at };
}

/** The one line about a lane, or null when it succeeded inside the limit. */
function laneLine(api, repo, now, { workflow, does, optional }) {
  const newest = laneNewest(api, repo, workflow);
  if (newest.unread !== undefined) return optional && newest.absent ? null : newest.unread;
  const { at } = newest;
  if (at === null) {
    return `scheduled-runs: ${workflow}, the lane that ${does}, has no successful run — ${LANE_TAIL}`;
  }
  if (now - at <= LANE_STALE_HOURS * HOUR_MS) return null;
  return `scheduled-runs: ${workflow}, the lane that ${does}, has had no successful run since ${new Date(at).toISOString()} (${hours(now - at)} h, limit ${LANE_STALE_HOURS} h) — ${LANE_TAIL}`;
}

/** `record <id>`: the mark, then the look back at the lanes. */
function record(id, { api, repo, schedules, now, out, err }) {
  if (!Object.hasOwn(schedules.entries, id)) {
    const known = Object.keys(schedules.entries).sort().join(", ") || "none";
    err(
      `scheduled-runs: ${id} is no entry of schedules.entries (known: ${known}); nothing written`,
    );
    return EXIT.refused;
  }
  const read = api([`repos/${repo}/actions/variables/${VARIABLE}`]);
  let marks = {};
  let exists = false;
  if (read.status === 0) {
    exists = true;
    try {
      marks = parseMarks(JSON.parse(read.stdout).value);
    } catch (error) {
      err(
        `scheduled-runs: ${error instanceof Refused ? error.message : `cannot read ${VARIABLE} — ${error.message}`}; nothing written. Repair or delete the variable by hand`,
      );
      return 1;
    }
  } else if (!/HTTP 404/.test(read.stderr)) {
    err(`scheduled-runs: cannot read ${VARIABLE} — ${firstLine(read.stderr)}; nothing written`);
    return 1;
  }
  const instant = new Date(now).toISOString();
  const value = JSON.stringify({ ...marks, [id]: instant });
  const write = exists
    ? api(["-X", "PATCH", `repos/${repo}/actions/variables/${VARIABLE}`, "-f", `value=${value}`])
    : api([
        "-X",
        "POST",
        `repos/${repo}/actions/variables`,
        "-f",
        `name=${VARIABLE}`,
        "-f",
        `value=${value}`,
      ]);
  if (write.status !== 0) {
    err(
      `scheduled-runs: cannot write ${VARIABLE} — ${firstLine(write.stderr)}. This start is not recorded, and the lane turns red once the last mark is too old`,
    );
    return 1;
  }
  out(`scheduled-runs: recorded ${id} at ${instant} in ${VARIABLE}`);
  for (const lane of LANES) {
    const line = laneLine(api, repo, now, lane);
    if (line !== null) out(line);
  }
  return 0;
}

const isString = (value) => typeof value === "string";
const trimFolder = (path) => path.replace(/\/+$/, "");
const sameFolder = (a, b) => isString(a) && isString(b) && trimFolder(a) === trimFolder(b);
/** Whether `path` lies under `root`: a worktree of that checkout, never the checkout itself. */
const underFolder = (path, root) =>
  isString(path) && isString(root) && trimFolder(path).startsWith(`${trimFolder(root)}/`);

/** Where the Claude desktop application keeps one task file per account and organization, on macOS. */
const STORES = ["Library", "Application Support", "Claude", "claude-code-sessions"];
/** The prompt folders, which every account on the machine shares. */
const TASK_FOLDERS = [".claude", "scheduled-tasks"];
// What the application hands a session: two identifiers and the session's own
// name. Each becomes a path segment, so nothing but these shapes is taken.
const IDENTIFIER = /^[0-9a-f][0-9a-f-]{7,63}$/i;
const SESSION = /^local_[0-9a-f-]{8,64}$/i;
const labelOf = (account, organization) => `${account.slice(0, 8)}/${organization.slice(0, 8)}`;

/**
 * The account the application has open, as it tells every session it starts
 * (`CLAUDE_CODE_ACCOUNT_UUID`, `CLAUDE_CODE_ORGANIZATION_UUID`), and that
 * session's own name. Null outside the application. Nothing is matched or
 * guessed: another session that adds a task a moment later changes no answer.
 *
 * @param {Record<string, string | undefined>} env
 * @returns {{account: string, organization: string, session: string | null} | null}
 */
export function openAccountOf(env) {
  const account = env.CLAUDE_CODE_ACCOUNT_UUID;
  const organization = env.CLAUDE_CODE_ORGANIZATION_UUID;
  if (!isString(account) || !IDENTIFIER.test(account)) return null;
  if (!isString(organization) || !IDENTIFIER.test(organization)) return null;
  const session = env.CLAUDE_CODE_HOST_SESSION_ID;
  return {
    account,
    organization,
    session: isString(session) && SESSION.test(session) ? session : null,
  };
}

const folderNames = (path) =>
  readdirSync(path, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

/** A task's prompt: the text after the frontmatter of its file in the shared folder, or null. */
function promptOf(shared, id) {
  if (/[\\/]/.test(id) || id === "." || id === "..") return null;
  try {
    const text = readFileSync(join(shared, id, "SKILL.md"), "utf8");
    return text.replace(/^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n)*/, "");
  } catch {
    return null;
  }
}

/**
 * The folder the application opened the session in, from the session's own
 * record beside the task file. A task keeps the folder of the session that
 * creates it, and the shell's working directory may have moved since. Null
 * when the record names two folders that differ, undefined when there is no
 * record to read.
 */
function sessionFolderOf(root, open) {
  if (open === null || open.session === null) return undefined;
  let record;
  try {
    const file = join(root, open.account, open.organization, `${open.session}.json`);
    record = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
  const folders = [record?.cwd, record?.originCwd].filter(isString);
  if (folders.length === 0) return undefined;
  return folders.every((folder) => sameFolder(folder, folders[0])) ? folders[0] : null;
}

/**
 * The scheduled tasks of every Claude account on this machine. The task tools
 * reach one account, the one that is open; this reads the file of each. A
 * store is `{label, tasks}` or `{label, reason}` when its file could not be
 * read as tasks, and the open account's carries `open: true` — with no task
 * when that account has no file yet. `unread` says why no store could be
 * looked for at all.
 *
 * @param {string} home
 * @param {string} [platform]
 * @param {ReturnType<typeof openAccountOf>} [open]
 * @returns {{stores: Array<{label: string, open?: true, tasks?: object[], reason?: string}>,
 *   folders: string[], sessionFolder?: string | null, unread?: string}}
 */
export function readAccountStores(home, platform = process.platform, open = null) {
  const root = join(home, ...STORES);
  const shared = join(home, ...TASK_FOLDERS);
  const unread = (what) => ({ stores: [], folders: [], unread: what });
  if (platform !== "darwin") return unread(`account stores: not read on ${platform}`);
  const stores = [];
  let accounts;
  let folders = [];
  try {
    accounts = folderNames(root);
  } catch (error) {
    return unread(`${root}: ${error.code}`);
  }
  try {
    folders = folderNames(shared);
  } catch (error) {
    if (error.code !== "ENOENT") return unread(`${shared}: ${error.code}`);
  }
  for (const account of accounts) {
    let organizations;
    try {
      organizations = folderNames(join(root, account));
    } catch (error) {
      stores.push({ label: `${account.slice(0, 8)}/*`, reason: `unreadable (${error.code})` });
      continue;
    }
    for (const organization of organizations) {
      const mark =
        open !== null && open.account === account && open.organization === organization
          ? { open: true }
          : {};
      const label = labelOf(account, organization);
      let tasks;
      try {
        const file = join(root, account, organization, "scheduled-tasks.json");
        tasks = JSON.parse(readFileSync(file, "utf8"))?.scheduledTasks;
      } catch (error) {
        // An account that never held a task has no file: no store, unless it is the open one.
        if (error.code === "ENOENT") {
          if (mark.open) stores.push({ label, ...mark, tasks: [] });
          continue;
        }
        const reason = error instanceof SyntaxError ? "not JSON" : `unreadable (${error.code})`;
        stores.push({ label, ...mark, reason });
        continue;
      }
      if (!Array.isArray(tasks) || !tasks.every((task) => isString(task?.id) && task.id)) {
        stores.push({ label, ...mark, reason: "no scheduledTasks array of tasks with an id" });
        continue;
      }
      stores.push({
        label,
        ...mark,
        tasks: tasks.map(({ id, cronExpression, enabled, cwd, model, displayName }) => ({
          id,
          cronExpression: isString(cronExpression) ? cronExpression : null,
          enabled: enabled !== false,
          cwd: isString(cwd) ? cwd : null,
          model: isString(model) && model !== "" ? model : null,
          // The name the application shows; with none it shows the id.
          title: isString(displayName) && displayName !== "" ? displayName : null,
          prompt: promptOf(shared, id),
        })),
      });
    }
  }
  const sessionFolder = sessionFolderOf(root, open);
  return { stores, folders, ...(sessionFolder === undefined ? {} : { sessionFolder }) };
}

/** A task's fields that differ from its definition's, as the update that makes them equal. */
function changesOf(task, entry) {
  const changes = {};
  if (task.cronExpression !== entry.cron) changes.cronExpression = entry.cron;
  if ((task.prompt ?? "").trim() !== entry.prompt) changes.prompt = entry.prompt;
  if (task.title !== entry.title) changes.title = entry.title;
  // The config gives every Claude entry a model; an entry handed without one accepts the task's.
  if (entry.model !== undefined && task.model !== entry.model) changes.model = entry.model;
  return changes;
}

const CREATE = "create_scheduled_task";
const UPDATE = "update_scheduled_task";
const DELETE = "delete_scheduled_task";

/**
 * What makes the open account's registrations of this repository equal the
 * definitions: the calls to make, each with its exact arguments, and one line
 * per definition, per retired task and per other account. It reads what it is
 * given and writes nothing.
 *
 * A task is a definition's when a definition owns its name (`<taskPrefix><id>`,
 * or that and `-<n>` for a further account) and its folder is the main
 * checkout. The same name in a folder under the main checkout was created
 * from a worktree and is deleted; in any other folder it is another
 * repository's, since the prefix is not unique on a machine, and is left out.
 *
 * A task in the main checkout whose name starts with the prefix and that no
 * definition owns belongs to a definition that was removed or renamed. It
 * would go on starting a skill that may be gone, so it is deleted. Its step
 * carries `definition: null`.
 *
 * Every deletion comes before the other steps: the application refuses a
 * creation whose title a listed task already has, a paused one included.
 *
 * @param {{schedules: {taskPrefix: string, entries: Record<string, object>},
 *   stores: Array<{label: string, open?: true, tasks?: object[], reason?: string}>,
 *   folders?: string[], mainCheckout: string, sessionFolder: string | null}} input
 * @returns {{lines: string[], steps: object[], unconverged: number}}
 */
export function plan({ schedules, stores, folders = [], mainCheckout, sessionFolder }) {
  const { taskPrefix, entries } = schedules;
  const owner = taskOwnerFor(schedules);
  const ownerOf = (task) => owner({ runtime: "claude", name: task.id });
  const ids = Object.keys(entries)
    .filter((id) => entries[id].runtime !== "codex")
    .sort();
  const open = stores.find((store) => store.open);
  if (open?.tasks === undefined) throw new Refused("the open account's tasks were not read");
  const lines = [];
  const steps = [];
  const deletions = [];
  let unconverged = 0;
  const taken = new Set([
    ...folders,
    ...stores.flatMap((store) => (store.tasks ?? []).map((task) => task.id)),
  ]);
  // The first name of the definition that no account's file and no prompt folder holds.
  const freeName = (id) => {
    for (let n = 1; ; n += 1) {
      const name = n === 1 ? taskPrefix + id : `${taskPrefix}${id}-${n}`;
      if (taken.has(name) || owner({ runtime: "claude", name }) !== id) continue;
      taken.add(name);
      return name;
    }
  };
  const rank = (name, id) =>
    name === taskPrefix + id ? 1 : Number(name.slice(taskPrefix.length + id.length + 1));
  const said = ({ cron, model, title }) =>
    [JSON.stringify(title), cron, ...(model === undefined ? [] : [model])].join(", ");

  for (const id of Object.keys(entries).sort()) {
    const entry = entries[id];
    if (entry.runtime === "codex") {
      lines.push(
        `definition ${id} — runs under Codex; this command neither reads nor changes Codex automations`,
      );
      continue;
    }
    if (entry.prompt === false) {
      unconverged += 1;
      lines.push(`definition ${id} — prompt unavailable, leaving all tasks unchanged`);
      continue;
    }
    const named = open.tasks.filter((task) => ownerOf(task) === id);
    const [kept, ...further] = named
      .filter((task) => sameFolder(task.cwd, mainCheckout))
      .map((task) => ({ task, changes: changesOf(task, entry) }))
      .sort(
        (a, b) =>
          Number(b.task.enabled) - Number(a.task.enabled) ||
          Object.keys(a.changes).length - Object.keys(b.changes).length ||
          rank(a.task.id, id) - rank(b.task.id, id),
      );
    if (kept === undefined && sameFolder(sessionFolder, mainCheckout)) {
      const taskId = freeName(id);
      lines.push(`definition ${id} — no task under the open account; create ${taskId}`);
      steps.push({
        definition: id,
        tool: CREATE,
        arguments: {
          taskId,
          title: entry.title,
          description: entry.title,
          prompt: entry.prompt,
          cronExpression: entry.cron,
          ...(entry.model === undefined ? {} : { model: entry.model }),
        },
      });
    } else if (kept === undefined) {
      unconverged += 1;
      lines.push(
        `definition ${id} — no task under the open account, and none is created: a task keeps the folder of the session that creates it, and this session's folder is ${sessionFolder ?? "not one folder"}, not the main checkout`,
      );
    } else {
      const changes = { ...kept.changes, ...(kept.task.enabled ? {} : { enabled: true }) };
      const fields = Object.keys(changes);
      if (fields.length === 0) {
        lines.push(`definition ${id} — ${kept.task.id} equals the definition (${said(entry)})`);
      } else {
        lines.push(`definition ${id} — ${kept.task.id} differs in ${fields.join(", ")}; update it`);
        steps.push({
          definition: id,
          tool: UPDATE,
          arguments: { taskId: kept.task.id, ...changes },
        });
      }
    }
    const remove = (task, why) => {
      lines.push(`definition ${id} — ${task.id} ${why}; delete it`);
      deletions.push({ definition: id, tool: DELETE, arguments: { taskId: task.id } });
    };
    for (const { task } of further) {
      remove(task, "is a second task of the definition under the open account");
    }
    for (const task of named) {
      if (underFolder(task.cwd, mainCheckout)) {
        remove(task, `was created in the worktree ${task.cwd}, not in the main checkout`);
      }
    }
  }

  for (const task of open.tasks) {
    if (ownerOf(task) !== undefined || !task.id.startsWith(taskPrefix)) continue;
    if (!sameFolder(task.cwd, mainCheckout)) continue;
    lines.push(`retired ${task.id} — no definition has this name any more; delete it`);
    deletions.push({ definition: null, tool: DELETE, arguments: { taskId: task.id } });
  }

  // Other accounts are shown and never counted: no tool here reaches them.
  for (const store of stores) {
    if (store === open) continue;
    if (store.tasks === undefined) {
      lines.push(`account ${store.label} — not read (${store.reason})`);
      continue;
    }
    if (store.tasks.length === 0) continue;
    const held = (id, equal) =>
      store.tasks.some(
        (task) =>
          ownerOf(task) === id &&
          task.enabled &&
          sameFolder(task.cwd, mainCheckout) &&
          (!equal || Object.keys(changesOf(task, entries[id])).length === 0),
      );
    const registered = ids.filter((id) => held(id, false));
    const equal = registered.filter((id) => held(id, true));
    lines.push(
      `account ${store.label} — ${registered.length} of ${ids.length} definition(s) registered` +
        (registered.length === 0 ? "" : `, ${equal.length} equal to the definition`),
    );
  }
  return { lines, steps: [...deletions, ...steps], unconverged };
}

/** `git worktree list`'s first entry: the checkout a registration is compared with, whatever worktree asks. */
function mainCheckoutOf(root) {
  const run = spawnSync("git", ["worktree", "list", "--porcelain"], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const first = (run.stdout ?? "").split("\n").find((line) => line.startsWith("worktree "));
  if (run.error || run.status !== 0 || first === undefined) {
    throw new Refused(`could not resolve the main checkout from \`git worktree list\` in ${root}`);
  }
  return first.slice("worktree ".length);
}

/** `plan`: the lines, then one `step` line per call to make; reads only. */
function planCommand({ schedules, env, root, mainCheckout, stores, out, err }) {
  const refuse = (why) => {
    err(`scheduled-runs: refused — ${why}`);
    return EXIT.refused;
  };
  const open = openAccountOf(env);
  if (open === null) {
    return refuse(
      "this session names no open Claude account (CLAUDE_CODE_ACCOUNT_UUID, CLAUDE_CODE_ORGANIZATION_UUID), so it is not inside the Claude desktop application and reaches no scheduled task",
    );
  }
  let checkout;
  try {
    checkout = mainCheckout();
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    return refuse(error.message);
  }
  const read = stores(open);
  if (read.unread !== undefined) return refuse(read.unread);
  const label = labelOf(open.account, open.organization);
  const mine = read.stores.find((store) => store.open);
  if (mine === undefined) {
    return refuse(`the open account ${label} has no folder where the application keeps its tasks`);
  }
  if (mine.tasks === undefined) {
    return refuse(`the open account ${label}'s task file is ${mine.reason}`);
  }
  // No record of the session: the folder the command runs in stands for it.
  const sessionFolder = "sessionFolder" in read ? read.sessionFolder : root;
  const { lines, steps, unconverged } = plan({
    schedules,
    stores: read.stores,
    folders: read.folders,
    mainCheckout: checkout,
    sessionFolder,
  });
  out(`scheduled-runs: main checkout ${checkout}`);
  out(`scheduled-runs: open account ${label}, session folder ${sessionFolder ?? "not one folder"}`);
  for (const line of lines) out(line);
  for (const step of steps) out(`step ${JSON.stringify(step)}`);
  out(
    steps.length === 0 && unconverged === 0
      ? "scheduled-runs: the open account equals the definitions"
      : `scheduled-runs: ${steps.length} step(s) to carry out, ${unconverged} definition(s) this session cannot register`,
  );
  return steps.length === 0 && unconverged === 0 ? EXIT.green : EXIT.red;
}

/**
 * @param {string[]} argv
 * @param {{api?: (args: string[]) => {status: number, stdout: string, stderr: string}, now?: number,
 *   env?: Record<string, string | undefined>, root?: string, mainCheckout?: () => string,
 *   stores?: (open: ReturnType<typeof openAccountOf>) => ReturnType<typeof readAccountStores>,
 *   out?: (line: string) => void, err?: (line: string) => void}} [seams]
 * @returns {Promise<number>} The exit code.
 */
export async function main(argv, seams = {}) {
  const {
    api = ghApi,
    now = Date.now(),
    env = process.env,
    root = repoRoot(),
    mainCheckout = () => mainCheckoutOf(root),
    stores = (open) => readAccountStores(homedir(), process.platform, open),
    out = (line) => console.log(line),
    err = (line) => console.error(line),
  } = seams;
  const [command, ...rest] = argv;
  const isJudge = command === "judge" && rest.length === 0;
  const isRecord = command === "record" && rest.length === 1 && rest[0] !== "";
  const isPlan = command === "plan" && rest.length === 0;
  if (!isJudge && !isRecord && !isPlan) {
    err(USAGE);
    return EXIT.refused;
  }
  let config;
  try {
    config = await loadHarnessConfig(root);
  } catch (error) {
    // A config nobody can read is no verdict about a run.
    err(`scheduled-runs: refused — ${error.message}`);
    return EXIT.refused;
  }
  if (isJudge) {
    try {
      const { code, lines } = judge({ raw: env[VARIABLE], schedules: config.schedules, now });
      for (const line of lines) out(line);
      return code;
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      err(`scheduled-runs: refused — ${error.message}`);
      return EXIT.refused;
    }
  }
  if (isPlan) {
    return planCommand({ schedules: config.schedules, env, root, mainCheckout, stores, out, err });
  }
  // `REPO`/`GH_REPO`, then the consumer's config; with none, gh fills its own
  // placeholder from the checkout it is run in.
  const repo = env.REPO || env.GH_REPO || config.repository || "{owner}/{repo}";
  return record(rest[0], { api, repo, schedules: config.schedules, now, out, err });
}

// Run only as a command: the bin shim's symlinked argv[1] and a direct path
// both pass, and an import by a suite runs nothing.
if (
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  process.exitCode = await main(process.argv.slice(2));
}
