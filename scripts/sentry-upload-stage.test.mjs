// The Sentry token in the web image (ADR-0274), pinned where it is consumed.
// docker/Dockerfile is read stage by stage through the Dockerfile parser: the
// `sentry-upload` stage alone names SENTRY_AUTH_TOKEN, as its ARG and as the
// one expansion that prints `set` and never the value; that stage starts from
// `base` and takes three paths as files — the binary it runs and the release
// name from `sentry-inputs`, a stage of the frozen install where no package's
// code has run, and the web build's output from `build` — and its one RUN is a
// fixed list of commands: the shell's builtins, `find` and the sentry-cli
// binary; no stage continues it with FROM (a stage that did would inherit the
// token); the web build's output leaves /app as the `build` stage's last
// instruction, and the runner, which runs nothing, takes it from
// `sentry-upload` alone, so every image passes the RUN that removes the maps.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { DockerfileParser } from "dockerfile-ast";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DOCKERFILE = "docker/Dockerfile";
const TOKEN_ARG = "SENTRY_AUTH_TOKEN";
const UPLOAD_STAGE = "sentry-upload";
const INPUTS_STAGE = "sentry-inputs";
/** The one spelling a RUN may name the token by: it expands to `set` or to nothing. */
const TOKEN_PRESENCE = `\${${TOKEN_ARG}:+set}`;
const FAILURE_LINE = "[sentry] sourcemap upload failed";

const WEB_BUILD = "/web-build";
const RELEASE_FILE = "/sentry-release";
const CLI_IN_BUILD = "/sentry-cli";
const CLI = "/usr/local/bin/sentry-cli";

/**
 * Instructions grouped by build stage name, each
 * `{ keyword, content, from, flags }`, in order. A flag is not part of an
 * instruction's arguments: `from` is a COPY's `--from` stage, and `flags`
 * holds every flag as written, a RUN's `--mount` among them.
 */
function stages() {
  const dockerfile = DockerfileParser.parse(readFileSync(join(REPO_ROOT, DOCKERFILE), "utf8"));
  const out = new Map();
  let current = null;
  for (const instruction of dockerfile.getInstructions()) {
    const keyword = instruction.getKeyword();
    if (keyword === "FROM") {
      current = instruction.getBuildStage();
      assert.ok(current, `${DOCKERFILE}: every FROM names its stage`);
      out.set(current, { base: instruction.getImageName(), instructions: [] });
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
    out.get(current).instructions.push({
      keyword,
      content: instruction.getArgumentsContent() ?? "",
      from,
      flags,
    });
  }
  return out;
}

const ofKeyword = (instructions, keyword) =>
  instructions.filter((i) => i.keyword === keyword).map((i) => i.content);

/** A RUN's text on one line: continuations joined, runs of blanks folded. */
const oneLine = (run) => run.replace(/\\\n/g, " ").replace(/\s+/g, " ").trim();

/**
 * An instruction as written, its flags included: a RUN pinned by its
 * arguments alone could still mount another stage's files with `--mount`.
 */
const whole = ({ keyword, flags, content }) => [keyword, ...flags, oneLine(content)].join(" ");

/**
 * The inputs stage's RUN, whole: Node reads the root manifest and nothing
 * else, and the binary is named by its path, never by a package's code.
 */
const INPUTS_RUN = [
  `node -p '"v" + require("./package.json").version' > ${RELEASE_FILE}`,
  "&& set -- node_modules/.pnpm/@sentry+cli-linux-*/node_modules/@sentry/cli-linux-*/bin/sentry-cli",
  '&& if [ "$#" -ne 1 ] || [ ! -f "$1" ]; then echo "expected one sentry-cli binary for this platform, found: $*" >&2; exit 1; fi',
  `&& cp "$1" ${CLI_IN_BUILD}`,
].join(" ");

/**
 * The upload stage's RUN, whole. Held to the letter and not by a list of words
 * it must not contain: a dependency's binary called directly is a word no such
 * list names, and it would run where the token is in the environment.
 */
const UPLOAD_RUN = [
  `if [ -n "${TOKEN_PRESENCE}" ] && [ -n "$(find ${WEB_BUILD} -name '*.map' -print -quit)" ]; then`,
  `read -r release < ${RELEASE_FILE}`,
  '&& sentry-cli releases new "$release"',
  `&& sentry-cli sourcemaps upload --release "$release" ${WEB_BUILD}`,
  '&& sentry-cli releases finalize "$release"',
  `|| echo "${FAILURE_LINE}";`,
  "fi;",
  `find ${WEB_BUILD} -name '*.map' -delete`,
].join(" ");

test(`${DOCKERFILE}: ${TOKEN_ARG} is named by the ${UPLOAD_STAGE} stage's ARG and by one expansion that prints no value, nowhere else`, () => {
  const mentions = [...stages()].flatMap(([stage, { instructions }]) =>
    instructions
      // Flags included, in any case: a secret mount names the token too.
      .filter((instruction) => whole(instruction).toUpperCase().includes(TOKEN_ARG))
      .map((instruction) => `${stage}: ${whole(instruction)}`),
  );
  assert.deepEqual(mentions, [
    `${UPLOAD_STAGE}: ARG ${TOKEN_ARG}`,
    `${UPLOAD_STAGE}: RUN ${UPLOAD_RUN}`,
  ]);
});

test(`${DOCKERFILE}: the ${UPLOAD_STAGE} stage starts from base, takes three paths of ${INPUTS_STAGE} and build and runs one RUN`, () => {
  const all = stages();
  const upload = all.get(UPLOAD_STAGE);
  assert.ok(upload, `a stage named ${UPLOAD_STAGE}`);
  assert.equal(upload.base, "base", "not from a stage that holds the tree or its tools");
  assert.deepEqual(
    upload.instructions.map(({ keyword }) => keyword),
    ["ENV", "ENV", "COPY", "COPY", "COPY", "ARG", "RUN"],
    `nothing else in ${UPLOAD_STAGE}`,
  );
  assert.deepEqual(ofKeyword(upload.instructions, "ENV"), [
    "SENTRY_ORG=matchwire",
    "SENTRY_PROJECT=matchwire-web",
  ]);
  assert.deepEqual(
    upload.instructions
      .filter(({ keyword }) => keyword === "COPY")
      .map(({ from, content }) => `${from}: ${content}`),
    [
      `${INPUTS_STAGE}: ${CLI_IN_BUILD} ${CLI}`,
      `${INPUTS_STAGE}: ${RELEASE_FILE} ${RELEASE_FILE}`,
      `build: ${WEB_BUILD} ${WEB_BUILD}`,
    ],
    "the binary and the release name from before any package's code ran, the web build's output: not /app, not node_modules",
  );
  assert.deepEqual(upload.instructions.filter(({ keyword }) => keyword === "RUN").map(whole), [
    `RUN ${UPLOAD_RUN}`,
  ]);
});

test(`${DOCKERFILE}: ${INPUTS_STAGE} continues the frozen install, where no package's code ran, and only names the binary and the release`, () => {
  const all = stages();
  const inputs = all.get(INPUTS_STAGE);
  assert.ok(inputs, `a stage named ${INPUTS_STAGE}`);
  assert.equal(inputs.base, "deps", "the frozen install, where no package script ran");
  assert.deepEqual(inputs.instructions.map(whole), [`RUN ${INPUTS_RUN}`]);
  // What the binary's safety rests on: `deps` copies the tree and installs it
  // without scripts, on a `base` that only enables corepack. A build, a
  // package's script or an environment that preloads code there could rewrite
  // the binary before this stage copied it.
  assert.equal(all.get("deps").base, "base");
  assert.deepEqual(all.get("deps").instructions.map(whole), [
    "COPY . .",
    "RUN pnpm install --frozen-lockfile --ignore-scripts",
  ]);
  assert.deepEqual(all.get("base").instructions.map(whole), [
    "RUN corepack enable",
    "WORKDIR /app",
  ]);
});

test(`${DOCKERFILE}: no stage continues ${UPLOAD_STAGE} with FROM`, () => {
  for (const [stage, { base }] of stages()) {
    assert.notEqual(
      base,
      UPLOAD_STAGE,
      `${stage} starts FROM ${UPLOAD_STAGE} and inherits the token`,
    );
  }
});

test(`${DOCKERFILE}: the web build's output leaves /app after the build, and the runner takes it from ${UPLOAD_STAGE} alone`, () => {
  const all = stages();
  const build = all.get("build").instructions;
  const webBuild = build.findIndex(
    ({ keyword, content }) =>
      keyword === "RUN" && content.includes('pnpm --filter "@matchwire/web..."'),
  );
  assert.notEqual(webBuild, -1, "the web build's RUN");
  assert.ok(
    oneLine(build[webBuild].content).includes('MW_SENTRY_SOURCEMAPS="${VITE_SENTRY_DSN:+1}" pnpm'),
    "the build writes source maps exactly when the browser's Sentry is on",
  );
  const last = build.at(-1);
  assert.ok(build.length - 1 > webBuild, "the output is moved out of /app after the build");
  assert.equal(
    whole(last),
    `RUN mv apps/web/build ${WEB_BUILD}`,
    "by the build stage's last instruction, which does nothing else",
  );

  const runner = all.get("runner").instructions;
  assert.deepEqual(ofKeyword(runner, "ARG"), [], "the runner declares no ARG");
  assert.deepEqual(
    runner.filter(({ keyword }) => keyword === "RUN" || keyword === "ADD"),
    [],
    "the runner runs nothing and adds nothing: a RUN can mount another stage's files",
  );
  assert.deepEqual(
    runner
      .filter(({ keyword }) => keyword === "COPY")
      .map(({ from, content }) => `${from}: ${content}`),
    ["build: /app ./", `${UPLOAD_STAGE}: ${WEB_BUILD} ./apps/web/build`],
    "the tree from the build stage, the web build's output from the upload stage",
  );
});
