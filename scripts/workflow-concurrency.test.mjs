import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path) => parseYaml(readFileSync(join(REPO_ROOT, path), "utf8"));

// What a workflow's `concurrency` does is judged by running it: every start
// the workflow declares becomes a run, two and three of them arrive in every
// order, and the groups decide which runs GitHub cancels. The properties come
// from the decisions (ADR-0189 for `ci.yml`, `e2e.yml`, `pr-title.yml` and `sast.yml`,
// ADR-0007 for `automerge.yml`), never from the workflow's own text, so an edit that keeps
// the behaviour passes and one that changes it is red whichever key it moved.

// An expression evaluated the way GitHub evaluates this shape: `&&` and `||`
// return an operand, and null, "" and 0 are falsy. Only the operators the
// workflows use are read, and only the context a run below carries; anything
// else, a function call or a context path the model does not hold, throws.
function evaluate(expression, context) {
  const value = (term) => {
    const text = term.trim();
    if (/^'[^']*'$/.test(text)) return text.slice(1, -1);
    if (text === "true" || text === "false") return text === "true";
    if (text.startsWith("!")) return !value(text.slice(1));
    if (!/^[a-z_.-]+$/.test(text)) throw new Error(`unread term: ${text}`);
    return text.split(".").reduce((scope, key) => {
      if (scope === null || typeof scope !== "object" || !(key in scope))
        throw new Error(`unread context: ${text}`);
      return scope[key];
    }, context);
  };
  const comparison = (text) => {
    const [, left, operator, right] = text.match(/^(.*?)(==|!=)(.*)$/) ?? [];
    if (operator === undefined) return value(text);
    const equal = (value(left) ?? "") === (value(right) ?? "");
    return operator === "==" ? equal : !equal;
  };
  const and = (text) => text.split("&&").reduce((kept, part) => kept && comparison(part), true);
  return expression.split("||").reduce((kept, part) => kept || and(part), false);
}
const interpolate = (text, context) =>
  String(text).replace(/\$\{\{(.*?)\}\}/g, (_, expression) =>
    String(evaluate(expression, context)),
  );
// A condition or a flag: a literal, or one expression with or without `${{ }}`.
function truth(field, context) {
  if (typeof field !== "string") return Boolean(field);
  const bare = field.trim().match(/^\$\{\{(.*)\}\}$/)?.[1] ?? field;
  return Boolean(evaluate(bare, context));
}

// The activities that put a new head on a pull request; any other activity
// starts a run on the head already there.
const HEAD_MOVING = new Set(["opened", "synchronize", "reopened"]);
const DEFAULT_ACTIVITIES = ["opened", "synchronize", "reopened"];
// Two pull requests, so a group two of them share is seen cutting across.
const PULLS = [1, 2];

// Every kind of start the workflow declares: one per pull request activity on
// each pull request, one per manual dispatch with its inputs at their defaults
// and one per input set. A `pull_request_target` run carries the base branch's
// ref, as GitHub gives it.
function startsOf(doc) {
  const on = doc?.on;
  const events =
    typeof on === "string"
      ? { [on]: null }
      : Array.isArray(on)
        ? Object.fromEntries(on.map((name) => [name, null]))
        : (on ?? {});
  const declared = Object.keys(events.workflow_dispatch?.inputs ?? {});
  const unset = Object.fromEntries(declared.map((name) => [name, null]));
  const starts = [];
  const add = (start) => starts.push({ inputs: unset, ...start });
  for (const [event, config] of Object.entries(events)) {
    if (event.startsWith("pull_request")) {
      const fallback = event === "pull_request_review" ? ["submitted"] : DEFAULT_ACTIVITIES;
      for (const pull of PULLS)
        for (const action of [config?.types ?? fallback].flat())
          add({
            event,
            action,
            pull,
            ref: event === "pull_request_target" ? "refs/heads/main" : `refs/pull/${pull}/merge`,
            moves: event !== "pull_request_review" && HEAD_MOVING.has(action),
          });
    } else if (event === "push") {
      const branch = config?.branches?.[0] ?? "main";
      add({ event, ref: `refs/heads/${branch}`, moves: true });
    } else if (event === "workflow_dispatch") {
      const defaults = Object.fromEntries(
        Object.entries(config?.inputs ?? {}).map(([name, input]) => [name, input.default ?? ""]),
      );
      add({ event, ref: "refs/heads/main", moves: false, inputs: defaults });
      for (const name of declared)
        add({
          event,
          ref: "refs/heads/main",
          moves: false,
          inputs: { ...defaults, [name]: "1" },
          set: name,
        });
    } else {
      add({ event, ref: "refs/heads/main", moves: false });
    }
  }
  return starts;
}

// Runs for one arrival order: each gets its own id, a pull request's head
// moves only with the activities that move it, and a push brings its commit.
function runsOf(doc, sequence) {
  const heads = new Map();
  return sequence.map((start, index) => {
    const line = start.pull ?? start.ref;
    const head = start.moves ? `sha-${index + 1}` : (heads.get(line) ?? `sha-0-${line}`);
    heads.set(line, head);
    const pull = start.pull !== undefined;
    const github = {
      workflow: doc.name ?? "workflow",
      event_name: start.event,
      ref: start.ref,
      sha: start.event === "pull_request_target" ? "sha-base" : head,
      run_id: index + 1,
      // Two forks can open pull requests from branches of one name.
      head_ref: pull ? "patch-1" : "",
      base_ref: pull ? "main" : "",
      event: pull
        ? { action: start.action ?? null, pull_request: { number: start.pull } }
        : { action: start.action ?? null },
    };
    return { index, start, head, context: { github, inputs: start.inputs } };
  });
}

// GitHub's queue, at the moment every run is still in flight: a group holds one
// running and one pending; an arrival replaces the pending one, and with
// `cancel-in-progress` true it cuts the running one too. A workflow's group
// and each job's group fold separately; a called workflow brings a group this
// cannot read, so it throws.
function cancellations(doc, runs) {
  const cut = [];
  const fold = (owner, concurrency, entities) => {
    if (concurrency === undefined) return;
    const queues = new Map();
    for (const entity of entities) {
      const { context } = entity.run;
      const group = interpolate(concurrency.group ?? concurrency, context);
      const cancelInProgress = truth(concurrency["cancel-in-progress"] ?? false, context);
      const queue = queues.get(group) ?? { running: null, pending: null };
      queues.set(group, queue);
      const cancel = (victim, phase) => cut.push({ owner, run: victim.run, by: entity.run, phase });
      if (queue.pending) cancel(queue.pending, "pending");
      queue.pending = null;
      if (queue.running === null) queue.running = entity;
      else if (cancelInProgress) {
        cancel(queue.running, "running");
        queue.running = entity;
      } else queue.pending = entity;
    }
  };
  fold(
    "workflow",
    doc.concurrency,
    runs.map((run) => ({ run })),
  );
  for (const [name, job] of Object.entries(doc.jobs ?? {})) {
    if (job && "uses" in job) throw new Error(`${name}: a called workflow's group is not read`);
    fold(
      name,
      job?.concurrency,
      runs.map((run) => ({ run })),
    );
  }
  return cut;
}

// Every arrival order of two and of three starts.
function* sequencesOf(starts) {
  for (const a of starts)
    for (const b of starts) {
      yield [a, b];
      for (const c of starts) yield [a, b, c];
    }
}
const label = (run) =>
  `#${run.index + 1} ${run.start.event}${run.start.action ? `.${run.start.action}` : ""}${run.start.pull ? ` on pull ${run.start.pull}` : ""}${run.start.set ? `+${run.start.set}` : ""}`;

// ADR-0189: the registered exceptions cancel a pull request's run on a head
// the next push replaced, and nothing else. A run on `main`, a manual run and
// a run on the pull request's latest head are never cut, by the workflow's
// group or by a job's.
function registeredException(path) {
  const doc = read(path);
  const starts = startsOf(doc);
  assert.ok(starts.length > 0, `${path}: no starts`);
  const wrong = [];
  for (const sequence of sequencesOf(starts)) {
    const runs = runsOf(doc, sequence);
    const cut = cancellations(doc, runs);
    for (const { owner, run, by } of cut) {
      const superseded =
        run.start.pull !== undefined && by.start.pull === run.start.pull && by.head !== run.head;
      if (!superseded)
        wrong.push(`${sequence.length}: ${label(run)} cut by ${label(by)} (${owner})`);
    }
    // …and the exception is used: a run on a replaced head is cut.
    for (const run of runs) {
      const replaced = runs.some(
        (later) =>
          later.index > run.index &&
          run.start.pull !== undefined &&
          later.start.pull === run.start.pull &&
          later.head !== run.head,
      );
      if (replaced && !cut.some((c) => c.owner === "workflow" && c.run === run))
        wrong.push(`${sequence.length}: ${label(run)} on a replaced head runs on`);
    }
  }
  assert.deepEqual([...new Set(wrong)], []);
}

test("ci.yml cuts only a pull request's run on a replaced head", () => {
  registeredException(".github/workflows/ci.yml");
});

test("e2e.yml cuts only a pull request's run on a replaced head", () => {
  registeredException(".github/workflows/e2e.yml");
});

// ADR-0007: one sweep in flight and at most one waiting. The run in flight is
// never cut, a third sweep replaces the one waiting, and the last sweep to
// arrive runs every step of its job, so the last green check is always
// followed by a sweep. The case is this repository's sweep: a called run
// carries its caller's starts and group, which the model cannot give, so the
// `workflow_call` start is left out, as in the pr-title.yml case. This
// repository's own run reads `caller-tree` as unset, and a step that runs
// when the input is set and is skipped with it unset in every start of this
// repository's own belongs to a called run alone.
const calledRunOnly = (step, contexts) =>
  contexts.every((context) => {
    const withInput = (value) => ({
      ...context,
      inputs: { ...context.inputs, "caller-tree": value },
    });
    return truth(step.if ?? true, withInput(true)) && !truth(step.if ?? true, withInput(null));
  });
test("automerge.yml never cuts the run in flight, folds the sweeps, and lets the last sweep run every step", () => {
  const doc = read(".github/workflows/automerge.yml");
  const starts = startsOf(doc)
    .filter((start) => start.event !== "workflow_call")
    .map((start) => ({ ...start, inputs: { ...start.inputs, "caller-tree": null } }));
  assert.ok(starts.length > 0, "no starts");
  const ownContexts = runsOf(doc, starts).map((run) => run.context);
  const wrong = [];
  for (const sequence of sequencesOf(starts)) {
    const runs = runsOf(doc, sequence);
    const cut = cancellations(doc, runs);
    for (const { owner, run, by, phase } of cut) {
      if (phase === "running") wrong.push(`${label(run)} in flight cut by ${label(by)} (${owner})`);
    }
    // Three sweeps fold: the one waiting is replaced by the next to arrive.
    if (runs.length === 3) {
      if (!cut.some((c) => c.owner === "workflow" && c.run === runs[1] && c.by === runs[2]))
        wrong.push(`${runs.map(label).join(", ")}: the waiting sweep is not replaced`);
    }
    const last = runs.at(-1);
    for (const [name, job] of Object.entries(doc.jobs ?? {})) {
      if (!truth(job.if ?? true, last.context)) wrong.push(`${label(last)} skips ${name}`);
      for (const [index, step] of (job.steps ?? []).entries())
        if (!calledRunOnly(step, ownContexts) && !truth(step.if ?? true, last.context))
          wrong.push(`${label(last)} skips ${name} step ${index}`);
    }
  }
  assert.deepEqual([...new Set(wrong)], []);
});

// The no-cancel rule itself: whatever order the starts arrive in, no run is cut.
function cutsNoRun(doc, starts) {
  assert.ok(starts.length > 0, "no starts");
  const wrong = [];
  for (const sequence of sequencesOf(starts)) {
    const runs = runsOf(doc, sequence);
    for (const { owner, run, by } of cancellations(doc, runs)) {
      const where = by.head === run.head ? "on the same head" : "on a replaced head";
      wrong.push(`${sequence.length}: ${label(run)} cut by ${label(by)} ${where} (${owner})`);
    }
  }
  assert.deepEqual([...new Set(wrong)], []);
}

// ADR-0189: `pr-title.yml` cuts no run. Renovate merges only when
// every row on the head reads green and a cancelled row does not, and the
// same head gets a second run whenever a body edit lands beside a push or
// after another body edit, so any group, whichever run it cuts, leaves a
// cancelled `commitlint` row that keeps the pull request open. A called run
// carries its caller's `pull_request` event, which the pull request starts
// already model, so the `workflow_call` start the model cannot give a caller's
// context is left out.
test("pr-title.yml cuts no run, in whatever order a pull request's activities arrive", () => {
  const doc = read(".github/workflows/pr-title.yml");
  const starts = startsOf(doc).filter((start) => start.event === "pull_request");
  assert.ok(
    starts.some((start) => !start.moves),
    "no activity that starts a run on the head already there",
  );
  cutsNoRun(doc, starts);
});

// ADR-0189: one head of a stack layer gets two `SAST` runs when its base moved
// in the same push, so a group would leave a cancelled `sast` row on it. No
// activity the workflow declares starts a run on a head already there, so each
// pull request start is also given once without a new head.
// `codeql.yml` runs on the same events, so the same holds for its row.
for (const file of ["sast.yml", "codeql.yml"]) {
  test(`${file} cuts no run, in whatever order its starts arrive`, () => {
    const doc = read(`.github/workflows/${file}`);
    const starts = startsOf(doc);
    const again = starts.filter((start) => start.pull).map((start) => ({ ...start, moves: false }));
    assert.ok(again.length > 0, "no pull request start");
    cutsNoRun(doc, [...starts, ...again]);
  });
}
