import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// A job that boots its own ParadeDB service container throws that database
// away when it ends, so the lanes a pull request waits on switch its
// durability off right after checkout (`.github/actions/ephemeral-db`,
// ADR-0056). Nothing goes red when a lane loses that step — it only gets
// slower — and nothing goes red when a new lane is written without it. So
// every such job in every workflow is in exactly one of two places: it calls
// the action right after checkout, unconditionally, or it is named
// below with the reason it keeps the defaults. Read through the YAML parser,
// by job key, by the service's image and by `uses:` — never by step name or
// position in the file.
const WORKFLOWS_DIR = ".github/workflows";
const ACTION_DIR = ".github/actions/ephemeral-db";
const ACTION_USES = `./${ACTION_DIR}`;
// Any registry prefix or tag: the repository name is what a pull compels.
const DATABASE_IMAGE = "paradedb/paradedb";
const CHECKOUT = "actions/checkout@";

// Keys that let the step end green without having switched anything.
const SILENCING_KEYS = ["if", "continue-on-error"];

// The jobs that switch durability off: the lanes whose database work a pull
// request waits on. Written out so that a walk which finds nothing, or finds
// fewer, is red rather than vacuously green.
const DISPOSABLE = ["ci.yml#db-int", "ci.yml#vrt", "e2e.yml#e2e", "e2e.yml#fixed-quality"];

// The jobs that keep the server's defaults, each with its reason: none of
// them is a suite a pull request's push waits on. A job leaves this list only
// by calling the action.
const KEPT_DURABLE = new Map([
  ["deploy-prod.yml#rc-verify", "the release gate judges the candidate on the server's defaults"],
  ["eval.yml#retrieval-live", "the live evaluation tier: scheduled or dispatched"],
  ["harness-tests.yml#quality-actor", "a scheduled or dispatched quality run, on no push"],
  ["harness-tests.yml#quality-daily-ui", "a scheduled or dispatched quality run, on no push"],
  ["harness-tests.yml#quality-diagnosis", "a scheduled or dispatched quality run, on no push"],
]);

function readWorkflows() {
  const docs = new Map();
  for (const file of readdirSync(join(REPO_ROOT, WORKFLOWS_DIR)).sort()) {
    if (!file.endsWith(".yml") && !file.endsWith(".yaml")) continue;
    docs.set(file, parseYaml(readFileSync(join(REPO_ROOT, WORKFLOWS_DIR, file), "utf8")));
  }
  return docs;
}

/** Keys of `job`'s service containers that run the database image. */
function databaseServices(job) {
  return Object.entries(job?.services ?? {})
    .filter(([, service]) => String(service?.image ?? "").includes(DATABASE_IMAGE))
    .map(([key]) => key);
}

/** The jobs that own a database, the ones that switch it off, and every disagreement. */
function survey(docs, kept = KEPT_DURABLE) {
  const found = [];
  const owners = [];
  const disposable = [];
  for (const [file, doc] of docs) {
    for (const [name, job] of Object.entries(doc?.jobs ?? {})) {
      const id = `${file}#${name}`;
      const steps = job?.steps ?? [];
      const calls = steps.filter((step) => step?.uses === ACTION_USES);
      const services = databaseServices(job);
      if (services.length === 0) {
        if (calls.length > 0) found.push(`${id}: calls the action without a database service`);
        continue;
      }
      owners.push(id);
      if (calls.length === 0) {
        if (!kept.has(id)) found.push(`${id}: neither calls the action nor is listed as kept`);
        continue;
      }
      disposable.push(id);
      if (kept.has(id)) found.push(`${id}: calls the action and is listed as kept`);
      if (calls.length > 1) found.push(`${id}: calls the action ${calls.length} times`);
      const [call] = calls;
      const earlier = steps.slice(0, steps.indexOf(call));
      if (earlier.length === 0) {
        found.push(`${id}: calls the action before any checkout`);
      } else if (earlier.some((step) => !String(step?.uses ?? "").startsWith(CHECKOUT))) {
        found.push(`${id}: a step other than checkout runs before the action`);
      }
      for (const key of SILENCING_KEYS) {
        if (call[key] !== undefined) found.push(`${id}: the action step carries \`${key}\``);
      }
      const container = call.with?.container;
      const expected = services.map((key) => `\${{ job.services.${key}.id }}`);
      if (services.length !== 1) {
        found.push(`${id}: ${services.length} database services [${services}], not exactly one`);
      } else if (container !== expected[0]) {
        found.push(`${id}: the action is handed ${JSON.stringify(container)}, not ${expected[0]}`);
      }
    }
  }
  for (const id of kept.keys()) {
    if (!owners.includes(id)) found.push(`${id}: listed as kept but owns no database service`);
  }
  for (const [id, reason] of kept) {
    if (typeof reason !== "string" || reason.trim() === "") found.push(`${id}: kept for no reason`);
  }
  return { found, owners: owners.sort(), disposable: disposable.sort() };
}

/** A fresh parse with `mutate` applied — the planted copies never touch the files. */
function planted(mutate, kept = KEPT_DURABLE) {
  const docs = readWorkflows();
  mutate(Object.fromEntries([...docs].map(([file, doc]) => [file, doc.jobs])), docs);
  return survey(docs, kept).found;
}

function actionStep(job) {
  return job.steps.find((step) => step.uses === ACTION_USES);
}

test("every job that owns a database switches it off or is listed as kept", () => {
  const { found, owners, disposable } = survey(readWorkflows());
  assert.deepEqual(found, []);
  assert.deepEqual(disposable, DISPOSABLE);
  assert.deepEqual(owners, [...DISPOSABLE, ...KEPT_DURABLE.keys()].sort());
});

test("an action step that can end green without switching anything is red", () => {
  const conditional = planted((jobs) => {
    actionStep(jobs["e2e.yml"].e2e).if = "github.event_name == 'pull_request'";
  });
  assert.deepEqual(conditional, ["e2e.yml#e2e: the action step carries `if`"]);
  const forgiven = planted((jobs) => {
    actionStep(jobs["ci.yml"].vrt)["continue-on-error"] = true;
  });
  assert.deepEqual(forgiven, ["ci.yml#vrt: the action step carries `continue-on-error`"]);
});

test("an action step with anything but checkout before it is red", () => {
  const behindAction = planted((jobs) => {
    const lane = jobs["e2e.yml"].e2e;
    lane.steps.splice(lane.steps.indexOf(actionStep(lane)), 0, { uses: "./.github/actions/setup" });
  });
  assert.deepEqual(behindAction, [
    "e2e.yml#e2e: a step other than checkout runs before the action",
  ]);
});

test("an action step with no checkout before it is red", () => {
  const found = planted((jobs) => {
    const lane = jobs["ci.yml"]["db-int"];
    const call = actionStep(lane);
    lane.steps = [call, ...lane.steps.filter((step) => step !== call)];
  });
  assert.deepEqual(found, ["ci.yml#db-int: calls the action before any checkout"]);
});

test("a new job that owns a database and is in neither place is red", () => {
  const otherRegistry = planted((jobs) => {
    const services = { db: { image: "ghcr.io/paradedb/paradedb:0.24.1-pg16" } };
    jobs["e2e.yml"]["another-lane"] = { services, steps: [{ run: "pnpm test" }] };
  });
  assert.deepEqual(otherRegistry, [
    "e2e.yml#another-lane: neither calls the action nor is listed as kept",
  ]);
});

test("a kept name the tree does not have, and a kept job that calls the action, are red", () => {
  const absent = planted(
    () => {},
    new Map([...KEPT_DURABLE, ["ci.yml#db-int-gone", "it left the workflow"]]),
  );
  assert.deepEqual(absent, ["ci.yml#db-int-gone: listed as kept but owns no database service"]);
  const both = planted(
    () => {},
    new Map([...KEPT_DURABLE, ["ci.yml#db-int", "it is on both sides"]]),
  );
  assert.deepEqual(both, ["ci.yml#db-int: calls the action and is listed as kept"]);
  const unexplained = planted(
    (jobs) => {
      const lane = jobs["e2e.yml"]["fixed-quality"];
      lane.steps = lane.steps.filter((step) => step.uses !== ACTION_USES);
    },
    new Map([...KEPT_DURABLE, ["e2e.yml#fixed-quality", " "]]),
  );
  assert.deepEqual(unexplained, ["e2e.yml#fixed-quality: kept for no reason"]);
});

test("an action handed anything but its own job's database container is red", () => {
  const literal = planted((jobs) => {
    actionStep(jobs["ci.yml"]["db-int"]).with.container = "db";
  });
  assert.deepEqual(literal, [
    'ci.yml#db-int: the action is handed "db", not ${{ job.services.db.id }}',
  ]);
  const elsewhere = planted((jobs) => {
    jobs["ci.yml"].check.steps.unshift({
      uses: ACTION_USES,
      with: { container: "${{ job.services.db.id }}" },
    });
  });
  assert.deepEqual(elsewhere, ["ci.yml#check: calls the action without a database service"]);
  const twice = planted((jobs) => {
    const lane = jobs["ci.yml"]["db-int"];
    lane.steps.splice(1, 0, { ...actionStep(lane) });
  });
  assert.deepEqual(twice, ["ci.yml#db-int: calls the action 2 times"]);
});
