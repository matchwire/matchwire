// A dev-only catalog line's minor update merges itself, like a minor of a
// `devDependencies` entry written in a manifest (docs/decisions/0006). Renovate
// cannot tell such a line by its kind — every line of the default catalog has
// the depType `pnpm.catalog.default`, whichever manifest field uses it — so
// renovate.json lists the dev-only lines by name. This holds that list to the
// tree, in both directions:
//
// - a listed name is a line of the default catalog whose every `catalog:` use
//   sits in `devDependencies`. The day a production field starts to use one,
//   its minor would merge with nobody reading it;
// - a default-catalog line used only from `devDependencies` is listed, unless
//   another rule of renovate.json already decides it for every kind of line (a
//   name-keyed minor automerge rule, or a name the npm manager is told to
//   leave alone). A new dev-only line left off the list would sit open and
//   green until a person merged it.
//
// A named catalog (`catalogs.<name>`) has another depType and is outside the
// rule, so its lines are neither listed nor asked for.
//
// The check is a pure function over the three parsed inputs so its failure
// modes are standing tests over fixtures, not a claim made once by hand.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { minimatch } from "minimatch";
import { parse } from "yaml";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DEP_TYPE = "pnpm.catalog.default";
const DEV_FIELD = "devDependencies";
const FIELDS = [DEV_FIELD, "dependencies", "peerDependencies", "optionalDependencies"];
const TEST_FILE = "scripts/renovate-catalog-dev-minor.test.ts";

type Rule = Record<string, unknown>;
type Manifest = { path: string; json: Record<string, unknown> };
type Inputs = { renovate: unknown; workspace: unknown; manifests: Manifest[] };

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/** Renovate's own reading of one `matchPackageNames` entry: `/regex/`, else a glob, case ignored. */
function matchesName(pattern: string, name: string): boolean {
  const regex = /^\/(.*)\/(i?)$/.exec(pattern);
  if (regex) return new RegExp(regex[1] ?? "", regex[2]).test(name);
  return minimatch(name, pattern, { dot: true, nocase: true });
}

const hasOnlyKeys = (rule: Rule, allowed: string[]) =>
  Object.keys(rule).every((key) => key === "description" || allowed.includes(key));

/**
 * A rule that already decides `name`'s minor whatever kind of line carries it:
 * a minor automerge rule keyed on names alone, or the npm manager switched off
 * for that name. A rule narrowed by anything else is not read as covering.
 */
function decidedElsewhere(rules: Rule[], name: string): boolean {
  return rules.some((rule) => {
    if (!strings(rule.matchPackageNames).some((pattern) => matchesName(pattern, name))) {
      return false;
    }
    const automerges =
      hasOnlyKeys(rule, [
        "matchPackageNames",
        "matchUpdateTypes",
        "automerge",
        "minimumReleaseAge",
        "prConcurrentLimit",
      ]) &&
      rule.automerge === true &&
      strings(rule.matchUpdateTypes).includes("minor");
    const switchedOff =
      hasOnlyKeys(rule, ["matchPackageNames", "matchManagers", "enabled"]) &&
      rule.enabled === false &&
      strings(rule.matchManagers).includes("npm");
    return automerges || switchedOff;
  });
}

/** Default-catalog line → the manifest fields that use it through `catalog:`. */
function usesByLine(workspace: unknown, manifests: Manifest[]): Map<string, Map<string, string[]>> {
  const uses = new Map<string, Map<string, string[]>>();
  for (const name of Object.keys(record(record(workspace).catalog))) uses.set(name, new Map());
  for (const manifest of manifests) {
    for (const field of FIELDS) {
      for (const [name, range] of Object.entries(record(manifest.json[field]))) {
        if (range !== "catalog:" && range !== "catalog:default") continue;
        const fields = uses.get(name);
        if (!fields) continue;
        fields.set(field, [...(fields.get(field) ?? []), manifest.path]);
      }
    }
  }
  return uses;
}

function problems({ renovate, workspace, manifests }: Inputs): string[] {
  const rules = (
    Array.isArray(record(renovate).packageRules) ? (record(renovate).packageRules as unknown[]) : []
  ).map(record);
  const own = rules.filter((rule) => strings(rule.matchDepTypes).includes(DEP_TYPE));
  if (own.length !== 1) {
    return [`renovate.json has ${own.length} packageRules keyed on ${DEP_TYPE}, expected 1`];
  }
  const rule = own[0] as Rule;
  const found: string[] = [];

  if (JSON.stringify(rule.matchDepTypes) !== JSON.stringify([DEP_TYPE])) {
    found.push(
      `the ${DEP_TYPE} rule's matchDepTypes is ${JSON.stringify(rule.matchDepTypes)}: a second kind of line (an \`overrides\` line carries the child's name) would ride the list`,
    );
  }

  const listed = strings(rule.matchPackageNames);
  if (!Array.isArray(rule.matchPackageNames) || listed.length === 0) {
    found.push(
      `the ${DEP_TYPE} rule lists no names: without matchPackageNames it reaches every line of the catalog, production ones included`,
    );
    return found;
  }
  if (listed.length !== (rule.matchPackageNames as unknown[]).length) {
    found.push(`the ${DEP_TYPE} rule's matchPackageNames holds a value that is not a string`);
  }

  const uses = usesByLine(workspace, manifests);
  for (const name of listed) {
    const fields = uses.get(name);
    if (!fields) {
      found.push(
        `${name} is listed but is not a line of pnpm-workspace.yaml's default catalog (a pattern is not read here: list exact names)`,
      );
      continue;
    }
    if (fields.size === 0) {
      found.push(`${name} is listed but no manifest uses the catalog line: drop it from the list`);
      continue;
    }
    for (const [field, paths] of fields) {
      if (field === DEV_FIELD) continue;
      found.push(
        `${name} is listed as dev-only but ${paths.join(", ")} uses it from ${field}: take it out of the ${DEP_TYPE} rule in renovate.json, so its minor waits for a person`,
      );
    }
  }

  const others = rules.filter((other) => other !== rule);
  for (const [name, fields] of uses) {
    if (fields.size !== 1 || !fields.has(DEV_FIELD)) continue;
    if (listed.includes(name) || decidedElsewhere(others, name)) continue;
    found.push(
      `${name} is a default-catalog line used only from ${DEV_FIELD} and no rule names it: add it to the ${DEP_TYPE} rule's matchPackageNames in renovate.json, or its minor stays open until a person merges it`,
    );
  }
  return found;
}

/** The real tree: the root manifest and one per directory of each `packages:` entry. */
function readTree(root: string): Inputs {
  const workspace = parse(readFileSync(join(root, "pnpm-workspace.yaml"), "utf8"));
  const dirs = ["."];
  for (const entry of strings(record(workspace).packages)) {
    const parent = /^([^*!]+)\/\*$/.exec(entry)?.[1];
    assert.ok(parent, `pnpm-workspace.yaml packages entry ${entry} is not of the form <dir>/*`);
    for (const child of readdirSync(join(root, parent))) dirs.push(`${parent}/${child}`);
  }
  const manifests = dirs
    .map((dir) => join(dir, "package.json"))
    .filter((path) => existsSync(join(root, path)))
    .map((path) => ({ path, json: JSON.parse(readFileSync(join(root, path), "utf8")) }));
  return {
    renovate: JSON.parse(readFileSync(join(root, "renovate.json"), "utf8")),
    workspace,
    manifests,
  };
}

const ownRule = (names: unknown = ["vitest", "tsup"]): Rule => ({
  matchDepTypes: [DEP_TYPE],
  matchPackageNames: names,
  matchUpdateTypes: ["minor"],
  automerge: true,
  minimumReleaseAge: "14 days",
});

const base = (): {
  renovate: { packageRules: Rule[] };
  workspace: Rule;
  manifests: Manifest[];
} => ({
  renovate: {
    packageRules: [
      { matchManagers: ["npm"], matchPackageNames: ["@scope/held"], enabled: false },
      { matchDepTypes: ["devDependencies"], matchUpdateTypes: ["minor"], automerge: true },
      ownRule(),
      {
        matchPackageNames: ["@types/*"],
        matchUpdateTypes: ["minor"],
        automerge: true,
        minimumReleaseAge: "14 days",
      },
      { matchPackageNames: ["vitest", "@types/*"], groupName: "a group" },
    ],
  },
  workspace: {
    catalog: {
      vitest: "^4.0.0",
      tsup: "^8.0.0",
      zod: "^4.0.0",
      yaml: "2.0.0",
      "@types/node": "^22.0.0",
      "@scope/held": "1.0.0",
      unused: "1.0.0",
    },
    catalogs: { express5: { "@types/express": "5.0.0", tsup: "^7.0.0" } },
    overrides: { "next>tsup": "8.0.0" },
  },
  manifests: [
    {
      path: "package.json",
      json: { devDependencies: { vitest: "catalog:", yaml: "catalog:", lefthook: "1.0.0" } },
    },
    {
      path: "apps/web/package.json",
      json: {
        dependencies: { zod: "catalog:", yaml: "catalog:", tsup: "catalog:express5" },
        devDependencies: {
          vitest: "catalog:",
          tsup: "catalog:default",
          "@types/node": "catalog:",
          "@scope/held": "catalog:",
          "@types/express": "catalog:express5",
        },
      },
    },
  ],
});

test("renovate.json lists exactly the dev-only lines of the default catalog", () => {
  const tree = readTree(REPO_ROOT);
  assert.deepEqual(problems(tree), []);
  // The walk found the manifests it is a statement about.
  assert.ok(tree.manifests.length > 10, `${TEST_FILE} read ${tree.manifests.length} manifests`);
});

test("the fixture the failure cases start from is itself clean", () => {
  assert.deepEqual(problems(base()), []);
});

test("a listed name a production field starts to use is refused, per field", () => {
  for (const field of ["dependencies", "peerDependencies", "optionalDependencies"]) {
    const tree = base();
    tree.manifests.push({
      path: "packages/a/package.json",
      json: { [field]: { tsup: "catalog:" } },
    });
    assert.deepEqual(problems(tree), [
      `tsup is listed as dev-only but packages/a/package.json uses it from ${field}: take it out of the ${DEP_TYPE} rule in renovate.json, so its minor waits for a person`,
    ]);
  }
});

test("a dev-only line of the default catalog that no rule names is refused", () => {
  const dropped = base();
  dropped.renovate.packageRules[2] = ownRule(["vitest"]);
  const message = (name: string) =>
    `${name} is a default-catalog line used only from ${DEV_FIELD} and no rule names it: add it to the ${DEP_TYPE} rule's matchPackageNames in renovate.json, or its minor stays open until a person merges it`;
  assert.deepEqual(problems(dropped), [message("tsup")]);

  const added = base();
  added.workspace.catalog = { ...record(added.workspace.catalog), jsdom: "^29.0.0" };
  added.manifests[0]?.json.devDependencies &&
    Object.assign(added.manifests[0].json.devDependencies, { jsdom: "catalog:" });
  assert.deepEqual(problems(added), [message("jsdom")]);
});

test("a rule narrowed by more than names does not stand in for the list", () => {
  // Without the name-keyed minor rule and the npm switch-off, their lines are asked for.
  const tree = base();
  tree.renovate.packageRules[0] = { ...tree.renovate.packageRules[0], enabled: true };
  tree.renovate.packageRules[3] = { ...tree.renovate.packageRules[3], matchDepTypes: ["x"] };
  assert.deepEqual(
    problems(tree).map((problem) => problem.split(" ")[0]),
    ["@types/node", "@scope/held"],
  );
});

test("an empty list, a missing list and a missing rule are refused", () => {
  const noNames = `the ${DEP_TYPE} rule lists no names: without matchPackageNames it reaches every line of the catalog, production ones included`;
  const empty = base();
  empty.renovate.packageRules[2] = ownRule([]);
  assert.deepEqual(problems(empty), [noNames]);

  const missing = base();
  const { matchPackageNames: _dropped, ...rest } = ownRule();
  missing.renovate.packageRules[2] = rest;
  assert.deepEqual(problems(missing), [noNames]);

  const noRule = base();
  noRule.renovate.packageRules.splice(2, 1);
  assert.deepEqual(problems(noRule), [
    `renovate.json has 0 packageRules keyed on ${DEP_TYPE}, expected 1`,
  ]);
  assert.deepEqual(problems({ ...base(), renovate: {} }), [
    `renovate.json has 0 packageRules keyed on ${DEP_TYPE}, expected 1`,
  ]);
});

test("a second depType on the rule is refused", () => {
  const tree = base();
  tree.renovate.packageRules[2] = {
    ...ownRule(),
    matchDepTypes: [DEP_TYPE, "pnpm-workspace.overrides"],
  };
  assert.deepEqual(problems(tree), [
    `the ${DEP_TYPE} rule's matchDepTypes is ["${DEP_TYPE}","pnpm-workspace.overrides"]: a second kind of line (an \`overrides\` line carries the child's name) would ride the list`,
  ]);
});

test("a listed name that is not a used line of the default catalog is refused", () => {
  const tree = base();
  tree.renovate.packageRules[2] = ownRule(["vitest", "tsup", "@types/express", "unused", "v*"]);
  assert.deepEqual(problems(tree), [
    "@types/express is listed but is not a line of pnpm-workspace.yaml's default catalog (a pattern is not read here: list exact names)",
    "unused is listed but no manifest uses the catalog line: drop it from the list",
    "v* is listed but is not a line of pnpm-workspace.yaml's default catalog (a pattern is not read here: list exact names)",
  ]);
});
