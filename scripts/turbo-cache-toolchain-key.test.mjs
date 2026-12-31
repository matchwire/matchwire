import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// A turbo task's hash holds neither the Node nor the pnpm that ran it, and
// `mise.toml` pins Node to a major, so the patch a job runs moves with no file
// changing. The setup action therefore keeps a `.turbo` entry to the versions
// that saved it: every key and every fallback of its two turbo cache steps
// carries a value a step asks of the running tools (ADR-0062). Each half can
// drift without any job going red — a fallback that drops the value restores
// another version's results and the job stays green by replaying them. The same
// keys carry `own` before the OS, which keeps out the entries saved while turbo's
// remote cache was on (ADR-0062).
//   - the action is read through the YAML parser: the value sits right after
//     the OS in every key and fallback, closed by a separator, and the step
//     that produces it runs before both cache steps whenever either can run —
//     under the one condition both open with, so a job that asks for no turbo
//     cache never depends on it. Those two
//     are the only steps of any workflow or composite action whose path has
//     `.turbo` as a segment, whatever action they use;
//   - that step's `run` is run, not read, against a `node` and a `pnpm` that
//     answer only their version, and the keys the action would write are
//     compared the way the cache compares them — by prefix.
const WORKFLOWS_DIR = ".github/workflows";
const ACTIONS_DIR = ".github/actions";
const SETUP_ACTION = `${ACTIONS_DIR}/setup/action.yml`;
const TURBO_PATH = ".turbo";
const OS = "${{ runner.os }}";
const SHA = "${{ github.sha }}";
const OWN_PREFIX = "${{ inputs.turbo-cache-key }}";
const PLAIN_PREFIX = "turbo";
const OWN = "own";
const ASKED = "inputs.turbo-cache-key != ''";
const OUTPUT = /^\$\{\{ steps\.([A-Za-z_][\w-]*)\.outputs\.([A-Za-z_][\w-]*) \}\}$/;

function readYaml(path) {
  return parseYaml(readFileSync(join(REPO_ROOT, path), "utf8"));
}

const readAction = () => readYaml(SETUP_ACTION);
const actionOf = (step) => String(step?.uses ?? "").split("@")[0];
const lines = (block) =>
  [block ?? ""]
    .flat()
    .flatMap((each) => String(each).split("\n"))
    .map((line) => line.trim())
    .filter(Boolean);
/** True for a step whose `with.path` has turbo's cache directory as a segment, under any action. */
const carriesTurbo = (step) =>
  lines(step?.with?.path).some((path) => path.split("/").includes(TURBO_PATH));
const turboSteps = (steps) => steps.filter(carriesTurbo);

/** Every step outside the setup action that carries turbo's cache, as where it is. */
function turboStepsElsewhere(read = readYaml) {
  const found = [];
  for (const file of readdirSync(join(REPO_ROOT, WORKFLOWS_DIR)).sort()) {
    if (!/\.ya?ml$/.test(file)) continue;
    const path = `${WORKFLOWS_DIR}/${file}`;
    for (const [job, body] of Object.entries(read(path)?.jobs ?? {})) {
      for (const step of body?.steps ?? []) if (carriesTurbo(step)) found.push(`${path}: ${job}`);
    }
  }
  const entries = readdirSync(join(REPO_ROOT, ACTIONS_DIR), { recursive: true }).sort();
  for (const entry of entries) {
    const path = `${ACTIONS_DIR}/${entry}`;
    if (!/(^|\/)action\.ya?ml$/.test(entry) || path === SETUP_ACTION) continue;
    for (const step of read(path)?.runs?.steps ?? []) if (carriesTurbo(step)) found.push(path);
  }
  return found;
}

/** The one step whose output every turbo key names, or why there is none. */
function versionSource(steps) {
  const named = new Set();
  for (const step of turboSteps(steps)) {
    for (const text of [step.with?.key, ...lines(step.with?.["restore-keys"])]) {
      for (const match of String(text).matchAll(/\$\{\{ steps\.[^}]*\}\}/g)) named.add(match[0]);
    }
  }
  if (named.size !== 1) return { found: `the turbo keys name ${named.size} step outputs, not one` };
  const expression = [...named][0];
  const match = OUTPUT.exec(expression);
  if (!match) return { found: `unreadable step output ${expression}` };
  const at = steps.findIndex((step) => step?.id === match[1]);
  if (at < 0) return { found: `no step has the id \`${match[1]}\`` };
  return { expression, at, output: match[2], step: steps[at] };
}

function violations(action) {
  const steps = action?.runs?.steps ?? [];
  const found = [];
  const turbo = turboSteps(steps);
  if (turbo.length !== 2) found.push(`${turbo.length} turbo cache steps, not two`);
  const source = versionSource(steps);
  if (source.found) return [...found, source.found];
  if (typeof source.step.run !== "string") found.push("the versions step runs nothing");
  if (String(source.step.if).trim() !== ASKED) {
    found.push(`the versions step runs on \`if: ${source.step.if}\``);
  }
  if (source.step["continue-on-error"] !== undefined) found.push("the versions step is forgiven");
  for (const step of turbo) {
    const name = step.name ?? actionOf(step);
    if (steps.indexOf(step) < source.at) found.push(`${name}: runs before the versions step`);
    if (!String(step.if).trim().startsWith(`${ASKED} && `)) {
      found.push(`${name}: can run where the versions step does not (\`if: ${step.if}\`)`);
    }
    const scoped = (prefix) => `${prefix}-${OWN}-${OS}-${source.expression}-`;
    const key = String(step.with?.key);
    if (key !== `${scoped(OWN_PREFIX)}${SHA}`) found.push(`${name}: key is ${key}`);
    const fallbacks = lines(step.with?.["restore-keys"]);
    const expected = [scoped(OWN_PREFIX), scoped(PLAIN_PREFIX)];
    if (JSON.stringify(fallbacks) !== JSON.stringify(expected)) {
      found.push(`${name}: restore-keys are ${JSON.stringify(fallbacks)}`);
    }
  }
  return found;
}

/** A fresh parse with `mutate` applied — the planted copies never touch a file. */
function planted(mutate) {
  const action = readAction();
  mutate(action.runs.steps, turboSteps(action.runs.steps));
  return violations(action);
}

// One `node` and one `pnpm` for the whole file, each doing what the case hands
// it in its environment: the directory is the only entry on the step's PATH.
const TOOLS = mkdtempSync(join(tmpdir(), "mw-turbo-toolchain-key-"));
after(() => rmSync(TOOLS, { recursive: true, force: true }));
for (const tool of ["node", "pnpm"]) {
  writeFileSync(join(TOOLS, tool), `#!/bin/sh\neval "$ANSWER_${tool.toUpperCase()}"\n`);
  chmodSync(join(TOOLS, tool), 0o755);
}

/** Run the versions step's `run` as the runner would, against tools that only answer a version. */
function resolveVersions({ node, pnpm, tbls = "1.94.4" }) {
  const source = versionSource(readAction().runs.steps);
  assert.equal(source.found, undefined);
  assert.equal(source.step.shell, "bash");
  const checkout = mkdtempSync(join(TOOLS, "checkout-"));
  // The checkout the step runs in: a `mise.toml` with other pins than the tools answer.
  writeFileSync(
    join(checkout, "mise.toml"),
    `[tools]\nnode = "1"\npnpm = "1.0.0"\ntbls = "${tbls}"\n`,
  );
  const output = join(checkout, "github-output");
  writeFileSync(output, "");
  const result = spawnSync(
    "/bin/bash",
    ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", source.step.run],
    {
      cwd: checkout,
      env: { PATH: TOOLS, GITHUB_OUTPUT: output, ANSWER_NODE: node, ANSWER_PNPM: pnpm },
      encoding: "utf8",
    },
  );
  const written = lines(readFileSync(output, "utf8"));
  const value = written.length === 1 && written[0].startsWith(`${source.output}=`);
  return {
    status: result.status,
    stdout: result.stdout,
    versions: value ? written[0].slice(source.output.length + 1) : undefined,
    written,
    expression: source.expression,
  };
}

const answers = (node, pnpm) => ({ node: `echo ${node}`, pnpm: `echo ${pnpm}` });

/** What the action writes for a job: its key, and the prefixes the cache falls back to. */
function keysOf(step, { prefix, versions, sha, expression }) {
  const render = (text) =>
    String(text)
      .replaceAll(OWN_PREFIX, prefix)
      .replaceAll(OS, "Linux")
      .replaceAll(expression, versions)
      .replaceAll(SHA, sha);
  const rendered = [step.with.key, ...lines(step.with["restore-keys"])].map(render);
  for (const each of rendered) assert.ok(!each.includes("${{"), `unrendered expression in ${each}`);
  return { key: rendered[0], fallbacks: rendered.slice(1) };
}

/** True when a job holding `reader`'s keys restores an entry saved under `savedKey`. */
const restores = (reader, savedKey) =>
  reader.key === savedKey || reader.fallbacks.some((prefix) => savedKey.startsWith(prefix));

test("every turbo cache key and fallback carries the running versions right after the OS", () => {
  assert.deepEqual(violations(readAction()), []);
});

test("no workflow and no other action carries turbo's cache past the setup action", () => {
  assert.deepEqual(turboStepsElsewhere(), []);
  // The walk reaches a job's steps and another action's, and sees the cache
  // under any action and in the spellings a path takes.
  const ci = `${WORKFLOWS_DIR}/ci.yml`;
  const other = readdirSync(join(REPO_ROOT, ACTIONS_DIR), { recursive: true })
    .map((entry) => `${ACTIONS_DIR}/${entry}`)
    .find((path) => /\/action\.ya?ml$/.test(path) && path !== SETUP_ACTION);
  assert.ok(other, "no composite action beside the setup action");
  const parsed = new Map();
  const withStep = (target, step) => (path) => {
    if (path !== target && !parsed.has(path)) parsed.set(path, readYaml(path));
    if (path !== target) return parsed.get(path);
    const doc = readYaml(path);
    (doc.runs ?? Object.values(doc.jobs)[0]).steps.push(step);
    return doc;
  };
  const spellings = [
    ".turbo/cache",
    "apps/web/.turbo",
    "${{ github.workspace }}/.turbo",
    "node_modules\n.turbo\n",
    ["dist", ".turbo"],
  ];
  for (const path of spellings) {
    for (const uses of ["actions/cache@v5", "actions/cache/save@v5", "useblacksmith/cache@v1"]) {
      const step = { uses, with: { path, key: "turbo-any" } };
      for (const [target, where] of [
        [ci, `${ci}: `],
        [other, other],
      ]) {
        const found = turboStepsElsewhere(withStep(target, step));
        assert.equal(found.length, 1, JSON.stringify({ path, uses, target }));
        assert.ok(found[0].startsWith(where), found[0]);
      }
    }
  }
  const beside = { uses: "actions/cache@v5", with: { path: ".turbo-other\nnode_modules/.cache" } };
  assert.deepEqual(turboStepsElsewhere(withStep(ci, beside)), []);
});

test("a key or a fallback without the versions, and a versions step that runs late or under another condition, are red", () => {
  const source = versionSource(readAction().runs.steps).expression;
  const bare = (text) => String(text).replace(`${source}-`, "");
  const onePlainFallback = planted((_steps, turbo) => {
    const [own, plain] = lines(turbo[0].with["restore-keys"]);
    turbo[0].with["restore-keys"] = `${own}\n${bare(plain)}\n`;
  });
  assert.equal(onePlainFallback.length, 1, onePlainFallback.join("\n"));
  assert.match(onePlainFallback[0], /"turbo-own-\$\{\{ runner\.os \}\}-"\]$/);
  const extraFallback = planted((_steps, turbo) => {
    turbo[0].with["restore-keys"] += `turbo-${OS}-\n`;
  });
  assert.equal(extraFallback.length, 1, extraFallback.join("\n"));
  const looseKey = planted((_steps, turbo) => {
    turbo[0].with.key = bare(turbo[0].with.key);
  });
  assert.equal(looseKey.length, 1, looseKey.join("\n"));
  assert.match(
    looseKey[0],
    /: key is \$\{\{ inputs\.turbo-cache-key \}\}-own-\$\{\{ runner\.os \}\}-/,
  );
  const unclosed = planted((_steps, turbo) => {
    turbo[0].with["restore-keys"] = lines(turbo[0].with["restore-keys"])
      .map((line) => line.slice(0, -1))
      .join("\n");
  });
  assert.equal(unclosed.length, 1, unclosed.join("\n"));
  const beforeOs = planted((_steps, turbo) => {
    turbo[0].with.key = `${OWN_PREFIX}-${OWN}-${source}-${OS}-${SHA}`;
  });
  assert.equal(beforeOs.length, 1, beforeOs.join("\n"));
  const everywhere = planted((_steps, turbo) => {
    for (const step of turbo) {
      step.with.key = bare(step.with.key);
      step.with["restore-keys"] = lines(step.with["restore-keys"]).map(bare).join("\n");
    }
  });
  assert.deepEqual(everywhere, ["the turbo keys name 0 step outputs, not one"]);
  const late = planted((steps) => {
    const at = versionSource(steps).at;
    steps.push(...steps.splice(at, 1));
  });
  assert.equal(late.length, 2, late.join("\n"));
  for (const each of late) assert.match(each, /: runs before the versions step$/);
  const narrower = `${ASKED} && inputs.turbo-cache-save == 'true'`;
  const conditional = planted((steps) => {
    steps[versionSource(steps).at].if = narrower;
  });
  assert.deepEqual(conditional, [`the versions step runs on \`if: ${narrower}\``]);
  const either = planted((_steps, turbo) => {
    turbo[0].if = `${ASKED} || inputs.turbo-cache-save == 'true'`;
  });
  assert.equal(either.length, 1, either.join("\n"));
  assert.match(either[0], /: can run where the versions step does not /);
  const forgiven = planted((steps) => {
    steps[versionSource(steps).at]["continue-on-error"] = true;
  });
  assert.deepEqual(forgiven, ["the versions step is forgiven"]);
  const gone = planted((steps) => {
    steps.splice(versionSource(steps).at, 1);
  });
  assert.equal(gone.length, 1, gone.join("\n"));
  assert.match(gone[0], /^no step has the id /);
  const third = planted((steps, turbo) => {
    const cached = { ...turbo[1].with, key: `turbo-${OS}-${SHA}`, path: TURBO_PATH };
    steps.push({ ...turbo[1], with: cached });
  });
  assert.ok(third.includes("3 turbo cache steps, not two"), third.join("\n"));
});

test("the versions are the ones the tools answer, and move with either tool alone", () => {
  const base = resolveVersions(answers("v22.23.4", "11.25.0"));
  assert.equal(base.status, 0, base.stdout);
  assert.equal(base.versions, "node22.23.4-pnpm11.25.0");
  assert.deepEqual(resolveVersions(answers("v22.23.4", "11.25.0")).versions, base.versions);
  const nodePatch = resolveVersions(answers("v22.23.5", "11.25.0"));
  assert.equal(nodePatch.versions, "node22.23.5-pnpm11.25.0");
  const pnpmMinor = resolveVersions(answers("v22.23.4", "11.26.0"));
  assert.equal(pnpmMinor.versions, "node22.23.4-pnpm11.26.0");
  // Another tool's pin in `mise.toml` is not a version the cached tasks run under.
  const otherTool = resolveVersions({ ...answers("v22.23.4", "11.25.0"), tbls: "1.96.1" });
  assert.equal(otherTool.versions, base.versions);
});

test("a tool that answers no version stops the job instead of writing a key without one", () => {
  const unreadable = [
    { node: "exit 1", pnpm: "echo 11.25.0" },
    { node: "echo v22.23.4", pnpm: "exit 1" },
    { node: "true", pnpm: "echo 11.25.0" },
    { node: "echo v22.23.4", pnpm: "true" },
    { node: "echo v22.23.4", pnpm: "echo 'update available'; echo 11.25.0" },
    { node: "echo v22.23.4", pnpm: "echo '11.25.0 extra'" },
    { node: "echo 'not found'", pnpm: "echo 11.25.0" },
  ];
  for (const tools of unreadable) {
    const result = resolveVersions(tools);
    assert.notEqual(result.status, 0, JSON.stringify(tools));
    assert.deepEqual(result.written, [], JSON.stringify(tools));
  }
});

test("a job restores a turbo entry only from a job that ran the same Node and pnpm", () => {
  const sha = (letter) => letter.repeat(40);
  const ran = new Map();
  const job = (prefix, node, pnpm, commit, step) => {
    const tools = `${node} ${pnpm}`;
    if (!ran.has(tools)) ran.set(tools, resolveVersions(answers(node, pnpm)));
    const resolved = ran.get(tools);
    assert.equal(resolved.status, 0, resolved.stdout);
    return keysOf(step, { prefix, sha: sha(commit), ...resolved });
  };
  for (const step of turboSteps(readAction().runs.steps)) {
    const saved = job("turbo", "v22.23.4", "11.25.0", "a", step);
    assert.equal(saved.key, `turbo-own-Linux-node22.23.4-pnpm11.25.0-${sha("a")}`);
    const ownLane = job("turbo-check-backend", "v22.23.4", "11.25.0", "a", step);
    // The same versions: a later commit, a re-run and a lane with a prefix of its own all restore.
    assert.ok(restores(job("turbo", "v22.23.4", "11.25.0", "b", step), saved.key));
    assert.ok(restores(job("turbo", "v22.23.4", "11.25.0", "a", step), saved.key));
    assert.ok(restores(job("turbo-check-backend", "v22.23.4", "11.25.0", "b", step), saved.key));
    assert.ok(restores(job("turbo-check-backend", "v22.23.4", "11.25.0", "b", step), ownLane.key));
    // Another version of either tool restores nothing — a longer version that
    // starts with the same digits, and a pre-release of the same one, included.
    const others = [
      ["v22.23.5", "11.25.0"],
      ["v22.23.4", "11.26.0"],
      ["v22.23.4", "11.2"],
      ["v22.23.4", "11.25.0-rc.1"],
      ["v22.23.40", "11.25.0"],
      ["v22.23", "11.25.0"],
      ["v22.23.4-rc.1", "11.25.0"],
      ["v24.0.0", "11.25.0"],
    ];
    for (const [node, pnpm] of others) {
      for (const prefix of ["turbo", "turbo-check-backend"]) {
        for (const commit of ["a", "b"]) {
          const reader = job(prefix, node, pnpm, commit, step);
          for (const savedKey of [saved.key, ownLane.key]) {
            assert.ok(!restores(reader, savedKey), `${reader.key} restores ${savedKey}`);
          }
          // And the other way round: the entry this job saves is not one the first job reads.
          for (const first of [saved, ownLane]) {
            assert.ok(!restores(first, reader.key), `${first.key} restores ${reader.key}`);
          }
        }
      }
    }
  }
});
