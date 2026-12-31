// The files each app image is built from: one table, and the
// `<Dockerfile>.dockerignore` beside each Dockerfile written from it.
//
// Every Dockerfile copies its context whole (`COPY . .`), and BuildKit reads
// `<Dockerfile>.dockerignore` in place of the root `.dockerignore`, so the
// generated file IS the image's tree: exclude everything, re-include the
// table's paths, then close with the root file's exclusions (`node_modules`,
// `dist`, `.env*`, …). A builder that reads no per-Dockerfile file falls back
// to the root `.dockerignore` and builds the whole tree, as before.
//
// An image's paths are its app directory, every workspace package the app's
// build reaches (`turbo run build --filter=<app>` builds the whole
// `workspace:` closure, devDependencies included — image-inputs.test.mjs holds
// the list to the graph from both sides), the files the build or the running
// image reads from outside those directories, and SHARED_INPUTS. An image
// whose build runs the EE peers' build (EE_PEERS) also holds, as `eePeers`,
// the closure of every workspace package the private EE imports
// (scripts/ee-consumed-api.json) that its own closure lacks: an EE build runs
// `turbo run build --filter=<peer>...` over them (ADR-0249). Every
// workspace manifest stays in every image: the install is frozen against a
// lockfile that names every importer, and the backend's pre-deploy `pnpm run`
// (verify-deps-before-run) starts an install it cannot finish when one is
// missing (ADR-0249). So the installed `node_modules` are the whole
// workspace's, as before; only the sources of other apps and packages, and
// the repository's documents, stay out.
//
// The same table chooses docker.yml's jobs (`select`), by what started the run
// (SELECTIONS). A pull request starts the jobs of the images its diff reaches
// (`reached`) except `ee`, which holds the registry token and starts on no
// pull request, and the workflow's `paths` are the union of the lists
// (image-inputs.test.mjs holds the two equal). A push to `main` starts `ee`
// alone, for the app images the push's diff reaches. A manual run starts every
// job. A diff that cannot be read counts as one that reaches every image.
//
//   node scripts/image-inputs.mjs --write                  rewrites the three ignore files
//   node scripts/image-inputs.mjs --select <start>         changed paths on stdin, job outputs on stdout
//   node scripts/image-inputs.mjs --select <start> --all   as if every path had changed, reading nothing
//
// <start> is a key of SELECTIONS: the event's name.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

export const USAGE =
  "usage: node scripts/image-inputs.mjs --write | --select pull_request|push|workflow_dispatch [--all]";

/**
 * In every image: what the install and turbo read with no path to see, the
 * base tsconfig the packages extend, the root manifest the apps read their
 * release from at run time, every workspace manifest (above), and the
 * repository's licence.
 */
export const SHARED_INPUTS = [
  "LICENSE",
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "turbo.json",
  "tsconfig.base.json",
  "apps/*/package.json",
  "packages/*/package.json",
];

/** Read by both app images' EE build RUN (ADR-0249). */
export const EE_PEERS = "scripts/ee-peer-build-filters.mjs";

/**
 * Per image: the Dockerfile, the app directory, the workspace packages its
 * build reaches, the EE's packages beyond them (above), and what it reads
 * from outside those. `verify` marks the images that take the EE build
 * arguments (ADR-0249): docker.yml's `build` job runs the community-edition
 * probe on them, and `residue` and `ee` build them.
 */
export const IMAGES = {
  web: {
    dockerfile: "docker/Dockerfile",
    app: "apps/web",
    packages: [
      "packages/agent",
      "packages/cache",
      "packages/connectors",
      "packages/db",
      "packages/edition",
      "packages/jobs",
      "packages/mail",
      "packages/observability",
      "packages/prompts",
      "packages/rag",
      "packages/schema",
      "packages/sms",
      "packages/storage",
      "packages/vc",
    ],
    eePeers: ["packages/mcp"],
    reads: [EE_PEERS],
    verify: true,
  },
  backend: {
    dockerfile: "apps/backend/Dockerfile",
    app: "apps/backend",
    packages: [
      "packages/agent",
      "packages/cache",
      "packages/connectors",
      "packages/db",
      "packages/edition",
      "packages/evals",
      "packages/jobs",
      "packages/mail",
      "packages/mcp",
      "packages/observability",
      "packages/prompts",
      "packages/rag",
      "packages/schema",
      "packages/sms",
      "packages/storage",
      "packages/vc",
    ],
    eePeers: [],
    // The root `db:migrate` script the pre-deploy runs (railway:predeploy).
    reads: [EE_PEERS, "scripts/db-migrate.mjs"],
    verify: true,
  },
  docs: {
    dockerfile: "apps/docs/Dockerfile",
    app: "apps/docs",
    packages: [],
    eePeers: [],
    // The docs prebuild copies the MCP tool snapshots and the schema
    // contracts into the site (apps/docs/scripts/sync-*.mjs), and `next
    // build`'s type check covers apps/docs/scripts/indexnow-key.test.mts,
    // which imports the IndexNow key rule from the schema package's source.
    reads: [
      "packages/mcp/contracts/tools",
      "packages/schema/contracts",
      "packages/schema/src/boundary/indexnow.ts",
    ],
    // Railway builds it from apps/docs/Dockerfile and it is not part of the
    // self-host compose stack: the entry exists to fail a pull request that
    // breaks the docs build.
    verify: false,
  },
};

/** What `compose-config` reads: the self-host stack's directory. */
export const COMPOSE_DIR = "docker";

/** Paths whose change reaches every job: the workflow, its residue check, this table and the fallback ignore file. */
export const EVERY_JOB = [
  ".github/workflows/docker.yml",
  "scripts/check-image-residue.mjs",
  "scripts/image-inputs.mjs",
  ".dockerignore",
];

const matches = (path, input) =>
  new RegExp(`^${input.replaceAll(".", "\\.").replaceAll("*", "[^/]+")}(?:/|$)`).test(path);

/** Everything that enters `image`'s context, before the root exclusions. */
export function inputsOf(image) {
  const { app, packages, eePeers, reads } = IMAGES[image];
  return [app, ...packages, ...eePeers, ...reads, ...SHARED_INPUTS];
}

export const ignoreFileOf = (image) => `${IMAGES[image].dockerfile}.dockerignore`;

/** The root `.dockerignore`'s exclusions, without its comments and re-inclusions. */
export function rootExclusions(rootIgnore) {
  return rootIgnore
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#") && !line.startsWith("!"));
}

/** The `<Dockerfile>.dockerignore` text for `image`, given the root `.dockerignore`'s text. */
export function renderIgnoreFile(image, rootIgnore) {
  return [
    "# Generated by scripts/image-inputs.mjs — do not edit; run",
    "# `node scripts/image-inputs.mjs --write`. BuildKit reads this file in place of",
    "# the root .dockerignore: everything is excluded, this image's inputs are",
    "# re-included, and the root file's exclusions close the list.",
    "*",
    ...inputsOf(image).map((path) => `!${path}`),
    ...rootExclusions(rootIgnore),
    "",
  ].join("\n");
}

const TARGETS = [...Object.keys(IMAGES), "compose"];

/** The images and `compose` that a change to `path` reaches, in TARGETS order. */
export function reached(path) {
  if (EVERY_JOB.includes(path)) return TARGETS;
  const own = (image) => path === IMAGES[image].dockerfile || path === ignoreFileOf(image);
  const images = Object.keys(IMAGES).filter(
    (image) => own(image) || inputsOf(image).some((input) => matches(path, input)),
  );
  const compose = matches(path, COMPOSE_DIR) && !Object.keys(IMAGES).some(own);
  return compose ? [...images, "compose"] : images;
}

/** The `build` matrix: the entries of the images in `targets`. */
const buildsOf = (targets) =>
  Object.keys(IMAGES)
    .filter((image) => targets.includes(image))
    .map((name) => {
      const { dockerfile, verify } = IMAGES[name];
      return { name, dockerfile, verify };
    });

/** The `residue` and `ee` matrices: the images in `targets` that take the EE build arguments. */
const appsOf = (targets) =>
  buildsOf(targets)
    .filter(({ verify }) => verify)
    .map(({ name, dockerfile }) => ({ name, dockerfile }));

/**
 * docker.yml's `select` outputs by what started the run, for the images and
 * `compose` in `targets`. `ee` is the one job that holds the registry token,
 * so no pull request starts it (ADR-0209). A manual run has no diff to follow
 * and ignores `targets`.
 */
export const SELECTIONS = {
  pull_request: (targets) => ({
    build: buildsOf(targets),
    apps: appsOf(targets),
    compose: targets.includes("compose"),
    ee: [],
  }),
  push: (targets) => ({ build: [], apps: [], compose: false, ee: appsOf(targets) }),
  workflow_dispatch: () => ({ ...SELECTIONS.pull_request(TARGETS), ee: appsOf(TARGETS) }),
};

async function changedTargets() {
  // A synchronous read of a pipe can fail with EAGAIN on a long list.
  const paths = (await text(process.stdin)).split("\n").filter((line) => line !== "");
  return TARGETS.filter((t) => paths.some((p) => reached(p).includes(t)));
}

async function main(args) {
  const [mode, start, all] = args;
  if (
    mode === "--select" &&
    Object.hasOwn(SELECTIONS, start ?? "") &&
    (args.length === 2 || (args.length === 3 && all === "--all"))
  ) {
    const targets = all ? TARGETS : await changedTargets();
    for (const [key, value] of Object.entries(SELECTIONS[start](targets))) {
      console.log(`${key}=${JSON.stringify(value)}`);
    }
    return 0;
  }
  if (args.length !== 1 || args[0] !== "--write") {
    console.error(USAGE);
    return 2;
  }
  const rootIgnore = readFileSync(join(REPO_ROOT, ".dockerignore"), "utf8");
  for (const image of Object.keys(IMAGES)) {
    writeFileSync(join(REPO_ROOT, ignoreFileOf(image)), renderIgnoreFile(image, rootIgnore));
  }
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
