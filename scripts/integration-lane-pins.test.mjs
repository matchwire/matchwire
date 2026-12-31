// The Vitest integration lanes hold their product variables unset, and one
// switch on (docs/decisions/0125). The repo-root .env is maintainer-owned and differs
// per machine; `just` loads it into every recipe, and a product function that
// defaults to `process.env` reads whatever the lane's worker inherited. CI has
// no .env, so a lane that trusts its environment is green there and red only
// on the machine that configures mail.
//
// Three things keep that from coming back, and this file holds all three:
//
//   - ONE definition, `packages/db/src/testing/lane-env.ts`, names the
//     variables and their value (empty, which the product reads as unset —
//     or, for a switch the lanes hold on, the one value it is held at);
//   - EVERY lane — every workspace package with a `test:int` script, found by
//     walking the workspace, never a list kept here — hands that definition to
//     Vitest's `test.env` in the config its script runs, and names none of the
//     variables itself;
//   - EVERY workflow step whose command runs `test:int` carries a decoy for
//     every variable held unset, so CI is a configured machine: in a lane whose
//     suites depend on the variables, a pin that stops working turns those
//     suites red on the PR that broke it. A decoy is never deliverable: a
//     loopback SMTP URL, an `.invalid` sender.
//
// The configs are read with the TypeScript parser and the workflows with the
// YAML parser, so a pin quoted in a comment is not a pin. The checkers are
// pure functions over a `read(path)` seam: every failure mode is a standing
// fixture case over the real tree with one thing changed.
//
// What this does not reach, by construction. A lane is a package with a
// `test:int` script, and a workflow step runs one when its command says
// `test:int`: a lane under another script name, a script that points Vitest
// elsewhere (`--root`), a step that reaches Vitest another way (`exec vitest
// run --config …`, a script file, a name taken from a matrix) and a step that
// empties its own decoy inside `run:` are outside the walk. Inside a lane the
// walk reads the config and the setup files it names for the variables'
// SPELLING: a name assembled at run time, a write through another module (a
// setup file's import, a dotenv loader), a nested option that swaps the
// environment and a mutation of the shared object are not seen. None exists
// today. Where a lane's suites depend on the variables — db and web — the
// decoys turn the lane itself red; in the other lanes this file is the only
// net.
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { parse as parseYaml } from "yaml";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const WORKSPACE_DIRS = ["apps", "packages"];
const LANE_SCRIPT = "test:int";
const DEFINITION = "packages/db/src/testing/lane-env.ts";
const DEFINITION_NAME = "INTEGRATION_LANE_ENV";
const DEFINITION_SPECIFIER = "@matchwire/db/testing/lane-env";
/** Directories whose YAML can hold a step: workflows, and the composite actions they call. */
const WORKFLOW_DIRS = [".github/workflows", ".github/actions"];
const RUNS_LANE = /\btest:int\b/;
const LOOPBACK_HOSTS = ["127.0.0.1", "localhost", "[::1]"];

/**
 * What a decoy for each listed variable must be. A variable added to the
 * definition without a rule here is red: its decoy's shape is a decision.
 */
const DECOY_RULES = {
  MW_SMTP_URL: (value) => {
    let url;
    try {
      url = new URL(value);
    } catch {
      return "is not a URL";
    }
    if (!["smtp:", "smtps:"].includes(url.protocol)) return "is not an SMTP URL";
    if (!LOOPBACK_HOSTS.includes(url.hostname)) return "does not point at loopback";
    if (url.username !== "" || url.password !== "") return "carries credentials";
    return undefined;
  },
  MW_SMTP_FROM: (value) =>
    /^[^@\s]+@([\w-]+\.)*invalid$/.test(value)
      ? undefined
      : "is not an address under the reserved `.invalid` domain",
};

/**
 * The one kind of entry that is not empty: a switch the lanes hold ON, with
 * the value it is held at. It needs no decoy — a decoy makes CI look
 * configured so that a broken pin shows, and a switch is right when set.
 */
const LANE_SWITCHES = {
  MW_POOL_REENTRY_GUARD: "1",
};

const parseTs = (path, source) =>
  ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

/** Every node of `root`, depth first. */
function* nodes(root) {
  yield root;
  for (const child of root.getChildren()) yield* nodes(child);
}

const propertyNamed = (object, name) =>
  object.properties.find(
    (each) =>
      ts.isPropertyAssignment(each) &&
      (ts.isIdentifier(each.name) || ts.isStringLiteral(each.name)) &&
      each.name.text === name,
  );

/**
 * The definition's `[name, value]` pairs, read from its object literal.
 * Findings for a missing literal, an entry that is not `NAME: "<string>"`
 * a value that is not empty and a switch held at another value.
 */
export function definitionEntries(source) {
  const findings = [];
  const entries = [];
  const file = parseTs(DEFINITION, source);
  let literal;
  for (const node of nodes(file)) {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === DEFINITION_NAME
    ) {
      let value = node.initializer;
      while (value && (ts.isAsExpression(value) || ts.isSatisfiesExpression(value))) {
        value = value.expression;
      }
      if (value && ts.isObjectLiteralExpression(value)) literal = value;
    }
  }
  if (!literal) {
    return {
      entries,
      findings: [`${DEFINITION} must keep \`${DEFINITION_NAME}\` as an object literal`],
    };
  }
  for (const property of literal.properties) {
    if (
      !ts.isPropertyAssignment(property) ||
      !ts.isIdentifier(property.name) ||
      !ts.isStringLiteral(property.initializer)
    ) {
      findings.push(
        `${DEFINITION}: every entry of ${DEFINITION_NAME} is \`NAME: ""\` — \`${property.getText()}\` is not`,
      );
      continue;
    }
    entries.push([property.name.text, property.initializer.text]);
    const held = LANE_SWITCHES[property.name.text];
    if (held !== undefined && property.initializer.text !== held) {
      findings.push(
        `${DEFINITION}: ${property.name.text} is a switch the lanes hold at ${JSON.stringify(held)}`,
      );
    } else if (held === undefined && property.initializer.text !== "") {
      findings.push(
        `${DEFINITION}: ${property.name.text} must be EMPTY — empty reads as unset, a stub reads as configured`,
      );
    }
  }
  if (entries.length === 0) findings.push(`${DEFINITION}: ${DEFINITION_NAME} names no variable`);
  for (const name of Object.keys(LANE_SWITCHES)) {
    if (!entries.some(([listed]) => listed === name)) {
      findings.push(`${DEFINITION}: ${name} is a switch the lanes hold on — it is missing`);
    }
  }
  return { entries, findings };
}

/** The workspace packages that have a `test:int` script: `{ dir, script }`, sorted. */
export function lanePackages(root) {
  const lanes = [];
  for (const parent of WORKSPACE_DIRS) {
    if (!existsSync(join(root, parent))) continue;
    for (const entry of readdirSync(join(root, parent), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const manifestPath = join(root, parent, entry.name, "package.json");
      if (!existsSync(manifestPath)) continue;
      const script = JSON.parse(readFileSync(manifestPath, "utf8")).scripts?.[LANE_SCRIPT];
      if (typeof script === "string") lanes.push({ dir: posix.join(parent, entry.name), script });
    }
  }
  return lanes.sort((a, b) => a.dir.localeCompare(b.dir));
}

/** The config file a `test:int` script hands to Vitest, relative to the package. */
export function laneConfigPath(script) {
  const commands = script.split("&&").map((each) => each.trim());
  const vitest = commands.filter((each) => /^vitest run\b/.test(each));
  if (vitest.length !== 1) return undefined;
  const config = /\s(?:--config|-c)[= ](\S+)/.exec(vitest[0]);
  return config ? config[1] : "vitest.config.ts";
}

/**
 * Findings for one lane: its script names one Vitest config, that config
 * imports the shared definition and gives it to `test.env`, and neither the
 * config nor a setup file it names spells a listed variable itself.
 */
export function laneFindings({ dir, script }, names, read) {
  const configName = laneConfigPath(script);
  if (configName === undefined) {
    return [
      `${dir}: \`${LANE_SCRIPT}\` must run exactly one \`vitest run\` — got ${JSON.stringify(script)}`,
    ];
  }
  const configPath = posix.join(dir, configName);
  const source = read(configPath);
  if (source === undefined) return [`${configPath}: the lane's config does not exist`];
  const findings = [];
  const file = parseTs(configPath, source);

  // The import: the shared name, unaliased, from the shared definition.
  const imported = file.statements.some((statement) => {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) {
      return false;
    }
    const specifier = statement.moduleSpecifier.text;
    const fromDefinition =
      specifier === DEFINITION_SPECIFIER ||
      (specifier.startsWith(".") &&
        posix.join(dir, specifier).replace(/\.ts$/, "") === DEFINITION.replace(/\.ts$/, ""));
    const bindings = statement.importClause?.namedBindings;
    return (
      fromDefinition &&
      statement.importClause?.isTypeOnly !== true &&
      bindings !== undefined &&
      ts.isNamedImports(bindings) &&
      bindings.elements.some(
        (each) =>
          each.name.text === DEFINITION_NAME && each.propertyName === undefined && !each.isTypeOnly,
      )
    );
  });
  if (!imported) {
    findings.push(
      `${configPath} must import ${DEFINITION_NAME} from ${DEFINITION_SPECIFIER} — a lane without the shared pin inherits the machine's .env`,
    );
  }

  // `export default defineConfig({ test: { env: … } })`, and nothing cleverer.
  const exported = file.statements.find(
    (statement) => ts.isExportAssignment(statement) && !statement.isExportEquals,
  )?.expression;
  // The callee is Vitest's own `defineConfig`: a wrapper could rewrite `test`.
  const fromVitest = file.statements.some(
    (statement) =>
      ts.isImportDeclaration(statement) &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      statement.moduleSpecifier.text === "vitest/config" &&
      statement.importClause?.isTypeOnly !== true &&
      statement.importClause?.namedBindings !== undefined &&
      ts.isNamedImports(statement.importClause.namedBindings) &&
      statement.importClause.namedBindings.elements.some(
        (each) =>
          each.name.text === "defineConfig" && each.propertyName === undefined && !each.isTypeOnly,
      ),
  );
  const options =
    fromVitest &&
    exported &&
    ts.isCallExpression(exported) &&
    ts.isIdentifier(exported.expression) &&
    exported.expression.text === "defineConfig" &&
    exported.arguments.length === 1
      ? exported.arguments[0]
      : undefined;
  const testOptions =
    options && ts.isObjectLiteralExpression(options)
      ? propertyNamed(options, "test")?.initializer
      : undefined;
  if (!testOptions || !ts.isObjectLiteralExpression(testOptions)) {
    findings.push(
      `${configPath} must be \`export default defineConfig({ test: { … } })\` with a literal \`test\` — this walk reads no other shape`,
    );
    return findings;
  }
  const env = propertyNamed(testOptions, "env")?.initializer;
  const isShared = (node) => ts.isIdentifier(node) && node.text === DEFINITION_NAME;
  // The shared object itself, or a literal that spreads it LAST: a property
  // after the spread could put a value back.
  const last = env && ts.isObjectLiteralExpression(env) ? env.properties.at(-1) : undefined;
  const applied =
    env !== undefined &&
    (isShared(env) ||
      (last !== undefined && ts.isSpreadAssignment(last) && isShared(last.expression)));
  if (!applied) {
    findings.push(
      `${configPath}: \`test.env\` must be ${DEFINITION_NAME} or end with \`...${DEFINITION_NAME}\` — the lane's workers must start with the listed variables unset`,
    );
  }
  // Both objects are read key by key, so both are plain: a spread or a
  // computed key could carry a second `test` or `env` past this walk, and a
  // key written twice lets the later one win.
  for (const [object, label, key] of [
    [options, "the config object", "test"],
    [testOptions, "`test`", "env"],
  ]) {
    const named = (each) =>
      ts.isPropertyAssignment(each) &&
      (ts.isIdentifier(each.name) || ts.isStringLiteral(each.name));
    for (const each of object.properties) {
      if (!named(each)) {
        findings.push(
          `${configPath}: ${label} must be \`name: value\` entries only — \`${each.getText().split("\n")[0]}\` is not one`,
        );
      }
    }
    const count = object.properties.filter((each) => named(each) && each.name.text === key).length;
    if (count > 1) findings.push(`${configPath}: \`${key}\` is written ${count} times`);
  }

  // No local spelling: the config, and every setup file it names.
  const setupPaths = [];
  for (const key of ["setupFiles", "globalSetup"]) {
    const value = propertyNamed(testOptions, key)?.initializer;
    if (value === undefined) continue;
    const elements = ts.isArrayLiteralExpression(value) ? value.elements : [value];
    for (const element of elements) {
      if (ts.isStringLiteral(element) && element.text.startsWith(".")) {
        setupPaths.push(posix.join(dir, element.text));
      } else {
        findings.push(
          `${configPath}: \`${key}\` must list relative paths as string literals — \`${element.getText()}\` is not one`,
        );
      }
    }
  }
  for (const path of [configPath, ...setupPaths]) {
    const text = path === configPath ? source : read(path);
    if (text === undefined) {
      findings.push(`${path}: named by ${configPath} and missing`);
      continue;
    }
    for (const node of nodes(parseTs(path, text))) {
      const spelled =
        ts.isIdentifier(node) || ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)
          ? node.text
          : undefined;
      if (spelled !== undefined && names.includes(spelled)) {
        findings.push(
          `${path} names ${spelled} itself — the lanes' variables live in ${DEFINITION} and nowhere else`,
        );
      }
    }
  }
  return findings;
}

/** Every `{ where, step }` of one parsed workflow or composite action. */
function stepsOf(path, doc) {
  const out = [];
  for (const [job, body] of Object.entries(doc?.jobs ?? {})) {
    (body?.steps ?? []).forEach((step, index) => {
      out.push({ where: `${path}: job ${job}, step ${index + 1}`, step });
    });
  }
  (doc?.runs?.steps ?? []).forEach((step, index) => {
    out.push({ where: `${path}: step ${index + 1}`, step });
  });
  return out;
}

/** The steps of `documents` (`[path, text]`) whose command runs a lane. */
export function laneSteps(documents) {
  return documents.flatMap(([path, text]) =>
    stepsOf(path, parseYaml(text)).filter(
      ({ step }) => typeof step?.run === "string" && RUNS_LANE.test(step.run),
    ),
  );
}

/** Findings for the workflow steps that run a lane: a decoy, on the step, for every name handed in. */
export function workflowFindings(names, documents) {
  const findings = [];
  for (const name of names) {
    if (DECOY_RULES[name] === undefined) {
      findings.push(
        `${name} is listed in ${DEFINITION} and has no decoy rule in scripts/integration-lane-pins.test.mjs`,
      );
    }
  }
  for (const { where, step } of laneSteps(documents)) {
    for (const name of names) {
      const value = step.env?.[name];
      if (typeof value !== "string" || value === "") {
        findings.push(
          `${where} runs \`${LANE_SCRIPT}\` without a decoy for ${name} on the step — CI must run the lanes as a configured machine`,
        );
        continue;
      }
      const refusal = DECOY_RULES[name]?.(value);
      if (refusal !== undefined) {
        findings.push(`${where}: the decoy for ${name} ${refusal} — a decoy is never deliverable`);
      }
    }
  }
  return findings;
}

/** Every finding over one tree. Empty = green. */
export function findingsFor({ lanes, read, documents }) {
  const definition = read(DEFINITION);
  if (definition === undefined) return [`${DEFINITION} is missing`];
  const { entries, findings } = definitionEntries(definition);
  const names = entries.map(([name]) => name);
  return [
    ...findings,
    ...lanes.flatMap((lane) => laneFindings(lane, names, read)),
    ...workflowFindings(
      names.filter((name) => LANE_SWITCHES[name] === undefined),
      documents,
    ),
  ];
}

// --- the real tree, and the seam the fixtures change it through -----------

const readReal = (path) => {
  const absolute = join(REPO_ROOT, path);
  return existsSync(absolute) ? readFileSync(absolute, "utf8") : undefined;
};

function yamlFilesUnder(relative) {
  const out = [];
  const absolute = join(REPO_ROOT, relative);
  if (!existsSync(absolute)) return out;
  for (const entry of readdirSync(absolute, { withFileTypes: true })) {
    const child = posix.join(relative, entry.name);
    if (entry.isDirectory()) out.push(...yamlFilesUnder(child));
    else if (/\.ya?ml$/.test(entry.name)) out.push(child);
  }
  return out.sort();
}

const real = () => ({
  lanes: lanePackages(REPO_ROOT),
  read: readReal,
  documents: WORKFLOW_DIRS.flatMap(yamlFilesUnder).map((path) => [path, readReal(path)]),
});

/** The real tree with `path` reading as `change(its text)`. */
function withFile(path, change) {
  const input = real();
  const before = input.read(path);
  assert.notEqual(before, undefined, `fixture: ${path} must exist`);
  const after = change(before);
  assert.notEqual(after, before, `fixture: the change to ${path} must change it`);
  return {
    ...input,
    read: (asked) => (asked === path ? after : input.read(asked)),
    documents: input.documents.map(([each, text]) => [each, each === path ? after : text]),
  };
}

function swap(source, from, to) {
  assert.ok(source.includes(from), `fixture: ${JSON.stringify(from)} must exist`);
  return source.replace(from, to);
}

const WEB_CONFIG = "apps/web/vitest.integration.config.ts";
const DB_CONFIG = "packages/db/vitest.config.ts";
const CI = ".github/workflows/ci.yml";
const PIN = `env: { ...${DEFINITION_NAME} },`;

const assertRed = (input, pattern) => {
  const findings = findingsFor(input);
  assert.ok(
    findings.some((each) => pattern.test(each)),
    findings.join("\n") || "green",
  );
};

test("the real tree: every lane applies the shared pin and every CI step carries the decoys", () => {
  assert.deepEqual(findingsFor(real()), []);
});

test("the walk is not vacuous: it finds the lanes, their steps and the listed variables", () => {
  const input = real();
  const { entries } = definitionEntries(input.read(DEFINITION));
  assert.ok(entries.length >= 2, "the definition lists the mail pair at least");
  // Minimum counts allow new lanes and steps while catching a scan that misses
  // existing ones. Lower a minimum only when a lane or step is retired.
  assert.ok(input.lanes.length >= 6, `found ${input.lanes.map((lane) => lane.dir)}`);
  assert.ok(input.lanes.some((lane) => lane.dir === "apps/web"));
  assert.ok(input.lanes.some((lane) => lane.dir === "packages/db"));
  const steps = laneSteps(input.documents);
  assert.ok(steps.length >= 6, `found ${steps.map((step) => step.where)}`);
  assert.ok(steps.some((step) => step.where.startsWith(CI)));
});

test("a lane whose config does not apply the pin is red", () => {
  assertRed(
    withFile(WEB_CONFIG, (source) => swap(source, PIN, "")),
    /apps\/web\/vitest\.integration\.config\.ts: `test\.env` must be INTEGRATION_LANE_ENV/,
  );
});

test("a lane that pins the names locally instead is red", () => {
  assertRed(
    withFile(WEB_CONFIG, (source) =>
      swap(source, PIN, 'env: { MW_SMTP_URL: "", MW_SMTP_FROM: "" },'),
    ),
    /apps\/web\/vitest\.integration\.config\.ts names MW_SMTP_URL itself/,
  );
});

test("a property after the spread, which could put a value back, is red", () => {
  assertRed(
    withFile(WEB_CONFIG, (source) =>
      swap(source, PIN, `env: { ...${DEFINITION_NAME}, ["MW_" + "SMTP_URL"]: "smtp://x" },`),
    ),
    /`test\.env` must be INTEGRATION_LANE_ENV or end with/,
  );
});

test("a spread beside the pin, which could carry a second `env` or `test`, is red", () => {
  assertRed(
    withFile(WEB_CONFIG, (source) => swap(source, PIN, `${PIN}\n    ...{ env: {} },`)),
    /apps\/web\/vitest\.integration\.config\.ts: `test` must be `name: value` entries only/,
  );
  assertRed(
    withFile(DB_CONFIG, (source) => swap(source, "\n});", "\n  ...{ test: {} },\n});")),
    /packages\/db\/vitest\.config\.ts: the config object must be `name: value` entries only/,
  );
});

test("an `env` written twice is red, whichever way the second key is spelled", () => {
  assertRed(
    withFile(WEB_CONFIG, (source) => swap(source, PIN, `${PIN}\n    "env": {},`)),
    /apps\/web\/vitest\.integration\.config\.ts: `env` is written 2 times/,
  );
});

test("a setup file that sets a listed variable is red", () => {
  assertRed(
    withFile(
      "apps/web/app/testing/edition-setup.ts",
      (source) => `${source}\nprocess.env.MW_SMTP_FROM = "someone@example.com";\n`,
    ),
    /apps\/web\/app\/testing\/edition-setup\.ts names MW_SMTP_FROM itself/,
  );
});

test("a config whose default export is not Vitest's own `defineConfig` call is red", () => {
  assertRed(
    withFile(WEB_CONFIG, (source) =>
      swap(source, "export default defineConfig(", "export default withoutEnv("),
    ),
    /apps\/web\/vitest\.integration\.config\.ts must be `export default defineConfig/,
  );
  assertRed(
    withFile(WEB_CONFIG, (source) => swap(source, '"vitest/config"', '"./local-define-config"')),
    /apps\/web\/vitest\.integration\.config\.ts must be `export default defineConfig/,
  );
});

test("a config that imports the name from somewhere else is red", () => {
  assertRed(
    withFile(WEB_CONFIG, (source) =>
      swap(source, `"${DEFINITION_SPECIFIER}"`, '"./app/testing/local-lane-env"'),
    ),
    /apps\/web\/vitest\.integration\.config\.ts must import INTEGRATION_LANE_ENV from @matchwire\/db\/testing\/lane-env/,
  );
});

test("a seventh package that gains a `test:int` script without the pin is red", () => {
  const input = real();
  const dir = "packages/seventh";
  const config = `import { defineConfig } from "vitest/config";
export default defineConfig({ test: { include: ["src/**/*.integration.test.ts"], pool: "forks" } });
`;
  const seventh = {
    ...input,
    lanes: [...input.lanes, { dir, script: "vitest run --config vitest.integration.config.ts" }],
    read: (path) => (path === `${dir}/vitest.integration.config.ts` ? config : input.read(path)),
  };
  const findings = findingsFor(seventh);
  assert.ok(
    findings.some((each) =>
      /packages\/seventh\/vitest\.integration\.config\.ts must import INTEGRATION_LANE_ENV/.test(
        each,
      ),
    ),
    findings.join("\n"),
  );
  assert.ok(
    findings.some((each) =>
      /packages\/seventh\/vitest\.integration\.config\.ts: `test\.env` must be/.test(each),
    ),
    findings.join("\n"),
  );
});

test("the walk itself finds a new lane: a package is a lane by having the script", (t) => {
  // lanePackages over a tree of its own, so the seventh package above is not
  // only a list this file appended to.
  const root = mkdtempSync(join(tmpdir(), "mw-lane-pins-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [dir, scripts] of [
    ["packages/with", { "test:int": "vitest run" }],
    ["packages/without", { test: "vitest run" }],
    ["apps/also", { "test:int": "vitest run --config vitest.integration.config.ts" }],
  ]) {
    mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(join(root, dir, "package.json"), JSON.stringify({ name: dir, scripts }));
  }
  assert.deepEqual(
    lanePackages(root).map((lane) => lane.dir),
    ["apps/also", "packages/with"],
  );
});

test("a script's config is the one it names, and the default when it names none", () => {
  assert.equal(laneConfigPath("node ../../x.mjs && vitest run"), "vitest.config.ts");
  assert.equal(
    laneConfigPath("node ../../x.mjs && vitest run --config vitest.integration.config.ts"),
    "vitest.integration.config.ts",
  );
  assert.equal(laneConfigPath("vitest run --config=a.ts"), "a.ts");
  assert.equal(laneConfigPath("vitest run -c a.ts"), "a.ts");
  assert.equal(laneConfigPath("node run-the-lane.mjs"), undefined);
  assert.equal(laneConfigPath("vitest run --config a.ts && vitest run --config b.ts"), undefined);
});

test("a definition entry that is not empty is red", () => {
  assertRed(
    withFile(DEFINITION, (source) => swap(source, 'MW_SMTP_URL: ""', 'MW_SMTP_URL: "smtp://stub"')),
    /MW_SMTP_URL must be EMPTY/,
  );
});

test("a switch held at another value, or off, is red", () => {
  for (const value of ["", "true"]) {
    assertRed(
      withFile(DEFINITION, (source) =>
        swap(source, 'MW_POOL_REENTRY_GUARD: "1"', `MW_POOL_REENTRY_GUARD: "${value}"`),
      ),
      /MW_POOL_REENTRY_GUARD is a switch the lanes hold at "1"/,
    );
  }
});

test("a switch that left the definition is red", () => {
  assertRed(
    withFile(DEFINITION, (source) => swap(source, '  MW_POOL_REENTRY_GUARD: "1",\n', "")),
    /MW_POOL_REENTRY_GUARD is a switch the lanes hold on — it is missing/,
  );
});

test("a variable added to the definition is red until CI carries its decoy and a rule", () => {
  const input = withFile(DEFINITION, (source) =>
    swap(source, 'MW_SMTP_FROM: "",', 'MW_SMTP_FROM: "",\n  MW_NEXT_ONE: "",'),
  );
  assertRed(input, /MW_NEXT_ONE is listed .* and has no decoy rule/);
  assertRed(input, /ci\.yml: job db-int, step \d+ runs `test:int` without a decoy for MW_NEXT_ONE/);
});

test("a workflow step that runs `test:int` without a decoy is red", () => {
  assertRed(
    withFile(CI, (source) => swap(source, "          MW_SMTP_FROM: decoy@example.invalid\n", "")),
    /ci\.yml: job db-int, step \d+ runs `test:int` without a decoy for MW_SMTP_FROM on the step/,
  );
});

test("an empty decoy is red", () => {
  assertRed(
    withFile(CI, (source) => swap(source, "MW_SMTP_URL: smtp://127.0.0.1:1", 'MW_SMTP_URL: ""')),
    /runs `test:int` without a decoy for MW_SMTP_URL/,
  );
});

test("a decoy that could deliver is red: a host that is not loopback, credentials, a real domain", () => {
  assertRed(
    withFile(CI, (source) =>
      swap(source, "MW_SMTP_URL: smtp://127.0.0.1:1", "MW_SMTP_URL: smtp://mail.example.com:587"),
    ),
    /the decoy for MW_SMTP_URL does not point at loopback/,
  );
  assertRed(
    withFile(CI, (source) =>
      swap(source, "MW_SMTP_URL: smtp://127.0.0.1:1", "MW_SMTP_URL: smtp://user:pass@127.0.0.1:1"),
    ),
    /the decoy for MW_SMTP_URL carries credentials/,
  );
  assertRed(
    withFile(CI, (source) =>
      swap(source, "MW_SMTP_FROM: decoy@example.invalid", "MW_SMTP_FROM: decoy@example.com"),
    ),
    /the decoy for MW_SMTP_FROM is not an address under the reserved `\.invalid` domain/,
  );
});

test("a composite action's step is a step: one that runs the lane without decoys is red", () => {
  const input = real();
  const action = `runs:
  using: composite
  steps:
    - run: pnpm --filter @matchwire/web test:int
      shell: bash
`;
  assertRed(
    { ...input, documents: [...input.documents, [".github/actions/int/action.yml", action]] },
    /\.github\/actions\/int\/action\.yml: step 1 runs `test:int` without a decoy for MW_SMTP_URL/,
  );
});
