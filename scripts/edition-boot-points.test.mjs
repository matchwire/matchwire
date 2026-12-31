// Guard over the boots that load the edition (`loadEdition` from
// `@matchwire/edition`): each one takes the loaded module's additions to the
// core vocabularies in as the very next statements after the load, in one
// fixed order — its notification kinds
// (`installNotificationKinds(getExtensionBundle(notificationKindBundleSlot))`),
// then its API scopes (`installApiScopes(getExtensionBundle(apiScopeBundleSlot))`).
//
// WHY THE NEXT STATEMENTS. Each vocabulary is fixed from its first read on
// (`packages/schema/src/addition-store.ts`). A boot that loads an EE module
// and installs later, or not at all, runs a process whose validators refuse
// the kinds and scopes its own module publishes; one that reads a vocabulary
// between the load and its install makes the install throw only when a module
// adds to it, which no community test would see. The installs are separate
// statements because no package every boot shares reads both
// `@matchwire/edition` and `@matchwire/schema`; the order is pinned so the
// boots are one text.
//
// TWO PINS, both by identity.
//   CENSUS — the source files that NAME a loader at all are exactly the
//     boots below. The loaders are `loadEdition` and the test entry's
//     `loadInlineEdition`, which calls it for its caller. "Name" is any
//     identifier of that text in code (an import, a call, a destructuring, an
//     alias, a re-export, a property access) or a string literal of that text
//     (an element access), as the parser reads it — an escaped spelling
//     (`load\u0045dition`) is the same name. A comment is not a name. Every
//     scanned file is parsed; no text search decides which ones are.
//   SHAPE — in each boot, the loader is named exactly twice (its import from
//     `@matchwire/edition`, un-aliased, and one call), the call is the whole
//     of one statement whose text is pinned below, and the statements after it
//     are the installs, whose texts are pinned too, in their order. Each name
//     the installs are made of is named exactly as often as the pinned texts
//     use it, plus its one import from the package that exports it — so a
//     same-named local stand-in is one naming too many.
//
// READER. The scan set is what git knows under `apps/`, `packages/` and
// `scripts/` — tracked files and untracked ones that are not ignored — so no
// directory name hides a tracked source file, and a build output (ignored) is
// not read. Each file with a JavaScript or TypeScript extension is read by the
// TypeScript parser through the shared `parseSource` (ADR-0190).
//
// OUT OF THE SCAN, by rule and pinned below: tests (`*.test.*`); anything
// under a `testing/` or `__fixtures__/` directory (they boot fakes and pin the community edition,
// and the vocabulary they read is their own file's); `packages/edition/`
// itself (it declares the loaders); and every file that is not JavaScript or
// TypeScript by its extension (an `.mdx` page, a JSON file).
//
// NOT SEEN, and not claimed:
//   - a loader reached without its name: a computed spelling
//     (`edition["load" + "Edition"]`), a third function that wraps the loader
//     and is declared where the scan does not read, a file outside the three
//     roots, a file git ignores;
//   - what surrounds the pinned statements in a boot: a `try` that swallows
//     an install's refusal, a wrapper nobody awaits, a local stand-in for a
//     name INSIDE the pinned load statement, a vocabulary read in a statement
//     before the load. The load and the installs are held; the code around
//     them is review's, and that importing the packages reads no vocabulary
//     is pinned where each vocabulary lives
//     (`packages/schema/src/notification-kinds-install.test.ts`,
//     `packages/schema/src/api-scopes-install.test.ts`).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { parseSource } from "./js-source-view.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const SCAN_ROOTS = ["apps", "packages", "scripts"];
const SOURCE_EXTENSIONS = [".cjs", ".cts", ".js", ".jsx", ".mjs", ".mts", ".ts", ".tsx"];
const DECLARING_PACKAGE = "packages/edition/";
const LOADER = "loadEdition";
const LOADER_PACKAGE = "@matchwire/edition";
/** The test entry's wrapper around the loader: a scanned source file names it nowhere. */
const INLINE_LOADER = "loadInlineEdition";

/** The install statements, the same texts in the same order in every boot. */
const INSTALLS = [
  "installNotificationKinds(getExtensionBundle(notificationKindBundleSlot));",
  "installApiScopes(getExtensionBundle(apiScopeBundleSlot));",
];

/** The names the installs are made of, and the package each is imported from. */
const INSTALL_NAMES = {
  installNotificationKinds: "@matchwire/schema",
  installApiScopes: "@matchwire/schema",
  getExtensionBundle: LOADER_PACKAGE,
  notificationKindBundleSlot: LOADER_PACKAGE,
  apiScopeBundleSlot: LOADER_PACKAGE,
};

/** How many times the pinned install texts use `name`, read by the parser. */
function usesInInstalls(name) {
  return namingsOf(parsed(INSTALLS.join("\n"), "installs.ts"), name).length;
}

/** The boots that load the edition, each with the text of its load statement. */
const BOOTS = {
  "apps/backend/src/edition-boot.ts": "await loadEdition({ host: createHostServices(Sentry) });",
  // The e2e suite's database helper: the seeds drive the data layer's
  // writers, whose after-commit announcements read the edition — community,
  // pinned with an empty env, before the first connection.
  "apps/web-e2e/helpers/db.ts": "await loadEdition({ env: {} });",
  "apps/web/app/edition.server.ts": "await loadEdition({ host: createHostServices(Sentry) });",
  // The acceptance seed drives the same writers from the process env, so a
  // configured EE module reacts to the seeded milestones as in production.
  "packages/db/src/scripts/seed-acceptance.ts": "await loadEdition();",
  // The dev dataset seed, the same way: its publishes read the edition.
  "packages/db/src/scripts/seed-dev-dataset.ts": "await loadEdition();",
  // The operator scripts (`run-task`, `queue-status`) boot through this one
  // function before they read the composed schedule.
  "packages/jobs/src/scripts/queue-shared.ts": "await loadEdition(options);",
  "packages/mcp/src/stdio.ts": "await loadEdition();",
};

/** True for a path the rule leaves out of the scan. */
function isOutOfScan(path) {
  return (
    !SOURCE_EXTENSIONS.some((extension) => path.endsWith(extension)) ||
    /\.test\.[cm]?[jt]sx?$/.test(path) ||
    /(^|\/)(testing|__fixtures__)\//.test(path) ||
    path.startsWith(DECLARING_PACKAGE)
  );
}

/** Every scanned source file git knows under the roots, repo-relative, sorted. */
function scanFiles() {
  const listed = spawnSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", ...SCAN_ROOTS],
    { cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  assert.equal(listed.status, 0, `git ls-files failed: ${listed.stderr}`);
  return [...new Set(listed.stdout.split("\0").filter((path) => path !== ""))]
    .filter((path) => !isOutOfScan(path))
    .sort();
}

/** The parsed file with parent pointers, which `parseSource` does not build. */
function parsed(text, path) {
  const sourceFile = parseSource(text, path);
  const setParents = (node) => {
    ts.forEachChild(node, (child) => {
      child.parent = node;
      setParents(child);
    });
  };
  setParents(sourceFile);
  return sourceFile;
}

/** Every node of `sourceFile` that names `name`: an identifier, or a string literal of that text. */
function namingsOf(sourceFile, name) {
  const found = [];
  const visit = (node) => {
    const isNaming =
      (ts.isIdentifier(node) && node.text === name) ||
      ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
        node.text === name);
    if (isNaming) found.push(node);
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

/** True when `node` is the un-aliased name of an import specifier from `packageName`. */
function isImportOf(node, packageName) {
  const specifier = node.parent;
  if (specifier === undefined || !ts.isImportSpecifier(specifier)) return false;
  if (specifier.propertyName !== undefined || specifier.name !== node) return false;
  const declaration = specifier.parent.parent.parent;
  return (
    ts.isImportDeclaration(declaration) &&
    ts.isStringLiteral(declaration.moduleSpecifier) &&
    declaration.moduleSpecifier.text === packageName
  );
}

/** One line of a statement's text, spaces collapsed. */
function textOf(statement, sourceFile) {
  return statement.getText(sourceFile).replace(/\s+/g, " ");
}

/** Whether a source text names a loader — the loader or its test wrapper — anywhere in code. */
function namesLoader(text, path) {
  const sourceFile = parsed(text, path);
  return [LOADER, INLINE_LOADER].some((name) => namingsOf(sourceFile, name).length > 0);
}

/**
 * What is wrong with one boot file, as sentences; empty when it loads the
 * edition with `loadStatement` and the installs are the statements after it,
 * in their order.
 */
function bootViolations(text, path, loadStatement) {
  const sourceFile = parsed(text, path);
  const violations = [];
  if (namingsOf(sourceFile, INLINE_LOADER).length > 0) {
    violations.push(`names ${INLINE_LOADER}, the test entry's loader`);
  }
  const loaderNamings = namingsOf(sourceFile, LOADER);
  const imports = loaderNamings.filter((node) => isImportOf(node, LOADER_PACKAGE));
  const calls = loaderNamings.filter(
    (node) => ts.isCallExpression(node.parent) && node.parent.expression === node,
  );
  if (loaderNamings.length !== 2 || imports.length !== 1 || calls.length !== 1) {
    violations.push(
      `names ${LOADER} ${loaderNamings.length} time(s): expected its import from ${LOADER_PACKAGE} and one call`,
    );
  }
  for (const [name, packageName] of Object.entries(INSTALL_NAMES)) {
    const namings = namingsOf(sourceFile, name);
    const uses = usesInInstalls(name);
    if (
      namings.length !== uses + 1 ||
      namings.filter((node) => isImportOf(node, packageName)).length !== 1
    ) {
      violations.push(
        `names ${name} ${namings.length} time(s): expected its import from ${packageName} and ${uses} use(s)`,
      );
    }
  }
  const [call] = calls;
  if (call === undefined) return violations;
  // The call's statement: the nearest ancestor that is a statement of a block or of the file.
  let statement = call.parent;
  while (
    statement.parent !== undefined &&
    !ts.isSourceFile(statement.parent) &&
    !ts.isBlock(statement.parent)
  ) {
    statement = statement.parent;
  }
  const statements = statement.parent?.statements ?? [];
  if (textOf(statement, sourceFile) !== loadStatement) {
    violations.push(`loads with \`${textOf(statement, sourceFile)}\`, not \`${loadStatement}\``);
  }
  for (const [offset, install] of INSTALLS.entries()) {
    const next = statements[statements.indexOf(statement) + 1 + offset];
    const text = next === undefined ? "" : textOf(next, sourceFile);
    if (text !== install) {
      violations.push(`statement ${offset + 1} after the load is \`${text}\`, not \`${install}\``);
    }
  }
  return violations;
}

test("the scan set is what git knows under the roots, less what the rule leaves out", () => {
  const files = scanFiles();
  // Above a floor, so an emptied listing cannot pass the census as "no other boot".
  assert.ok(files.length > 1400, `the scan found only ${files.length} files`);
  for (const sentinel of [
    ...Object.keys(BOOTS),
    "apps/backend/src/server.ts",
    "apps/web/app/entry.server.tsx",
    "packages/schema/src/notification.ts",
    "packages/schema/src/api-scope.ts",
    "scripts/js-source-view.mjs",
  ]) {
    assert.ok(files.includes(sentinel), `the scan did not reach ${sentinel}`);
  }
  // The rule, spelled once: what is out, and that a directory's name alone is not.
  for (const out of [
    "apps/backend/src/edition-boot.test.ts",
    "apps/backend/src/testing/edition-setup.ts",
    "packages/edition/src/__fixtures__/module.mjs",
    "packages/edition/src/loader.ts",
    "apps/web/README.md",
  ]) {
    assert.equal(isOutOfScan(out), true, out);
  }
  for (const scanned of [
    "apps/web/app/routes/reports/boot.ts",
    "apps/backend/src/build/boot.ts",
    "apps/backend/src/coverage/boot.ts",
    "packages/jobs/src/dist/boot.mjs",
    "scripts/boot.mjs",
    "apps/web/app/testing-notes.ts",
    // A declaration file is read like any other: a bundler runs one that is imported by path.
    "apps/backend/src/boot.d.ts",
  ]) {
    assert.equal(isOutOfScan(scanned), false, scanned);
  }
});

test("the source files that name the loader are the pinned boots, and each installs the notification kinds and then the API scopes next", () => {
  const naming = [];
  for (const file of scanFiles()) {
    // Every file is parsed: a text search for the name would miss an escaped spelling of it.
    if (namesLoader(readFileSync(join(REPO_ROOT, file), "utf8"), file)) naming.push(file);
  }
  assert.deepEqual(naming, Object.keys(BOOTS));
  for (const [file, loadStatement] of Object.entries(BOOTS)) {
    const text = readFileSync(join(REPO_ROOT, file), "utf8");
    assert.deepEqual(bootViolations(text, file, loadStatement), [], file);
  }
});

test("the census sees the loader under every spelling of its name, and not in a comment", () => {
  const names = (text) => namesLoader(text, "apps/fixture/boot.ts");
  assert.equal(names("// await loadEdition();\n/* loadEdition */ const s = 1;"), false);
  for (const spelling of [
    'import { loadEdition } from "@matchwire/edition";',
    'import { loadEdition as boot } from "@matchwire/edition";\nawait boot();',
    "await edition.loadEdition();",
    'const { loadEdition } = await import("@matchwire/edition");\nawait loadEdition();',
    'const { loadEdition: boot } = await import("@matchwire/edition");\nawait boot();',
    'await edition["loadEdition"]();',
    "await edition[`loadEdition`]();",
    'export { loadEdition as startEdition } from "@matchwire/edition";',
    'import("@matchwire/edition").then(({ loadEdition }) => loadEdition());',
    // An escape in the source is the same name to the parser.
    'import { load\\u0045dition as boot } from "@matchwire/edition";\nawait boot();',
    "await edition.load\\u0045dition();",
    'await edition["load\\x45dition"]();',
    // The test entry's wrapper loads the edition for its caller.
    'import { loadInlineEdition } from "@matchwire/edition/testing";\nawait loadInlineEdition(() => {});',
    'const { loadInlineEdition: boot } = await import("@matchwire/edition/testing");',
  ]) {
    assert.equal(names(spelling), true, spelling);
  }
});

test("a boot's shape is held to the pinned load statement and the installs right after it, in their order", () => {
  const imports =
    'import { apiScopeBundleSlot, getExtensionBundle, loadEdition, notificationKindBundleSlot } from "@matchwire/edition";\n' +
    'import { installApiScopes, installNotificationKinds } from "@matchwire/schema";\n';
  const load = "await loadEdition();";
  const [KINDS, SCOPES] = INSTALLS;
  const BOTH = `${KINDS}\n${SCOPES}`;
  const check = (body) => bootViolations(`${imports}${body}`, "apps/fixture/boot.ts", load);

  // The shape itself, at the top of a file and inside a function.
  assert.deepEqual(check(`${load}\n${BOTH}`), []);
  assert.deepEqual(
    check(`export async function start() {\n  ${load}\n  ${KINDS}\n  ${SCOPES}\n}`),
    [],
  );

  const refused = (body, sentence) => {
    const violations = check(body);
    assert.ok(
      violations.some((violation) => sentence.test(violation)),
      `${body}\n→ ${JSON.stringify(violations)}`,
    );
  };
  // Each statement after the load is held to its pinned install, in order:
  // none there, the two in the other order, a statement between them.
  refused(load, /statement 1 after the load is ``, not `installNotificationKinds/);
  refused(`${load}\n${SCOPES}\n${KINDS}`, /statement 1 after the load is `installApiScopes/);
  refused(
    `${load}\n${KINDS}\nconsole.info(1);\n${SCOPES}`,
    /statement 2 after the load is `console/,
  );
  // An install of something else.
  refused(
    `${load}\ninstallNotificationKinds(getExtensionBundle(otherSlot));\n${SCOPES}`,
    /statement 1 after the load is `installNotificationKinds\(getExtensionBundle\(otherSlot/,
  );
  refused(
    `${load}\n${KINDS}\ninstallApiScopes(getExtensionBundle(notificationKindBundleSlot));`,
    /statement 2 after the load is `installApiScopes\(getExtensionBundle\(notificationKindBundleSlot/,
  );
  // A load statement that is not the pinned one: other arguments, a read
  // riding inside it, a deferred call with the installs "next" to its definition.
  refused(`await loadEdition({ env: {} });\n${BOTH}`, /loads with `await loadEdition\(\{ env/);
  refused(`await loadEdition(apiScopes());\n${BOTH}`, /loads with `await loadEdition\(apiSc/);
  refused(`const load = () => loadEdition();\n${BOTH}\nawait load();`, /loads with `const load/);
  // The test entry's loader beside the real one.
  refused(
    `import { loadInlineEdition } from "@matchwire/edition/testing";\n${load}\n${BOTH}`,
    /names loadInlineEdition/,
  );
  // The loader under a second name, and a stand-in for a name of an install.
  refused(`const boot = loadEdition;\n${load}\n${BOTH}`, /names loadEdition 3 time/);
  refused(
    `function installNotificationKinds() {}\n${load}\n${BOTH}`,
    /names installNotificationKinds 3 time/,
  );
  refused(`function installApiScopes() {}\n${load}\n${BOTH}`, /names installApiScopes 3 time/);
  refused(
    `const bundle = getExtensionBundle;\n${load}\n${BOTH}`,
    /names getExtensionBundle 4 time\(s\): expected its import from @matchwire\/edition and 2 use/,
  );
  // A name of an install imported from a package that does not own it.
  for (const name of ["installNotificationKinds", "installApiScopes"]) {
    const other = name === "installApiScopes" ? "installNotificationKinds" : "installApiScopes";
    assert.ok(
      bootViolations(
        'import { apiScopeBundleSlot, getExtensionBundle, loadEdition, notificationKindBundleSlot } from "@matchwire/edition";\n' +
          `import { ${other} } from "@matchwire/schema";\n` +
          `import { ${name} } from "./local";\n${load}\n${BOTH}`,
        "apps/fixture/boot.ts",
        load,
      ).some((violation) =>
        new RegExp(`${name} 2 time\\(s\\): expected its import from @matchwire/schema`).test(
          violation,
        ),
      ),
      name,
    );
  }
  assert.ok(
    bootViolations(
      'import { apiScopeBundleSlot, getExtensionBundle, loadEdition as boot, notificationKindBundleSlot } from "@matchwire/edition";\n' +
        `import { installApiScopes, installNotificationKinds } from "@matchwire/schema";\nawait boot();\n${BOTH}`,
      "apps/fixture/boot.ts",
      load,
    ).some((violation) => /names loadEdition 1 time/.test(violation)),
  );
});
