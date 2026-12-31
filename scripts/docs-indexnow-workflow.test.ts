import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { DOCS_INDEXNOW_KEY_VARIABLE } from "./docs-indexnow.ts";

// The docs host's IndexNow key is a secret the release hands to ONE step: the
// one that runs the notification script, through that step's `env`. A second
// reader — another step, a job-level or workflow-level `env`, a command line
// the value is expanded into, a reusable workflow handed every secret — would
// widen who holds the key without any job going red, and a step that lost the
// variable would leave every release dark and green. Read through the YAML
// parser over every workflow and composite action, never by line.

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const RELEASE_WORKFLOW = ".github/workflows/deploy-prod.yml";
const JOB = "docs-indexnow";
const COMMAND = "node scripts/docs-indexnow.ts notify --origin https://matchwire.dev";
const SECRET = "MW_DOCS_INDEXNOW_KEY";
const EXPRESSION = `\${{ secrets.${SECRET} }}`;
/** The one place the secret is read: the notify step's own `env`. */
const HOME = [RELEASE_WORKFLOW, "jobs", JOB, "steps", "<notify>", "env", SECRET].join(" > ");
// The keys the job and its notify step never carry: an `if` or a
// `continue-on-error` would let a release end green without the run, a
// `shell` or `defaults` would choose what interprets the command. A key
// outside these lists is read in review. The job's `if` is held, to the
// letter, by scripts/deploy-ee-args.test.mjs with the conditions of the other
// jobs of the release, so it is not read here.
const FORBIDDEN_JOB_KEYS = ["continue-on-error", "defaults"];
const FORBIDDEN_NOTIFY_STEP_KEYS = ["continue-on-error", "if", "shell"];

type Documents = Record<string, unknown>;

/** Every workflow and action definition under `.github/`, by repository path. */
function walk(): Documents {
  const documents: Documents = {};
  const visit = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (/\.ya?ml$/.test(entry.name))
        documents[relative(REPO_ROOT, path)] = parseYaml(readFileSync(path, "utf8"));
    }
  };
  visit(join(REPO_ROOT, ".github", "workflows"));
  visit(join(REPO_ROOT, ".github", "actions"));
  return documents;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Whether a scalar can reach the secret: by its name — in any case, as
 * GitHub resolves a secret's name without regard to it — or by taking the
 * whole `secrets` context. `secrets.X` names one secret; anything else done
 * with the context (`toJSON(secrets)`, `secrets[...]`) can carry them all.
 * Where an expression ends is not parsed — a `}}` inside a string literal
 * would end it early — so a scalar that holds any expression is searched
 * whole.
 */
function reaches(text: string): boolean {
  if (text.toUpperCase().includes(SECRET)) return true;
  return text.includes("${{") && /\bsecrets\b(?!\.[A-Za-z_][A-Za-z0-9_]*)/i.test(text);
}

/** Where the secret can be read, as ` > `-joined paths; the notify step is named by its command, not its position. */
function readers(documents: Documents): string[] {
  const found: string[] = [];
  const visit = (node: unknown, path: string[]) => {
    if (typeof node === "string") {
      if (reaches(node)) found.push(path.join(" > "));
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((item, index) => {
        const notify = isRecord(item) && item.run === COMMAND && path.at(-1) === "steps";
        visit(item, [...path, notify ? "<notify>" : String(index)]);
      });
      return;
    }
    if (!isRecord(node)) return;
    for (const [key, value] of Object.entries(node)) {
      // `secrets: inherit` hands a called workflow every secret.
      if (key === "secrets" && value === "inherit") found.push([...path, key].join(" > "));
      visit(value, [...path, key]);
    }
  };
  for (const [file, document] of Object.entries(documents)) visit(document, [file]);
  return found.sort();
}

function notifySteps(documents: Documents): Record<string, unknown>[] {
  const workflow = documents[RELEASE_WORKFLOW];
  const jobs = isRecord(workflow) && isRecord(workflow.jobs) ? workflow.jobs : {};
  const job = jobs[JOB];
  const steps = isRecord(job) && Array.isArray(job.steps) ? job.steps : [];
  return steps.filter(isRecord).filter((step) => step.run === COMMAND);
}

/** What is wrong with these documents; empty for a tree in shape. */
function problems(documents: Documents): string[] {
  const wrong: string[] = [];
  const workflow = documents[RELEASE_WORKFLOW];
  const jobs = isRecord(workflow) && isRecord(workflow.jobs) ? workflow.jobs : {};
  const job = isRecord(jobs[JOB]) ? jobs[JOB] : {};
  if (isRecord(workflow) && "defaults" in workflow) wrong.push("the workflow carries defaults");
  for (const key of FORBIDDEN_JOB_KEYS) if (key in job) wrong.push(`the job carries ${key}`);
  const steps = notifySteps(documents);
  if (steps.length !== 1) wrong.push(`${steps.length} steps run the notify command`);
  for (const step of steps) {
    const env = isRecord(step.env) ? step.env : {};
    if (env[SECRET] !== EXPRESSION) wrong.push("the notify step is not handed the secret");
    for (const key of FORBIDDEN_NOTIFY_STEP_KEYS)
      if (key in step) wrong.push(`the notify step carries ${key}`);
  }
  for (const reader of readers(documents)) if (reader !== HOME) wrong.push(`read at ${reader}`);
  // Every `run` in the job is free of the secrets context: a value expanded
  // into a command line is in the process list and the shell's trace.
  const all = Array.isArray(job.steps) ? job.steps.filter(isRecord) : [];
  for (const step of all)
    if (typeof step.run === "string" && /secrets\s*[.[]/i.test(step.run))
      wrong.push("a run line of the job expands a secret");
  return wrong;
}

test("the script and the workflow name the same variable", () => {
  assert.equal(DOCS_INDEXNOW_KEY_VARIABLE, SECRET);
});

test("the walk covers the release workflow, every other workflow and the composite actions", () => {
  const files = Object.keys(walk());
  assert.ok(files.includes(RELEASE_WORKFLOW), files.join("\n"));
  assert.ok(files.includes(".github/actions/setup/action.yml"), files.join("\n"));
  const onDisk = readdirSync(join(REPO_ROOT, ".github", "workflows")).filter((name) =>
    /\.ya?ml$/.test(name),
  );
  assert.ok(onDisk.length >= 20, String(onDisk.length));
  for (const name of onDisk) assert.ok(files.includes(`.github/workflows/${name}`), name);
  for (const document of Object.values(walk())) assert.ok(isRecord(document));
});

test("the key secret is read in one place: the env of the step that runs the notify command", () => {
  const documents = walk();
  assert.deepEqual(readers(documents), [HOME]);
  assert.deepEqual(problems(documents), []);
  const [step] = notifySteps(documents) as [Record<string, unknown>];
  assert.deepEqual(Object.keys(step.env as object).sort(), ["GITHUB_TOKEN", SECRET]);
});

/** The real tree with one edit to the release workflow's notify job. */
function planted(edit: (job: Record<string, unknown>, workflow: Record<string, unknown>) => void) {
  const documents = structuredClone(walk());
  const workflow = documents[RELEASE_WORKFLOW] as Record<string, unknown>;
  edit((workflow.jobs as Record<string, Record<string, unknown>>)[JOB] ?? {}, workflow);
  return documents;
}
const stepsOf = (job: Record<string, unknown>) => job.steps as Record<string, unknown>[];
const notifyOf = (job: Record<string, unknown>) =>
  stepsOf(job).find((step) => step.run === COMMAND) as Record<string, unknown>;

test("each way the secret could reach a second reader, or miss its one reader, is a problem", () => {
  const cases: [string, Documents, RegExp][] = [
    [
      "the job's own env holds it, for every step",
      planted((job) => {
        job.env = { [SECRET]: EXPRESSION };
      }),
      /^read at .* > docs-indexnow > env > MW_DOCS_INDEXNOW_KEY$/,
    ],
    [
      "the workflow's env holds it, for every job",
      planted((_job, workflow) => {
        workflow.env = { ANOTHER_NAME: EXPRESSION };
      }),
      /^read at \.github\/workflows\/deploy-prod\.yml > env > ANOTHER_NAME$/,
    ],
    [
      "the command line expands it",
      planted((job) => {
        notifyOf(job).run = `MW_DOCS_INDEXNOW_KEY=${EXPRESSION} ${COMMAND}`;
      }),
      /^0 steps run the notify command$/,
    ],
    [
      "a step indexes the secrets context",
      planted((job) => {
        stepsOf(job).push({ run: "true", env: { ONE: "${{ secrets[matrix.name] }}" } });
      }),
      /^read at .* > env > ONE$/,
    ],
    [
      "a called workflow inherits every secret",
      planted((_job, workflow) => {
        (workflow.jobs as Record<string, unknown>).other = { uses: "./x.yml", secrets: "inherit" };
      }),
      /^read at .* > other > secrets$/,
    ],
    [
      "the notify step is no longer handed it",
      planted((job) => {
        delete (notifyOf(job).env as Record<string, unknown>)[SECRET];
      }),
      /^the notify step is not handed the secret$/,
    ],
    [
      "the notify step is handed another secret under its name",
      planted((job) => {
        (notifyOf(job).env as Record<string, unknown>)[SECRET] = "${{ secrets.OTHER }}";
      }),
      /^the notify step is not handed the secret$/,
    ],
    [
      "the notify step is conditional",
      planted((job) => {
        notifyOf(job).if = "always()";
      }),
      /^the notify step carries if$/,
    ],
    [
      "the notify step may fail without failing the job",
      planted((job) => {
        notifyOf(job)["continue-on-error"] = true;
      }),
      /^the notify step carries continue-on-error$/,
    ],
    [
      "the notify step chooses its own shell",
      planted((job) => {
        notifyOf(job).shell = 'bash -xc "env; source {0}"';
      }),
      /^the notify step carries shell$/,
    ],
    [
      "the job may fail without failing the release run",
      planted((job) => {
        job["continue-on-error"] = true;
      }),
      /^the job carries continue-on-error$/,
    ],
    [
      "the job chooses a shell for its steps",
      planted((job) => {
        job.defaults = { run: { shell: "bash -x {0}" } };
      }),
      /^the job carries defaults$/,
    ],
    [
      "the workflow chooses a shell for every step",
      planted((_job, workflow) => {
        workflow.defaults = { run: { shell: "bash -x {0}" } };
      }),
      /^the workflow carries defaults$/,
    ],
    [
      "an expression hides the context behind a closing brace in a string",
      planted((job) => {
        (stepsOf(job)[0] as Record<string, unknown>).env = {
          K: "${{ format('}}{0}', toJSON(secrets)) }}",
        };
      }),
      /^read at .* > steps > 0 > env > K$/,
    ],
    [
      "another step is handed it under another case of its name",
      planted((job) => {
        (stepsOf(job)[0] as Record<string, unknown>).env = {
          K: "${{ secrets.mw_docs_indexnow_key }}",
        };
      }),
      /^read at .* > steps > 0 > env > K$/,
    ],
    [
      "a step takes the whole context under another case",
      planted((job) => {
        stepsOf(job).push({ run: "true", env: { ALL: "${{ toJSON(SECRETS) }}" } });
      }),
      /^read at .* > env > ALL$/,
    ],
    [
      "a run line of the job expands another secret",
      planted((job) => {
        stepsOf(job).push({ run: 'curl -H "x: ${{ secrets.OTHER }}" https://example.test' });
      }),
      /^a run line of the job expands a secret$/,
    ],
  ];
  for (const [label, documents, expected] of cases) {
    const wrong = problems(documents);
    assert.ok(
      wrong.some((problem) => expected.test(problem)),
      `${label}: ${JSON.stringify(wrong)}`,
    );
  }
});
