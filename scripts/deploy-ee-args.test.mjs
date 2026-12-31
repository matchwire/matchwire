import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, relative } from "node:path";
import process from "node:process";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { DockerfileParser } from "dockerfile-ast";
import { parse as parseYaml } from "yaml";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path) => readFileSync(join(REPO_ROOT, path), "utf8");

const DOCKERFILES = {
  web: "docker/Dockerfile",
  backend: "apps/backend/Dockerfile",
};

/** The two build arguments and their one consumer line, as the Dockerfiles must spell them. */
const VERSION_ARG = "MW_EE_VERSION";
const TOKEN_ARG = "MW_EE_REGISTRY_TOKEN";
const NPMRC_SCOPE_LINE = "'@matchwire:registry=https://npm.pkg.github.com'";
const NPMRC_AUTH_LINE = "'//npm.pkg.github.com/:_authToken=${MW_EE_REGISTRY_TOKEN}'";
/** The package the age policy excludes, and the one setting the user-level .npmrc must not carry. */
const EE_PACKAGE = "@matchwire/ee";
const DEAD_NPMRC_SETTING = "minimum-release-age";
/** The script that derives the installed EE's peers as turbo filters, and the probe path for the tree's own dist. */
const PEER_FILTERS_SCRIPT = "scripts/ee-peer-build-filters.mjs";
const TREE_EE_DIST = "/app/packages/ee/dist";
/**
 * The tree's own EE named in a build filter — no RUN may carry it in any
 * spelling pnpm or turbo accept: `--filter=<name>`, `--filter <name>`, quoted or
 * not, with or without `...`, by name or by the `./packages/ee` path.
 */
const TREE_EE_FILTER = /--filter[= ]["']?(\.\/)?(@matchwire\/ee|packages\/ee)(?![\w-])/;

/**
 * The single-quoted arguments of the `printf '%s\n' … > "$HOME/.npmrc"` in a
 * shell body: the lines the user-level .npmrc is written with, in order.
 */
function npmrcLines(shell) {
  const match = /printf '%s\\n' ((?:'[^']*' )+)> "\$HOME\/\.npmrc"/.exec(shell);
  assert.ok(match, "a printf writes $HOME/.npmrc");
  return match[1].trim().split(" ");
}

/** The registry and the token, nothing else: pnpm 11 reads no setting from the file. */
function assertNpmrcIsRegistryAndTokenOnly(shell, where) {
  const lines = npmrcLines(shell);
  assert.deepEqual(
    lines,
    [NPMRC_SCOPE_LINE, NPMRC_AUTH_LINE],
    `${where}: the scope line and the auth line`,
  );
  // One write: a later `>> "$HOME/.npmrc"` would be a third line the printf
  // pin cannot see.
  assert.equal(
    (shell.match(/>>? "\$HOME\/\.npmrc"/g) ?? []).length,
    1,
    `${where}: the file is written once`,
  );
  assert.equal(
    shell.includes(DEAD_NPMRC_SETTING),
    false,
    `${where}: no ${DEAD_NPMRC_SETTING} — pnpm 11 reads settings from pnpm-workspace.yaml alone`,
  );
}

/**
 * Instructions grouped by build stage name, each
 * `{ keyword, content, from, flags }`, in order. `from` is a COPY's `--from`
 * stage and `flags` is every flag as written: a flag is not part of an
 * instruction's arguments.
 */
function stages(path) {
  const dockerfile = DockerfileParser.parse(read(path));
  const out = new Map();
  let current = null;
  for (const instruction of dockerfile.getInstructions()) {
    const keyword = instruction.getKeyword();
    if (keyword === "FROM") {
      current = instruction.getBuildStage();
      assert.ok(current, `${path}: every FROM names its stage`);
      out.set(current, []);
      continue;
    }
    const from =
      keyword === "COPY"
        ? instruction
            .getFlags()
            .find((flag) => flag.getName() === "from")
            ?.getValue()
        : undefined;
    const flags = instruction.getFlags?.().map((flag) => flag.toString()) ?? [];
    out.get(current).push({
      keyword,
      content: instruction.getArgumentsContent() ?? "",
      from,
      flags,
    });
  }
  return out;
}

/** What each stage starts from, by stage name: an image or an earlier stage. */
function stageBases(path) {
  return new Map(
    DockerfileParser.parse(read(path))
      .getFROMs()
      .map((from) => [from.getBuildStage(), from.getImageName()]),
  );
}

/** The stage that installs the EE: the one stage that declares the token. */
const EE_STAGE = "ee-install";

/**
 * An instruction as written, its flags included: an instruction pinned by its
 * arguments alone could still bring another stage's files with `--from` or
 * `--mount`.
 */
const whole = ({ keyword, flags, content }) =>
  [keyword, ...flags, content.replace(/\\\n/g, " ").replace(/\s+/g, " ").trim()].join(" ");

/**
 * The stages that the EE's stage continues, each with every instruction it may
 * hold. The EE's stage starts with their files, so whatever ran there could
 * have left a file that the token's RUN executes: pnpm loads a workspace's
 * `.pnpmfile.cjs` on an install, and `--ignore-scripts` does not stop it.
 */
const CONTINUED_BY_EE_STAGE = {
  deps: ["COPY . .", "RUN pnpm install --frozen-lockfile --ignore-scripts"],
  base: ["RUN corepack enable", "WORKDIR /app"],
};

/** The backend's app build, which belongs to the `build` stage. */
const BACKEND_APP_BUILD = "pnpm exec turbo run build --filter=@matchwire/backend";

/**
 * The one program that writes the version into an app's manifest, to the
 * letter: it refuses anything but an exact version and touches that one file.
 * Held whole, not by a list of calls it must not make — a program can reach a
 * child process or the runner's environment file in more spellings than a list
 * names, and it runs where the token is in the environment.
 */
const manifestCommand = (app) => {
  const before =
    'const fs = require("node:fs"); const v = process.env.MW_EE_VERSION; if (!/^\\d+\\.\\d+\\.\\d+(-[0-9A-Za-z.-]+)?$/.test(v)) { console.error(`MW_EE_VERSION must be an exact version, not a range or a dist-tag: ${JSON.stringify(v)}`); process.exit(1); } const f = "';
  const after =
    '"; const m = JSON.parse(fs.readFileSync(f, "utf8")); m.dependencies["@matchwire/ee"] = v; fs.writeFileSync(f, `${JSON.stringify(m, null, 2)}\\n`);';
  return `node -e '${before}apps/${app}/package.json${after}'`;
};

const literal = (text) => new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}$`);

/**
 * The commands that install the EE into `app`, in order, each as a pattern
 * over the whole command: the .npmrc, the version into the manifest, the
 * install, the removal. Anything more — a build, a package script, a
 * dependency's binary — would run where the token is in the environment.
 */
const eeInstallCommands = (app) => [
  /^printf '%s\\n' '[^']*' '[^']*' > "\$HOME\/\.npmrc"$/,
  literal(manifestCommand(app)),
  /^pnpm install --no-frozen-lockfile --ignore-scripts$/,
  /^rm "\$HOME\/\.npmrc"$/,
];

/** A guarded RUN's commands: the body between `if … then` and `; fi`, split on `&&`. */
function guardedCommands(run) {
  const match = /^if \[ -n "\$MW_EE_VERSION" \]; then\s+([\s\S]*);\s+fi$/.exec(
    run.replace(/\\\n/g, " "),
  );
  assert.ok(match, `a RUN guarded by the version: ${run}`);
  return match[1].split(/\s+&&\s+/).map((command) => command.trim());
}

const ofKeyword = (instructions, keyword) =>
  instructions.filter((i) => i.keyword === keyword).map((i) => i.content);

for (const [app, path] of Object.entries(DOCKERFILES)) {
  test(`${path}: the ${EE_STAGE} stage alone declares the token, runs the install and no build, and no stage continues it`, () => {
    const all = stages(path);
    const install = all.get(EE_STAGE);
    assert.ok(install, `a stage named ${EE_STAGE}`);
    assert.deepEqual(ofKeyword(install, "ARG"), [`${VERSION_ARG}=`, `${TOKEN_ARG}=`]);
    // One RUN, the install: no build tool, plugin or package script — the code
    // a dependency update brings — runs where the token is in the environment.
    const runs = ofKeyword(install, "RUN");
    assert.equal(runs.length, 1, `one RUN in ${EE_STAGE}: ${runs.length}`);
    const commands = guardedCommands(runs[0]);
    const expected = eeInstallCommands(app);
    assert.equal(
      commands.length,
      expected.length,
      `the ${EE_STAGE} RUN is the .npmrc, the manifest line, the install and the removal: ${commands.map((c) => c.slice(0, 40)).join(" | ")}`,
    );
    commands.forEach((command, index) => {
      assert.match(command, expected[index], `${EE_STAGE} command ${index + 1}`);
    });
    assert.deepEqual(
      install.map(({ keyword }) => keyword),
      ["ARG", "ARG", "RUN"],
      `nothing else in ${EE_STAGE}`,
    );
    // The token's ARG is in no other stage, and no stage starts FROM this one:
    // an ARG is inherited by the stage that continues its stage, never by one
    // that copies its files.
    for (const [stage, instructions] of all) {
      if (stage === EE_STAGE) continue;
      assert.equal(
        ofKeyword(instructions, "ARG").some((arg) => arg.startsWith(TOKEN_ARG)),
        false,
        `${stage} declares ${TOKEN_ARG}`,
      );
    }
    const bases = stageBases(path);
    // The web image has two stages more: the upload of its source maps, which
    // holds another token, and the stage it takes its binary from
    // (scripts/sentry-upload-stage.test.mjs).
    assert.deepEqual(
      [...bases.keys()],
      app === "web"
        ? ["base", "deps", EE_STAGE, "build", "sentry-inputs", "sentry-upload", "runner"]
        : ["base", "deps", EE_STAGE, "build", "runner"],
    );
    assert.equal(bases.get(EE_STAGE), "deps", `${EE_STAGE} continues the frozen install`);
    assert.deepEqual(ofKeyword(all.get("deps"), "ARG"), [], "the frozen install takes no argument");
    for (const [stage, base] of bases) {
      assert.notEqual(base, EE_STAGE, `${stage} starts FROM ${EE_STAGE} and inherits the token`);
    }
  });

  test(`${path}: every stage that ${EE_STAGE} continues holds the tree and the frozen install without scripts, and nothing else`, () => {
    const all = stages(path);
    const bases = stageBases(path);
    // From the EE's stage to the image the file starts from, one FROM at a
    // time. A stage added on the way is read too, and is red until it is named
    // above with what it may hold.
    const walked = [];
    let stage = bases.get(EE_STAGE);
    while (bases.has(stage)) {
      assert.equal(walked.includes(stage), false, `${stage} is walked once`);
      walked.push(stage);
      assert.deepEqual(
        all.get(stage).map(whole),
        CONTINUED_BY_EE_STAGE[stage] ?? [],
        `${stage}: ${EE_STAGE} starts with this stage's files, so it runs the frozen install without scripts and no build`,
      );
      stage = bases.get(stage);
    }
    // The walk ended on an image, not on a stage of the file, and it read the
    // two stages: a walk that read nothing would pass every comparison above.
    assert.deepEqual(walked, ["deps", "base"], "the walk reads deps, then base");
    assert.equal(stage, "node", "and ends on the image the file starts from");
  });

  test(`${path}: the build stage takes the ${EE_STAGE} stage's /app as files, declares the version and builds the installed package's peers after it`, () => {
    const all = stages(path);
    const build = all.get("build");
    assert.ok(build, "a stage named build");
    assert.equal(stageBases(path).get("build"), "base", "the build stage starts from base");
    const copied = build.findIndex(
      ({ keyword, content, from }) =>
        keyword === "COPY" && from === EE_STAGE && content === "/app /app",
    );
    assert.notEqual(copied, -1, `COPY --from=${EE_STAGE} /app /app`);
    // The tree and the pnpm corepack downloaded, nothing else of that stage:
    // its $HOME is where the .npmrc lived.
    for (const [stage, instructions] of all) {
      assert.deepEqual(
        instructions.filter(({ from }) => from === EE_STAGE).map(({ content }) => content),
        stage === "build"
          ? ["/app /app", "/root/.cache/node/corepack /root/.cache/node/corepack"]
          : [],
        `${stage}: what it copies from ${EE_STAGE}`,
      );
    }
    const version = build.findIndex(
      ({ keyword, content }) => keyword === "ARG" && content === `${VERSION_ARG}=`,
    );
    assert.notEqual(version, -1, `ARG ${VERSION_ARG}= in the build stage`);
    const peers = build.findIndex(
      ({ keyword, content }) => keyword === "RUN" && content.includes(PEER_FILTERS_SCRIPT),
    );
    assert.ok(copied < peers && version < peers, "the files and the version, then the peers");
    const run = build[peers].content;
    // Guarded by the version: the community build never runs the script.
    assert.match(run, /^if \[ -n "\$MW_EE_VERSION" \]; then/);
    assert.ok(
      run.includes(`peers="$(node ${PEER_FILTERS_SCRIPT} apps/${app})"`),
      "the filters come from the script, for this app",
    );
    assert.ok(
      run.includes('&& { [ -z "$peers" ] || pnpm exec turbo run build $peers; }'),
      "an empty line builds nothing — a bare turbo run would build the whole workspace — and a red script stops the RUN",
    );
  });

  test(`${path}: the runner stage declares no ARG and bakes no MW_EE_MODULE`, () => {
    const runner = stages(path).get("runner");
    assert.ok(runner, "a stage named runner");
    assert.deepEqual(ofKeyword(runner, "ARG"), []);
    for (const { keyword, content } of runner) {
      assert.equal(
        content.includes("MW_EE_"),
        false,
        `${keyword} ${content} names an EE variable in the runner stage`,
      );
    }
  });

  test(`${path}: one RUN writes the token's line, its .npmrc holds the registry and the token alone, and the token's name is nowhere else`, () => {
    const all = [...stages(path).values()].flat();
    const runs = ofKeyword(all, "RUN").filter((run) => run.includes("_authToken"));
    assert.equal(runs.length, 1, "exactly one RUN writes an auth line");
    const [install] = runs;
    // The auth line holds the variable's NAME, single-quoted so the shell
    // never expands it; pnpm expands it when it reads the user-level file.
    assertNpmrcIsRegistryAndTokenOnly(install, path);
    // The token's name occurs in the ARG and inside that quoted line, both in
    // the one stage, nowhere else — so no shell expansion ever puts the value
    // on a command line, and no other stage names it.
    const mentions = [...stages(path)].flatMap(([stage, instructions]) =>
      instructions.flatMap(({ keyword, content }) =>
        content.includes(TOKEN_ARG) ? [`${stage}: ${keyword} ${content}`] : [],
      ),
    );
    assert.equal(mentions.length, 2, `the token's name appears twice: ${mentions.join(" | ")}`);
    assert.ok(mentions.some((m) => m === `${EE_STAGE}: ARG ${TOKEN_ARG}=`));
    assert.ok(
      mentions.some((m) => m.startsWith(`${EE_STAGE}: RUN `) && m.includes(NPMRC_AUTH_LINE)),
    );
    assert.equal(
      all.some(({ content }) => content.includes("/app/.npmrc")),
      false,
      "never under /app, which the runner stage copies",
    );
  });

  test(`${path}: no RUN builds the tree's own ${EE_PACKAGE} through a filter`, () => {
    const all = [...stages(path).values()].flat();
    for (const run of ofKeyword(all, "RUN")) {
      assert.doesNotMatch(run, TREE_EE_FILTER);
    }
  });
}

test("docker/Dockerfile: the web build is pointed at the installed module's web entrance, after the install", () => {
  const build = stages(DOCKERFILES.web).get("build");
  const copied = build.findIndex(({ keyword, from }) => keyword === "COPY" && from === EE_STAGE);
  const peers = build.findIndex(({ content }) => content.includes(PEER_FILTERS_SCRIPT));
  const at = build.findIndex(({ content }) => content.includes("MW_EE_WEB_MODULE="));
  assert.notEqual(at, -1, "a RUN sets MW_EE_WEB_MODULE");
  assert.ok(
    copied !== -1 && peers !== -1 && copied < peers && peers < at,
    "the installed tree, then the peers' build, then the web build",
  );
  const runs = ofKeyword(build, "RUN");
  const webBuild = runs.findIndex((run) => run.includes("MW_EE_WEB_MODULE="));
  assert.ok(
    runs[webBuild].includes(
      'MW_EE_WEB_MODULE="${MW_EE_VERSION:+/app/apps/web/node_modules/@matchwire/ee/web/index.mjs}"',
    ),
    "the entrance only when a version was given",
  );
  assert.ok(runs[webBuild].includes('pnpm --filter "@matchwire/web..."'), "the web build itself");
  assert.equal(
    (runs[webBuild].match(/--filter/g) ?? []).length,
    1,
    "one filter: the app and its closure, nothing of the tree's EE",
  );
});

test("apps/backend/Dockerfile: the app is built in the build stage, after the installed tree arrives", () => {
  const build = stages(DOCKERFILES.backend).get("build");
  const copied = build.findIndex(
    ({ keyword, content, from }) =>
      keyword === "COPY" && from === EE_STAGE && content === "/app /app",
  );
  const peers = build.findIndex(({ content }) => content.includes(PEER_FILTERS_SCRIPT));
  const app = build.findIndex((instruction) => whole(instruction) === `RUN ${BACKEND_APP_BUILD}`);
  assert.notEqual(app, -1, `the build stage runs ${BACKEND_APP_BUILD}`);
  assert.ok(
    copied !== -1 && peers !== -1 && copied < peers && peers < app,
    "the installed tree, then the peers' build, then the app's build",
  );
  // Once, and in this stage: a second copy of the line elsewhere would build
  // in a stage this test does not place.
  const everywhere = [...stages(DOCKERFILES.backend)].flatMap(([stage, instructions]) =>
    instructions.flatMap(({ content }) => (content.includes(BACKEND_APP_BUILD) ? [stage] : [])),
  );
  assert.deepEqual(everywhere, ["build"], "the app's build line appears once, in build");
});

test("apps/backend/Dockerfile: the build does not read MW_EE_WEB_MODULE", () => {
  const all = [...stages(DOCKERFILES.backend).values()].flat();
  assert.equal(
    all.some(({ content }) => content.includes("MW_EE_WEB_MODULE")),
    false,
  );
});

// --- the tree the images install from ------------------------------------
// What the first pnpm after the EE install compares (ADR-0249): the workspace
// state against pnpm-workspace.yaml, and — once the lockfile is newer than the
// state, which the runner stage's second-rounded mtimes make a coin toss — the
// raw manifests against the lockfile's importers.

const WORKSPACE_FILE = "pnpm-workspace.yaml";
const LOCKFILE = "pnpm-lock.yaml";
/** The manifest sections a lockfile importer records, each `{ name: { specifier } }`. */
const IMPORTER_SECTIONS = ["dependencies", "devDependencies", "optionalDependencies"];

test(`${WORKSPACE_FILE}: the age policy excludes ${EE_PACKAGE} and is otherwise pnpm's default`, () => {
  const workspace = parseYaml(read(WORKSPACE_FILE));
  assert.ok(
    Array.isArray(workspace.minimumReleaseAgeExclude) &&
      workspace.minimumReleaseAgeExclude.includes(EE_PACKAGE),
    `minimumReleaseAgeExclude names ${EE_PACKAGE}: without it the install of a young exact pin appends the version to this file after writing the workspace state, and the next pnpm run/exec in the image starts an install`,
  );
  // Naming the age turns the strict form on and a young EE version is refused
  // outright; the exclusion alone is the whole change.
  assert.equal(workspace.minimumReleaseAge, undefined, "the age stays pnpm's default");
  assert.equal(workspace.minimumReleaseAgeStrict, undefined, "and so does its strictness");
});

test("every importer's manifest specifiers equal the lockfile's — a catalog: resolved only by an override is what verify-deps reads as a changed project", () => {
  const lock = parseYaml(read(LOCKFILE));
  const rootManifest = JSON.parse(read("package.json"));
  assert.notEqual(
    rootManifest.devDependencies["@xmldom/xmldom"],
    "catalog:",
    "the root names the override's range itself: no catalog entry exists for it",
  );
  assert.equal(
    rootManifest.devDependencies["@xmldom/xmldom"],
    lock.importers["."].devDependencies["@xmldom/xmldom"].specifier,
  );
  const differing = [];
  for (const [importer, body] of Object.entries(lock.importers)) {
    const manifest = JSON.parse(read(join(importer, "package.json")));
    for (const section of IMPORTER_SECTIONS) {
      const wanted = manifest[section] ?? {};
      const locked = body[section] ?? {};
      for (const name of new Set([...Object.keys(wanted), ...Object.keys(locked)])) {
        if (wanted[name] !== locked[name]?.specifier) {
          differing.push(
            `${importer} ${section} ${name}: manifest ${wanted[name]} / lockfile ${locked[name]?.specifier}`,
          );
        }
      }
    }
  }
  assert.ok(
    Object.keys(lock.importers).length >= 2,
    "the lockfile names the workspace's importers",
  );
  assert.deepEqual(differing, []);
});

// --- docker.yml -------------------------------------------------------------

const WORKFLOW_PATH = ".github/workflows/docker.yml";
const workflow = parseYaml(read(WORKFLOW_PATH));

/** Every `run:` body in the workflow, with its job and step index. */
function runBodies(wf) {
  const out = [];
  for (const [jobName, job] of Object.entries(wf.jobs)) {
    (job.steps ?? []).forEach((step, index) => {
      if (typeof step.run === "string") out.push({ jobName, index, step, run: step.run });
    });
  }
  return out;
}

/**
 * The jobs whose steps run `script`, as `[name, job]`, found by the steps'
 * `run:` bodies — never by name.
 */
function jobRunning(wf, script) {
  const hits = Object.entries(wf.jobs).filter(([, job]) =>
    (job.steps ?? []).some((step) => typeof step.run === "string" && step.run.includes(script)),
  );
  return hits;
}

/** The pre-deploy's own command, run through pnpm so its verification runs too. */
const PREDEPLOY_PROBE = "pnpm run db:migrate --plan";

/**
 * The verification in `error` mode, so a difference is a red naming the
 * setting or the project, never the default mode's silent `pnpm install`. No
 * network: the pre-deploy's pnpm is the one the image carries, never one
 * fetched at run time (ADR-0048).
 */
function assertPredeployProbe(run) {
  assert.ok(run.includes("docker run --rm --network none "), `no network: ${run}`);
  assert.ok(
    run.includes(" -e pnpm_config_verify_deps_before_run=error "),
    `verification in error mode: ${run}`,
  );
}

test("docker.yml: no run: carries ${{", () => {
  for (const { jobName, index, run } of runBodies(workflow)) {
    assert.equal(run.includes("${{"), false, `${jobName} step ${index} interpolates into run:`);
  }
});

test("docker.yml: the residue check runs whenever select reaches an app image, never on the release PR's head, and searches for a fresh masked canary", () => {
  const jobs = jobRunning(workflow, "check-image-residue.mjs");
  const [residueName, residue] = jobs.find(([name]) => name !== "ee");
  assert.ok(residue, "a job other than the EE verification runs the residue check");
  assert.equal(
    residue.if,
    "needs.select.outputs.apps != '[]' && github.head_ref != 'release-please--branches--main--components--matchwire'",
    `${residueName} follows select's answer and is skipped on the release PR's head (ADR-0041)`,
  );
  const step = residue.steps.find(
    (s) => typeof s.run === "string" && s.run.includes("check-image-residue.mjs"),
  );
  assert.equal(step.if, undefined, "the step has no condition");
  assert.match(step.run, /openssl rand/, "a fresh canary per run");
  assert.match(step.run, /::add-mask::/, "masked from the log");
  assert.match(
    step.run,
    /MW_RESIDUE_NEEDLE="\$canary" node scripts\/check-image-residue\.mjs/,
    "the needle through the environment",
  );
});

test("docker.yml: both image probes refuse the tree's EE dist", () => {
  const probes = [];
  for (const [jobName, job] of Object.entries(workflow.jobs)) {
    for (const step of job.steps ?? []) {
      // A boot probe is the script handed the edition it expects; the other
      // scripts a job pipes into the image are not edition probes.
      if (
        typeof step.run === "string" &&
        /node --input-type=module - (?:community|ee)\b/.test(step.run)
      ) {
        probes.push({ jobName, run: step.run });
      }
    }
  }
  assert.deepEqual(
    probes.map((p) => p.jobName),
    ["build", "ee"],
    "one boot probe per image job",
  );
  for (const { jobName, run } of probes) {
    // Anchored on the block: the web-bundle branch sets `failed = true` too, so
    // a bare `includes` would pass a probe that only prints the error line.
    assert.match(
      run,
      /if \(existsSync\("\/app\/packages\/ee\/dist"\)\) \{\s*failed = true;\s*console\.log\("::error::the tree's packages\/ee\/dist is in the image"\);\s*\}/,
      `${jobName}: the probe is red when the tree's EE dist is in the image`,
    );
    assert.ok(run.includes(TREE_EE_DIST), `${jobName}: the absolute path, whatever the cwd`);
  }
});

test("docker.yml: the EE verification skips visibly without the version and the token, and otherwise probes the pre-deploy in error mode and checks residue for the real token", () => {
  const ee = workflow.jobs.ee;
  assert.ok(ee, "a job named ee");
  const [gate, ...rest] = ee.steps;
  assert.equal(gate.if, undefined, "the gate itself always runs");
  assert.match(gate.run, /\[ -n "\$MW_EE_VERSION" \] \|\|/, "an empty version is a reason");
  assert.match(gate.run, /\[ -z "\$MW_EE_REGISTRY_TOKEN" \]/, "an empty token is a reason");
  assert.match(gate.run, /::notice::ee \(\$\{APP\}\) skipped/, "the skip is a notice");
  assert.match(
    gate.run,
    /skipped — \$\{missing\} not set" >> "\$GITHUB_STEP_SUMMARY"/,
    "and a summary line naming what is missing",
  );
  assert.match(gate.run, /echo "run=false" >> "\$GITHUB_OUTPUT"/);
  assert.doesNotMatch(gate.run, /exit 1/, "a skip is never red");
  assert.ok(rest.length >= 5, "checkout, builder, build, boot, pre-deploy, residue follow");
  for (const step of rest) {
    assert.match(
      String(step.if),
      /^steps\.gate\.outputs\.run == 'true'( &&|$)/,
      `${step.name ?? step.uses} waits on the gate`,
    );
  }
  const runs = rest.filter((s) => typeof s.run === "string").map((s) => s.run);
  const predeploy = runs.find((run) => run.includes(PREDEPLOY_PROBE));
  assert.ok(predeploy, "a step runs the pre-deploy's pnpm run");
  assertPredeployProbe(predeploy);
  assert.ok(
    runs.some((run) =>
      run.includes(
        'MW_RESIDUE_NEEDLE="$MW_EE_REGISTRY_TOKEN" node scripts/check-image-residue.mjs',
      ),
    ),
    "the real token is the residue needle",
  );
});

test("docker.yml: the build matrix runs the argument-less backend image's pre-deploy pnpm run in error mode with no network, expecting no installed EE", () => {
  const build = workflow.jobs.build;
  const probe = build.steps.find(
    (s) => typeof s.run === "string" && s.run.includes(PREDEPLOY_PROBE),
  );
  assert.ok(probe, "a step runs the pre-deploy's pnpm run on the loaded image");
  assertPredeployProbe(probe.run);
  assert.ok(
    probe.run.includes(`($arms | index("ee-installed")) == null`),
    "and no EE arm: the community image is the community image",
  );
});

// --- the backend image's own pnpm (ADR-0048) --------------------------------
// The backend image is where an operator types the documented
// `pnpm --filter @matchwire/<package> <script>` lines and where the pre-deploy
// runs `pnpm run`, so its runner stage carries the pnpm the build stage ran —
// in corepack's default place for root and for `node` — and docker.yml runs
// every pnpm in it with no network.

const COREPACK_CACHE = ".cache/node/corepack";

test("apps/backend/Dockerfile: the runner stage carries the build stage's pnpm for root and for node, in corepack's default places, and spells no version", () => {
  const all = stages(DOCKERFILES.backend);
  // COPY's flags are not part of an instruction's arguments: read them from the parser.
  const copies = DockerfileParser.parse(read(DOCKERFILES.backend))
    .getCOPYs()
    .map((copy) => ({
      flags: Object.fromEntries(copy.getFlags().map((flag) => [flag.getName(), flag.getValue()])),
      paths: copy.getArgumentsContent(),
    }))
    .filter(({ paths }) => paths.includes(COREPACK_CACHE));
  assert.deepEqual(
    copies,
    [
      { flags: { from: EE_STAGE }, paths: `/root/${COREPACK_CACHE} /root/${COREPACK_CACHE}` },
      { flags: { from: "build" }, paths: `/root/${COREPACK_CACHE} /root/${COREPACK_CACHE}` },
      {
        flags: { from: "build", chown: "node:node" },
        paths: `/root/${COREPACK_CACHE} /home/node/${COREPACK_CACHE}`,
      },
    ],
    "the build stage takes the install's cache as a file; root's as root's and node's owned by node are both the build stage's",
  );
  const runnerCopies = ofKeyword(all.get("runner"), "COPY").filter((c) =>
    c.includes(COREPACK_CACHE),
  );
  assert.equal(runnerCopies.length, 2, "both land in the runner stage");
  for (const [stage, instructions] of all) {
    for (const { keyword, content } of instructions) {
      assert.equal(
        content.includes("COREPACK_"),
        false,
        `${stage}: ${keyword} ${content} — the default place needs no variable to reach a shell, and a silenced prompt would hide a missing pnpm behind a download`,
      );
      assert.doesNotMatch(
        content,
        /pnpm@\d/,
        `${stage}: ${keyword} ${content} — the version lives in package.json's packageManager alone`,
      );
    }
  }
});

test("docker.yml: every docker run line that names pnpm has no network", () => {
  let lines = 0;
  for (const { jobName, run } of runBodies(workflow)) {
    // A command continued with a trailing backslash is one line here.
    for (const line of run.replace(/\\\n\s*/g, " ").split("\n")) {
      if (!line.includes("docker run") || !/\bpnpm\b/.test(line)) continue;
      lines += 1;
      assert.ok(
        line.includes("--network none"),
        `${jobName}: a docker run line that names pnpm has no network: ${line.trim()}`,
      );
    }
  }
  assert.ok(lines > 0, "the sweep reads the image jobs' pnpm lines");
});

// --- deploy-prod.yml --------------------------------------------------------
// The release path reads the same variable and secret (ADR-0249): rc-verify
// and migrate install the release's EE into apps/backend and confirm its arm
// before the root migrate, and smoke asks production's web and backend for the
// edition. A manual run is refused on any ref but `production` before
// anything is checked out (ADR-0035); one there may name the version instead,
// and a job named after the version records the applied journal, after
// migrate and only with the input. The ref refusal and the smoke's edition
// step are run here, each body under the shell GitHub gives a step that names
// none.

const DEPLOY_PATH = ".github/workflows/deploy-prod.yml";
const deploy = parseYaml(read(DEPLOY_PATH));
const RUNS_ROOT_MIGRATE = /(^|\s)pnpm run db:migrate(\s|$)/;
const VERSION_INPUT = "${{ inputs.ee_version }}";
const RECORD_JOB = "ee-pre-migrate";

/** The steps of one job with a `run:` body, in order, each `{ index, step, run }`. */
const deploySteps = (jobName) =>
  deploy.jobs[jobName].steps.flatMap((step, index) =>
    typeof step.run === "string" ? [{ index, step, run: step.run }] : [],
  );

const scratch = mkdtempSync(join(tmpdir(), "mw-deploy-ee-args-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

/**
 * A step's `run:` body as GitHub runs it when neither the step nor a
 * `defaults` names a shell (`bash -e {0}`), from the repository root, with only
 * `env` and this node on PATH. Asynchronous, so a server in this process can
 * answer what the body asks.
 */
function runStepBody(body, env) {
  const script = join(mkdtempSync(join(scratch, "step-")), "step.sh");
  writeFileSync(script, body);
  const child = spawn("bash", ["--noprofile", "--norc", "-e", script], {
    cwd: REPO_ROOT,
    env: { PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH}`, ...env },
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  child.stdout.resume();
  return once(child, "close").then(([status]) => ({ status, stderr }));
}

test("deploy-prod.yml: no run: carries ${{, and no rc-verify or migrate step sets its own version or tolerates its red", () => {
  for (const { jobName, index, run } of runBodies(deploy)) {
    assert.equal(run.includes("${{"), false, `${jobName} step ${index} interpolates into run:`);
  }
  for (const jobName of ["rc-verify", "migrate"]) {
    // No step's env: names the version again — it would install or migrate
    // another version under a record named after the input — and no step's
    // red is tolerated: the record below reads this job's green as "applied".
    for (const step of deploy.jobs[jobName].steps) {
      const label = `${jobName}: step "${step.name ?? step.uses}"`;
      assert.equal(
        Object.keys(step.env ?? {}).includes(VERSION_ARG),
        false,
        `${label} sets ${VERSION_ARG} over the job's`,
      );
      assert.equal(step["continue-on-error"], undefined, `${label} tolerates its own red`);
    }
  }
});

test("deploy-prod.yml rc-verify: where production deploys are enabled the job runs on every tag and every manual run, and nothing after it runs past its red or a skip", () => {
  // The one condition is the operator's switch, so a release tag runs the job
  // as a manual run does, and its refusal step refuses a manual run off
  // `production` (ADR-0035). Without the switch the job is skipped, and every
  // job below names its result.
  assert.deepEqual(Object.keys(deploy.on.workflow_dispatch.inputs), ["ee_version"]);
  assert.equal(deploy.jobs["rc-verify"].if, "${{ vars.MW_PROD_DEPLOY == 'enabled' }}");
  // On a tag the input is empty, so both jobs take the version production pins.
  for (const jobName of ["rc-verify", "migrate"]) {
    assert.equal(
      deploy.jobs[jobName].env[VERSION_ARG],
      "${{ inputs.ee_version || vars.MW_EE_VERSION }}",
      `${jobName} reads the pinned version`,
    );
  }
  // The other jobs wait on this one, so none of them runs past a refusal:
  // the step's red is the job's. Each job past rc-verify names the result of
  // the one it waits on and runs only past a green (the record's own
  // condition is held in its test below).
  assert.equal(deploy.jobs["rc-verify"]["continue-on-error"], undefined);
  for (const [job, need] of [
    ["migrate", "rc-verify"],
    ["promote", "migrate"],
    ["smoke", "promote"],
    ["docs-indexnow", "smoke"],
  ]) {
    assert.equal(deploy.jobs[job].needs, need, `${job} waits on ${need}`);
    assert.equal(
      deploy.jobs[job].if,
      `\${{ !cancelled() && needs.${need}.result == 'success' }}`,
      `${job} runs only past a green ${need}`,
    );
  }
  assert.equal(deploy.jobs.migrate["continue-on-error"], undefined);
});

test("deploy-prod.yml rc-verify: the refusal step, run, refuses a manual run on any ref but production", async () => {
  const [first] = deploy.jobs["rc-verify"].steps;
  // The step reads only the event and the ref GitHub sets, so it carries no
  // env: of its own and the input cannot change its answer. Any env: on the
  // step is red here, a secret included; one in the job's env: is not.
  assert.equal(first.env, undefined, "the refusal step carries no env:");
  // A manual run is accepted on the production branch alone. A tag push
  // passes: rc-verify runs on every tag.
  const rows = [
    ["workflow_dispatch", "refs/heads/production", 0],
    ["workflow_dispatch", "refs/heads/main", 1],
    ["workflow_dispatch", "refs/heads/feature/unreleased", 1],
    ["workflow_dispatch", "refs/heads/production-x", 1],
    ["workflow_dispatch", "refs/tags/v1.2.3", 1],
    ["workflow_dispatch", "refs/tags/production", 1],
    ["push", "refs/tags/v1.2.3", 0],
  ];
  for (const [event, ref, expected] of rows) {
    const env = { GITHUB_EVENT_NAME: event, GITHUB_REF: ref };
    const { status, stderr } = await runStepBody(first.run, env);
    assert.equal(status, expected, `${event} on ${ref}: ${stderr}`);
    if (expected === 1) assert.match(stderr, /^::error::/, "red with a message");
  }
});

test("deploy-prod.yml migrate: the step before the migrate, run, holds production's schema until this tag's packages are published", async () => {
  const steps = deploy.jobs.migrate.steps;
  // The one step that holds production's database URL, so nothing before it
  // can have written there.
  const migrates = steps.filter((step) => JSON.stringify(step).includes("PROD_DATABASE_URL"));
  assert.equal(migrates.length, 1);
  const gate = steps[steps.indexOf(migrates[0]) - 1];
  assert.deepEqual(Object.keys(gate).sort(), ["env", "name", "run"]);
  assert.deepEqual(gate.env, { GH_TOKEN: "${{ github.token }}" });
  assert.equal(deploy.jobs.migrate.permissions.actions, "read");
  const dir = mkdtempSync(join(scratch, "publish-gate-"));
  // Each read takes the next answer, and the last one repeats.
  writeFileSync(
    join(dir, "gh"),
    `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$CALLS"
n=$(wc -l < "$CALLS" | tr -d ' ')
answer="$(cut -d, -f"$n" <<< "$ANSWERS,,,,")"
[ -n "$answer" ] || answer="\${ANSWERS##*,}"
run='{"status":"completed","conclusion":"'"$answer"'"}'
case "$answer" in
  fail) exit 1 ;;
  absent) run= ;;
  running) run='{"status":"in_progress","conclusion":null}' ;;
esac
# GitHub's answer goes through the step's own --jq filter, the last argument.
jq -r "\${@: -1}" <<< '{"workflow_runs":['"$run"']}'
`,
    { mode: 0o755 },
  );
  writeFileSync(join(dir, "sleep"), "#!/usr/bin/env bash\n", { mode: 0o755 });
  const rows = [
    ["push", "success", 0, 1],
    ["push", "absent,running,fail,success", 0, 4],
    ["push", "failure", 1, 1],
    ["push", "running,cancelled", 1, 2],
    ["push", "absent", 1, 40],
    ["push", "fail", 1, 40],
    ["workflow_dispatch", "failure", 0, 0],
  ];
  for (const [index, [event, answers, expected, reads]] of rows.entries()) {
    const calls = join(dir, `calls-${index}`);
    writeFileSync(calls, "");
    const { status, stderr } = await runStepBody(gate.run, {
      PATH: `${dir}${delimiter}${process.env.PATH}`,
      ANSWERS: answers,
      CALLS: calls,
      GITHUB_EVENT_NAME: event,
      GITHUB_REPOSITORY: "matchwire/matchwire",
      GITHUB_SHA: "a".repeat(40),
      GITHUB_REF_NAME: "v0.1.0",
    });
    const made = readFileSync(calls, "utf8").split("\n").filter(Boolean);
    assert.equal(status, expected, `${event} ${answers}: ${stderr}`);
    assert.equal(made.length, reads, `${event} ${answers}`);
    if (expected === 1) assert.match(stderr, /::error::publish\.yml is not green for v0\.1\.0/);
    for (const call of made) {
      assert.match(
        call,
        /actions\/workflows\/publish\.yml\/runs -f event=push -f head_sha=a{40} -f branch=v0\.1\.0 /,
      );
    }
  }
});

test("deploy-prod.yml migrate: production's schema stays where it is unless the production branch can move to the ref", async () => {
  const steps = deploy.jobs.migrate.steps;
  const at = steps.findIndex((step) => JSON.stringify(step).includes("PROD_DATABASE_URL"));
  const gate = steps[at - 2];
  assert.deepEqual(Object.keys(gate).sort(), ["env", "name", "run"]);
  assert.deepEqual(gate.env, { GH_TOKEN: "${{ github.token }}" });
  assert.equal(deploy.jobs.migrate.permissions.contents, "read");
  const [tip, sha] = ["b".repeat(40), "a".repeat(40)];
  const dir = mkdtempSync(join(scratch, "production-gate-"));
  writeFileSync(
    join(dir, "gh"),
    `#!/usr/bin/env bash
case "$2" in
  repos/matchwire/matchwire/git/ref/heads/production) [ "$RELATION" != missing ] || exit 1; body='{"object":{"sha":"${tip}"}}' ;;
  repos/matchwire/matchwire/compare/${tip}...${sha}) [ "$RELATION" != fail ] || exit 1; body='{"status":"'"$RELATION"'"}' ;;
  *) exit 9 ;;
esac
jq -r "\${@: -1}" <<< "$body"
`,
    { mode: 0o755 },
  );
  for (const [relation, expected] of [
    ["ahead", 0],
    ["identical", 0],
    ["behind", 1],
    ["diverged", 1],
    ["missing", 1],
    ["fail", 1],
  ]) {
    const { status, stderr } = await runStepBody(gate.run, {
      PATH: `${dir}${delimiter}${process.env.PATH}`,
      RELATION: relation,
      GITHUB_REPOSITORY: "matchwire/matchwire",
      GITHUB_SHA: sha,
    });
    assert.equal(status, expected, `${relation}: ${stderr}`);
    if (expected === 1) assert.match(stderr, /::error::.*production's schema stays/, relation);
  }
});

test("deploy-prod.yml: the record job is named after the input's version, waits on migrate and runs only with the input", () => {
  const record = deploy.jobs[RECORD_JOB];
  assert.ok(record, `a job ${RECORD_JOB}`);
  assert.equal(record.name, `ee pre-migrate ${VERSION_INPUT}`);
  assert.equal(record.needs, "migrate", "green only after production's migrate");
  // No status function in the condition, so GitHub keeps the implicit
  // success(): a red or skipped migrate skips the record.
  assert.equal(record.if, "${{ inputs.ee_version != '' }}");
  for (const step of record.steps) {
    assert.equal(step.uses, undefined, "it checks nothing out and calls no action");
  }
  // Nothing waits on the record, and the jobs the deploy-alert watcher reads
  // by name keep the names their keys give them.
  const others = Object.entries(deploy.jobs).filter(([name]) => name !== RECORD_JOB);
  assert.deepEqual(
    others.map(([name]) => name),
    ["rc-verify", "migrate", "promote", "smoke", "docs-indexnow"],
  );
  for (const [name, job] of others) {
    assert.equal(job.name, undefined, `${name} is named by its key`);
    assert.equal([job.needs].flat().includes(RECORD_JOB), false, `${name} waits on the record`);
  }
});

/** The confirmation: the root script's plan names the installed arm, or the step is red with a message. */
const CONFIRMS_INSTALLED_ARM =
  /node scripts\/db-migrate\.mjs --plan \| jq -e '\.arms \| map\(\.arm\) \| index\("ee-installed"\)'[\s\S]*::error::[\s\S]*exit 1/;

for (const jobName of ["rc-verify", "migrate"]) {
  test(`deploy-prod.yml ${jobName}: the EE is confirmed installed before the root migrate`, () => {
    const steps = deploySteps(jobName);
    const only = (what, matches) => {
      const hits = steps.filter(({ run }) => matches(run));
      assert.equal(hits.length, 1, `one step ${what}: ${hits.length}`);
      return hits[0];
    };
    // Three steps, in this order: the install holds the token and runs no
    // build, so the confirmation is a step of its own between it and the
    // migrate.
    const install = only("installs on top of the frozen tree", (run) =>
      run.includes("pnpm install --no-frozen-lockfile --ignore-scripts"),
    );
    const confirm = only("confirms the installed arm", (run) => CONFIRMS_INSTALLED_ARM.test(run));
    const migrate = only("runs the root migrate", (run) => RUNS_ROOT_MIGRATE.test(run));
    assert.ok(
      install.index < confirm.index && confirm.index < migrate.index,
      "the install, then the confirmation, then the root migrate — never a silent fall-back to the core journal alone",
    );
    // A skipped install or confirmation would reach the migrate unconfirmed.
    for (const { step } of [install, confirm]) {
      assert.equal(Object.hasOwn(step, "if"), false, `"${step.name}" carries a condition`);
    }
  });
}

// --- the registry token's holders --------------------------------------------
// A step's `env` reaches that step alone; a job's or the workflow's reaches
// every step, an action or a dependency's build script among them (ADR-0209).
// So the token is handed to the steps that use it, and in deploy-prod.yml —
// which no pull request runs, so no run would show a command added there —
// each of those steps is one of the fixed command sequences below. The steps
// of a job run on one runner, with one tree, one home directory and one PATH,
// so what runs before a token-holding step is held as well: an install script
// or a build there can leave a file that the token's pnpm or docker runs.

const TOKEN_EXPRESSION = `\${{ secrets.${TOKEN_ARG} }}`;

/** Every workflow and action definition under `.github/`, by repository path. */
function definitions() {
  const documents = {};
  const visit = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (/\.ya?ml$/.test(entry.name))
        documents[relative(REPO_ROOT, path)] = parseYaml(read(relative(REPO_ROOT, path)));
    }
  };
  visit(join(REPO_ROOT, ".github", "workflows"));
  visit(join(REPO_ROOT, ".github", "actions"));
  return documents;
}

/**
 * Whether a scalar can read the secret `name`: `secrets.<name>` in any case, as
 * GitHub resolves a secret's name, or an expression that takes the `secrets`
 * context whole (`toJSON(secrets)`, `secrets[...]`). A `run:` body names the
 * shell variable, which is not a read: it is empty unless an `env` handed it.
 */
function readsToken(text, name = TOKEN_ARG) {
  if (new RegExp(`\\bsecrets\\s*\\.\\s*${name}\\b`, "i").test(text)) return true;
  return text.includes("${{") && /\bsecrets\b(?!\.[A-Za-z_][A-Za-z0-9_]*)/i.test(text);
}

/** Where the secret `name` is read, as ` > `-joined paths; a job's step is `steps[]`, whatever its position. */
function tokenReaders(documents, name = TOKEN_ARG) {
  const found = [];
  const visit = (node, path) => {
    if (typeof node === "string") {
      if (readsToken(node, name)) found.push(path.join(" > "));
      return;
    }
    if (Array.isArray(node)) {
      const jobSteps = path.length === 4 && path[1] === "jobs" && path[3] === "steps";
      node.forEach((item, index) => {
        visit(item, jobSteps ? [...path.slice(0, 3), "steps[]"] : [...path, String(index)]);
      });
      return;
    }
    if (node === null || typeof node !== "object") return;
    for (const [key, value] of Object.entries(node)) {
      // `secrets: inherit` hands a called workflow every secret.
      if (key === "secrets" && value === "inherit") found.push([...path, key].join(" > "));
      visit(value, [...path, key]);
    }
  };
  for (const [file, document] of Object.entries(documents)) visit(document, [file]);
  return found.sort();
}

const tokenStepEnv = (file, job) => [file, "jobs", job, "steps[]", "env", TOKEN_ARG].join(" > ");

/** The nine holders: a step's own `env`, under the token's own name. */
const TOKEN_HOLDERS = [
  ...Array(4).fill(tokenStepEnv(DEPLOY_PATH, "rc-verify")),
  ...Array(2).fill(tokenStepEnv(DEPLOY_PATH, "migrate")),
  ...Array(3).fill(tokenStepEnv(WORKFLOW_PATH, "ee")),
].sort();

/** An `echo` of a double-quoted literal that expands the version and nothing else — no command, no other variable. */
const ECHO_LITERAL = /echo "(?:[^"$`\\]|\$\{MW_EE_VERSION\})*"/.source;

/**
 * The bodies a token-holding step of deploy-prod.yml may have, each as one
 * pattern per line once blank lines and comment lines are dropped. Every
 * pattern spans its whole line and none admits a trailing backslash or an open
 * quote, so a line is a whole command. Anything more — a build, a package
 * script, a dependency's binary — is a line no shape has.
 */
const TOKEN_STEP_SHAPES = {
  refuse: [
    /^if \[ -n "\$MW_EE_VERSION" \] && \[ -z "\$MW_EE_REGISTRY_TOKEN" \]; then$/,
    new RegExp(`^${ECHO_LITERAL} >&2$`),
    /^exit 1$/,
    /^fi$/,
  ],
  install: [
    /^set -euo pipefail$/,
    /^if \[ -z "\$MW_EE_VERSION" \]; then$/,
    new RegExp(`^${ECHO_LITERAL}$`),
    /^exit 0$/,
    /^fi$/,
    ...eeInstallCommands("backend"),
  ],
  webImage: [
    /^docker build --no-cache --build-arg MW_EE_VERSION --build-arg MW_EE_REGISTRY_TOKEN -f docker\/Dockerfile -t matchwire-web-rc \.$/,
  ],
  backendImage: [
    /^docker build --no-cache --build-arg MW_EE_VERSION --build-arg MW_EE_REGISTRY_TOKEN -f apps\/backend\/Dockerfile -t matchwire-backend-rc \.$/,
  ],
};

/** Every control character but the line feed, and the Unicode line and paragraph separators. */
const OTHER_LINE_BREAK = /(?!\n)\p{Cc}|\p{Zl}|\p{Zp}/u;

/** The token-holding steps of each job, in order, by shape. */
const TOKEN_STEPS = {
  "rc-verify": ["refuse", "webImage", "backendImage", "install"],
  migrate: ["refuse", "install"],
};

/**
 * The two actions that may run before a token-holding step, each with the one
 * `with` it is written with: the checkout and the toolchain setup, which every
 * step that needs the tree or pnpm runs after. Any other action is dependency
 * code on the runner.
 */
const ACTIONS_BEFORE_TOKEN_STEP = [
  { uses: /^actions\/checkout@[0-9a-f]{40}$/, with: { "persist-credentials": false } },
  { uses: /^jdx\/mise-action@[0-9a-f]{40}$/, with: { cache: false } },
];

/**
 * The bodies a `run:` step before a token-holding step may have, read as the
 * token-holding bodies are: one pattern per command line, each spanning its
 * line. The ref refusal and the toolchain sanity run the shell, `sed` and
 * `node --version`; the frozen install runs no install script. Anything more
 * — a build, a migrate, a package script — is a line no shape has.
 */
const SHAPES_BEFORE_TOKEN_STEP = {
  refRefusal: [
    /^if \[ "\$GITHUB_EVENT_NAME" = "workflow_dispatch" \] && \[ "\$GITHUB_REF" != "refs\/heads\/production" \]; then$/,
    /^echo "::error::(?:[^"$`\\]|\$\{GITHUB_REF\})*" >&2$/,
    /^exit 1$/,
    /^fi$/,
  ],
  toolchainSanity: [
    literal(`want="$(sed -n 's/^node *= *"\\(.*\\)"$/\\1/p' mise.toml)"`),
    /^if \[ -z "\$want" \]; then$/,
    /^echo "::error::[^"$`\\]*"$/,
    /^exit 1$/,
    /^fi$/,
    /^got="\$\(node --version\)"$/,
    /^case "\$got" in$/,
    /^"v\$want"\.\*\) echo "(?:[^"$`\\]|\$got|\$\{want\})*" ;;$/,
    /^\*\)$/,
    /^echo "::error::(?:[^"$`\\]|\$got|\$\{want\})*"$/,
    /^exit 1$/,
    /^;;$/,
    /^esac$/,
  ],
  frozenInstall: [/^pnpm install --frozen-lockfile --ignore-scripts$/],
};

/**
 * Every step of each job up to its last token-holding step, in order, by what
 * it is. The image builds stand before the frozen install: they are built from
 * the checkout, before an install has written to the runner's tree.
 */
const STEPS_THROUGH_LAST_TOKEN_STEP = {
  "rc-verify": [
    "refRefusal",
    "actions/checkout",
    "jdx/mise-action",
    "refuse",
    "webImage",
    "backendImage",
    "frozenInstall",
    "install",
  ],
  migrate: [
    "actions/checkout",
    "jdx/mise-action",
    "toolchainSanity",
    "refuse",
    "frozenInstall",
    "install",
  ],
};

/**
 * What a step that holds no token is, when it may run before one that does:
 * the name of its action or of its body's shape. Red on any other step, and on
 * a step that carries a key beyond its action and `with`, or its name and body
 * — a condition, a tolerated red, a shell, a directory or an `env` of its own.
 */
function stepBeforeTokenStep(step, label) {
  if (Object.hasOwn(step, "uses")) {
    const action = ACTIONS_BEFORE_TOKEN_STEP.find(({ uses }) => uses.test(step.uses));
    assert.ok(action, `${label}: an action other than the checkout and the toolchain setup`);
    assert.deepEqual(Object.keys(step).sort(), ["uses", "with"], label);
    assert.deepEqual(step.with, action.with, label);
    return step.uses.split("@")[0];
  }
  assert.ok(
    ["run", "name,run"].includes(Object.keys(step).sort().join(",")),
    `${label}: a body, with or without a name, and no other key: ${Object.keys(step).join(", ")}`,
  );
  assert.doesNotMatch(step.run, OTHER_LINE_BREAK, `${label}: a control character in the body`);
  const lines = commandLines(step.run);
  const shape = Object.entries(SHAPES_BEFORE_TOKEN_STEP).find(
    ([, patterns]) =>
      patterns.length === lines.length && patterns.every((pattern, at) => pattern.test(lines[at])),
  );
  assert.ok(
    shape,
    `${label}: dependency code may run here, on the runner a token-holding step then uses — only the ref refusal, the toolchain sanity and the frozen install without scripts may: ${lines.map((l) => l.slice(0, 60)).join(" | ")}`,
  );
  return shape[0];
}

/**
 * A `run:` body's command lines: blank lines and whole-line comments dropped.
 * Only what bash itself skips before a word — a space or a tab — is stripped,
 * so a line that starts with any other character is read as a command.
 */
const commandLines = (run) =>
  run
    .split("\n")
    .map((line) => line.replace(/^[ \t]+|[ \t]+$/g, ""))
    .filter((line) => line !== "" && !line.startsWith("#"));

test("the registry token is handed to nine steps' env, deploy-prod.yml's six run the refusal, the install or an image build alone, and no dependency code runs before them", () => {
  const documents = definitions();
  assert.deepEqual(tokenReaders(documents), TOKEN_HOLDERS);
  for (const [, document] of Object.entries(documents)) {
    assert.ok(document !== null && typeof document === "object", "every definition parses");
  }
  assert.ok(Object.keys(documents).length >= 20, "the walk reads the repository's definitions");
  assert.ok(Object.keys(documents).includes(".github/actions/setup/action.yml"));
  // What interprets a body is the runner's bash: no `defaults` names another.
  assert.equal(deploy.defaults, undefined);
  for (const [jobName, shapes] of Object.entries(TOKEN_STEPS)) {
    const job = deploy.jobs[jobName];
    assert.equal(job.defaults, undefined, `${jobName} carries defaults`);
    const holders = job.steps.filter((step) => readsToken(JSON.stringify(step)));
    assert.equal(
      holders.length,
      shapes.length,
      `${jobName}: ${shapes.length} steps hold the token`,
    );
    holders.forEach((step, index) => {
      const label = `${jobName}: "${step.name}" (${shapes[index]})`;
      // A name, the token and a body: no action, no condition, no tolerated
      // red, no shell or directory of its own, no second variable.
      assert.deepEqual(Object.keys(step).sort(), ["env", "name", "run"], label);
      assert.deepEqual(step.env, { [TOKEN_ARG]: TOKEN_EXPRESSION }, label);
      // The line feed is the one line break in a body: a YAML reader that
      // takes another character for one would run what follows it on a
      // comment line, so no other control or separator character is there.
      assert.doesNotMatch(step.run, OTHER_LINE_BREAK, `${label}: a control character in the body`);
      const lines = commandLines(step.run);
      const shape = TOKEN_STEP_SHAPES[shapes[index]];
      assert.equal(
        lines.length,
        shape.length,
        `${label} runs ${shape.length} command lines: ${lines.map((l) => l.slice(0, 40)).join(" | ")}`,
      );
      lines.forEach((line, at) => {
        assert.match(line, shape[at], `${label} line ${at + 1}`);
      });
      if (shapes[index] === "install") assertNpmrcIsRegistryAndTokenOnly(step.run, label);
    });
    // Every step of the job up to its last token-holding step, whatever its
    // position: a step added between two token-holding steps is read too.
    const last = job.steps.lastIndexOf(holders.at(-1));
    const through = job.steps
      .slice(0, last + 1)
      .map((step) =>
        holders.includes(step)
          ? shapes[holders.indexOf(step)]
          : stepBeforeTokenStep(step, `${jobName}: "${step.name ?? step.uses ?? step.run}"`),
      );
    // The exact sequence, so a walk over nothing is red and a permitted step
    // moved across a token-holding step is too.
    assert.deepEqual(
      through,
      STEPS_THROUGH_LAST_TOKEN_STEP[jobName],
      `${jobName}: the steps up to the last token-holding step`,
    );
    assert.ok(
      through.length - holders.length >= 3,
      `${jobName}: the walk reads the steps before the token`,
    );
  }
});

// --- the called workflows' registry token ------------------------------------
// A caller hands `registry-token` so that pnpm can read private packages. It is
// read in the `env` of the two steps whose own command asks the registry: the
// one that judges the harness pin's age, and the install of `automerge.yml`.
// It is never in a job's or a workflow's `env`, in no third step, and nowhere
// in `pr-title.yml`, which a pull request starts (ADR-0209). The list names a
// job and a variable, not a step: a token moved onto another step of the same
// job leaves it equal, and fails the registry read in the caller.

const CALLED_REGISTRY_SECRET = "registry-token";
const calledStepEnv = (file, job, variable) =>
  [`.github/workflows/${file}`, "jobs", job, "steps[]", "env", variable].join(" > ");

/** The two holders: the pin's age of `renovate-liveness.yml` and the install of `automerge.yml`. */
const CALLED_REGISTRY_HOLDERS = [
  calledStepEnv("renovate-liveness.yml", "probe", "NODE_AUTH_TOKEN"),
  calledStepEnv("automerge.yml", "automerge", "NODE_AUTH_TOKEN"),
].sort();

test("the called workflows' registry token is handed to two steps' env and nothing else", () => {
  assert.deepEqual(tokenReaders(definitions(), CALLED_REGISTRY_SECRET), CALLED_REGISTRY_HOLDERS);
});

/** A health endpoint on loopback answering `{ edition }` at `path`; set `.edition` to change it. */
async function healthEndpoint(path, edition) {
  const endpoint = { edition, asked: 0 };
  const server = createServer((request, response) => {
    if (request.url !== path) {
      response.writeHead(404).end();
      return;
    }
    endpoint.asked += 1;
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ status: "ok", edition: endpoint.edition }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  endpoint.url = `http://127.0.0.1:${server.address().port}`;
  endpoint.close = () => new Promise((resolve) => server.close(resolve));
  return endpoint;
}

test("deploy-prod.yml smoke: the edition step, run, asks production's backend too, and a backend on another edition is red", async () => {
  const edition = deploySteps("smoke").find(({ run }) =>
    run.includes("scripts/check-app-edition.mjs"),
  );
  assert.ok(edition, "a step runs the edition check");
  const web = await healthEndpoint("/api/health", "ee");
  const backend = await healthEndpoint("/health", "community");
  try {
    // The job's own URLs and version, pointed at the two endpoints here.
    const env = { WEB_URL: web.url, BACKEND_URL: backend.url, MW_EE_VERSION: "1.2.3" };
    const red = await runStepBody(edition.run, env);
    assert.equal(red.status, 1, `the backend answers community under an EE release: ${red.stderr}`);
    assert.equal(backend.asked, 1, "the backend was asked");
    backend.edition = "ee";
    const green = await runStepBody(edition.run, env);
    assert.equal(green.status, 0, `both answer ee: ${green.stderr}`);
  } finally {
    await Promise.all([web.close(), backend.close()]);
  }
});
