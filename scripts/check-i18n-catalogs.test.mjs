// Acceptance coverage for canonical-locale completeness, ICU validation, the hard-coded Japanese copy check,
// Intl boundaries, e2e copy agreement, and real `i18next-cli extract --ci` catalog drift detection.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const {
  CATALOG_LOCALES,
  E2E_ASSERTION_CALLS,
  E2E_COPY_BASELINE_FILE,
  E2E_COPY_LOCALE,
  E2E_COPY_SCAN_DIR,
  FALLBACK_TERMINAL_LOCALE,
  ICU_ARGUMENT_PARITY_BASELINE,
  LOCALES_DIR,
  SCAN_DIR,
  checkCatalogShape,
  checkE2eCopyAgreement,
  checkHardcodedJapanese,
  checkI18nCatalogs,
  checkRetiredScoutVocab,
  checkTabTitlesTranslated,
  RETIRED_SCOUT_VOCAB_NAMESPACES,
  RETIRED_SCOUT_VOCAB_TOKENS,
  checkIcuArgumentParity,
  checkIntlFormatting,
  checkIcuSyntax,
  checkJaDashExplanation,
  checkEnDashExplanation,
  checkJaInsertedExplanation,
  checkJaSpacing,
  checkZhDashExplanation,
  checkZhHalfwidthPunctuation,
  checkZhInsertedExplanation,
  checkTerminalCompleteness,
  countJapaneseCopyLines,
  extractE2eCopyLiterals,
  flattenCatalog,
  loadCatalogs,
  listE2eCopyFiles,
  listScanFiles,
  matchesCatalogCopy,
  stripComments,
} = await import("./check-i18n-catalogs.mjs");

// --- fixture plumbing --------------------------------------------------------

function makeTree(t) {
  const root = mkdtempSync(join(tmpdir(), "i18n-catalogs-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, SCAN_DIR, "routes"), { recursive: true });
  mkdirSync(join(root, "scripts"), { recursive: true });
  return root;
}

function writeCatalog(root, locale, namespace, content) {
  const dir = join(root, LOCALES_DIR, locale);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${namespace}.json`), `${JSON.stringify(content, null, 2)}\n`);
}

/** Seed complete catalogs for all four canonical locales. */
function seedHealthyCatalogs(root) {
  writeCatalog(root, "en", "common", { action: { save: "Save" }, other: "Value" });
  writeCatalog(root, "ja", "common", { action: { save: "保存" }, other: "値" });
  writeCatalog(root, "zh-Hans", "common", { action: { save: "保存" }, other: "值" });
  writeCatalog(root, "zh-Hant", "common", { action: { save: "儲存" }, other: "值" });
}

function seedTwoNamespaceCatalogs(root) {
  seedHealthyCatalogs(root);
  writeCatalog(root, "en", "auth", { title: "Sign in" });
  writeCatalog(root, "ja", "auth", { title: "サインイン" });
  writeCatalog(root, "zh-Hans", "auth", { title: "登录" });
  writeCatalog(root, "zh-Hant", "auth", { title: "登入" });
}

test("pins the locale dirs, namespaces and key sets across the four locales", (t) => {
  const root = makeTree(t);
  seedHealthyCatalogs(root);
  assert.deepEqual(checkCatalogShape(loadCatalogs(root)), []);
  writeCatalog(root, "fr", "common", { action: { save: "" }, empty: "" });
  assert.match(checkCatalogShape(loadCatalogs(root))[0].message, /en\/ja\/zh-Hans\/zh-Hant/);
  rmSync(join(root, LOCALES_DIR, "fr"), { recursive: true });
  writeCatalog(root, "ja", "auth", { title: "サインイン" });
  writeCatalog(root, "zh-Hans", "common", { action: { save: "保存" }, extra: "值" });
  assert.deepEqual(
    checkCatalogShape(loadCatalogs(root)).map(({ message }) => message),
    [
      "ja has a different set of namespaces from en",
      "zh-Hans/common has a different set of keys from en",
    ],
  );
});

// --- flatten -----------------------------------------------------------------

test("flattenCatalog: turns nesting into dot paths and keeps only string leaves", () => {
  const flat = flattenCatalog({ a: { b: { c: "x" }, d: "y" }, e: "z" });
  assert.deepEqual([...flat.entries()].sort(), [
    ["a.b.c", "x"],
    ["a.d", "y"],
    ["e", "z"],
  ]);
});

// --- Canonical-locale completeness ------------------------------------------

test("the fallback terminal is en", () => {
  assert.equal(FALLBACK_TERMINAL_LOCALE, "en");
});

test("an empty ja value is a violation", (t) => {
  const root = makeTree(t);
  seedHealthyCatalogs(root);
  writeCatalog(root, "ja", "common", { action: { save: "保存" }, other: "" });
  const hits = checkTerminalCompleteness(loadCatalogs(root));
  assert.equal(hits.length, 1);
  assert.match(hits[0].message, /ja catalog has an empty value at common:other/);
});

test("an empty en value fails directly with no baseline exception", (t) => {
  const root = makeTree(t);
  seedHealthyCatalogs(root);
  writeCatalog(root, "en", "common", { action: { save: "Save" }, other: "" });
  const hits = checkTerminalCompleteness(loadCatalogs(root));
  assert.equal(hits.length, 1);
  assert.match(hits[0].message, /en catalog has an empty value at common:other/);
});

test("a missing key is a violation on either the en or the ja side", (t) => {
  const root = makeTree(t);
  seedHealthyCatalogs(root);
  writeCatalog(root, "ja", "common", { action: { save: "保存" } }); // `other` is missing.
  let hits = checkTerminalCompleteness(loadCatalogs(root));
  assert.equal(hits.length, 1);
  assert.match(hits[0].message, /ja catalog is missing key common:other/);

  seedHealthyCatalogs(root);
  writeCatalog(root, "en", "common", { action: { save: "Save" } });
  hits = checkTerminalCompleteness(loadCatalogs(root));
  assert.equal(hits.length, 1);
  assert.match(hits[0].message, /en catalog is missing key common:other/);
});

test("passes when the four canonical locales are complete", (t) => {
  const root = makeTree(t);
  seedHealthyCatalogs(root);
  assert.deepEqual(checkTerminalCompleteness(loadCatalogs(root)), []);
});

// --- ICU validation ---------------------------------------------------------

test("an unpaired brace is a violation in any locale", (t) => {
  const root = makeTree(t);
  seedHealthyCatalogs(root);
  writeCatalog(root, "zh-Hant", "common", { action: { save: "{unclosed" }, empty: "" });
  const hits = checkIcuSyntax(loadCatalogs(root));
  assert.equal(hits.length, 1);
  assert.equal(hits[0].file, `${LOCALES_DIR}/zh-Hant/common.json`);
  assert.match(hits[0].message, /ICU syntax error at common:action\.save/);
});

test("valid ICU (plural, arguments, quote escapes) and empty values pass", (t) => {
  const root = makeTree(t);
  writeCatalog(root, "ja", "common", {
    plural: "{count, plural, other {#件}}",
    arg: "{name}さん",
    quoted: "リテラル'{'brace'}'",
    empty: "x",
  });
  writeCatalog(root, "en", "common", { plural: "", arg: "", quoted: "", empty: "" });
  assert.deepEqual(checkIcuSyntax(loadCatalogs(root)), []);
});

test("rejects a missing, extra or renamed ICU argument in every locale", (t) => {
  const root = makeTree(t);
  writeCatalog(root, "en", "common", {
    message: "{name}: {count, plural, one {# item} other {# items}}",
  });
  writeCatalog(root, "ja", "common", { message: "{count, plural, other {#件}}" });
  writeCatalog(root, "zh-Hans", "common", {
    message: "{name}: {count, plural, other {#项}}（{extra}）",
  });
  writeCatalog(root, "zh-Hant", "common", { message: "{person}: {count, plural, other {#項}}" });
  const hits = checkIcuArgumentParity(loadCatalogs(root));
  assert.deepEqual(
    hits.map((hit) => hit.file),
    [
      `${LOCALES_DIR}/ja/common.json`,
      `${LOCALES_DIR}/zh-Hans/common.json`,
      `${LOCALES_DIR}/zh-Hant/common.json`,
    ],
  );
  assert.ok(hits.every((hit) => hit.rule === "icu-argument-parity"));
});

test("allows language-specific plural categories when the ICU argument names match", (t) => {
  const root = makeTree(t);
  writeCatalog(root, "en", "common", { count: "{count, plural, one {# item} other {# items}}" });
  writeCatalog(root, "ja", "common", { count: "{count, plural, other {#件}}" });
  writeCatalog(root, "zh-Hans", "common", { count: "{count, plural, other {#项}}" });
  writeCatalog(root, "zh-Hant", "common", { count: "{count, plural, other {#項}}" });
  assert.deepEqual(checkIcuArgumentParity(loadCatalogs(root)), []);
});

test("the existing salary difference passes only on its exact locale, key and signature, and a rename, change or second entry fails", (t) => {
  assert.deepEqual(ICU_ARGUMENT_PARITY_BASELINE, {
    "ja:salary:amountManYen": "yen=>amount",
  });
  const root = makeTree(t);
  const seedSalary = (ja = "{amount}万円", extra = undefined) => {
    for (const locale of CATALOG_LOCALES) {
      const content = {
        amountManYen:
          locale === "en"
            ? "¥{yen}"
            : locale === "ja"
              ? ja
              : locale === "zh-Hans"
                ? "{yen}万日元"
                : "¥{yen}",
      };
      if (extra !== undefined) content.second = locale === "en" ? "{name}" : extra(locale);
      writeCatalog(root, locale, "salary", content);
    }
  };
  seedSalary();
  assert.deepEqual(checkI18nCatalogs(root).violations, []);

  writeCatalog(root, "ja", "salary", { renamed: "{amount}万円" });
  assert.ok(checkI18nCatalogs(root).violations.some((hit) => hit.rule === "catalog-shape"));

  seedSalary("{renamed}万円");
  assert.ok(checkI18nCatalogs(root).violations.some((hit) => hit.rule === "icu-argument-parity"));

  seedSalary("{amount}万円", (locale) => (locale === "ja" ? "{person}" : ""));
  const parityHits = checkI18nCatalogs(root).violations.filter(
    (hit) => hit.rule === "icu-argument-parity",
  );
  assert.equal(parityHits.length, 1);
  assert.match(parityHits[0].message, /salary:second/);

  const raw = checkIcuArgumentParity(loadCatalogs(REPO_ROOT));
  assert.equal(raw.length, 1);
  assert.match(raw[0].message, /salary:amountManYen/);
});

test("both zh-Hans and zh-Hant fail on an empty or missing value", (t) => {
  const root = makeTree(t);
  seedTwoNamespaceCatalogs(root);
  writeCatalog(root, "zh-Hans", "common", { action: { save: "保存" } }); // other missing
  let violations = checkTerminalCompleteness(loadCatalogs(root));
  assert.equal(violations.length, 1);
  assert.match(violations[0].message, /zh-Hans catalog is missing key common:other/);

  seedTwoNamespaceCatalogs(root);
  writeCatalog(root, "zh-Hant", "common", { action: { save: "儲存" }, other: "" });
  violations = checkTerminalCompleteness(loadCatalogs(root));
  assert.equal(violations.length, 1);
  assert.match(violations[0].message, /zh-Hant catalog has an empty value at common:other/);
});

// --- Comment removal for the Japanese-copy count ---------------------------

test("copy unit: counts Japanese lines in code and JSX but not in comments", () => {
  const text = [
    "// 日本語コメントは対象外",
    "/* ブロックコメントの日本語も対象外 */",
    'const label = "保存する";',
    "const jsx = <p>候補者一覧</p>;",
    'const url = "https://example.com/path"; // コメント中の日本語だけの行は数えない',
    "const plain = 1;",
  ].join("\n");
  assert.equal(countJapaneseCopyLines(text), 2);
  assert.equal(stripComments('const a = "https://x"; // c').includes("// c"), false);
  // A double slash inside a string does not start a comment.
  assert.equal(stripComments('const u = "a//あ";').includes("あ"), true);
});

// --- Hard-coded Japanese copy -----------------------------------------------

const jaFile = (lines) =>
  Array.from({ length: lines }, (_, i) => `export const s${i} = "日本語${i}";`).join("\n");

test("one line of Japanese copy in a user-facing file fails, with the line count", (t) => {
  const root = makeTree(t);
  writeFileSync(join(root, SCAN_DIR, "routes/a.tsx"), jaFile(2));
  writeFileSync(join(root, SCAN_DIR, "routes/b.tsx"), jaFile(1));
  writeFileSync(join(root, SCAN_DIR, "routes/clean.tsx"), "export const s = 1;\n");
  const hits = checkHardcodedJapanese(root).violations;
  assert.deepEqual(
    hits.map((v) => [v.file, v.rule]),
    [
      [`${SCAN_DIR}/routes/a.tsx`, "hardcoded-ja"],
      [`${SCAN_DIR}/routes/b.tsx`, "hardcoded-ja"],
    ],
  );
  assert.match(hits[0].message, /^2 lines of Japanese copy/);
  assert.equal(
    checkI18nCatalogs(root).violations.filter((v) => v.rule === "hardcoded-ja").length,
    2,
  );
});

test("does not count the excluded paths (app/locales/**, *.test.*, styleguide.tsx)", (t) => {
  const root = makeTree(t);
  mkdirSync(join(root, SCAN_DIR, "locales/ja"), { recursive: true });
  writeFileSync(join(root, SCAN_DIR, "locales/ja/x.ts"), jaFile(1));
  writeFileSync(join(root, SCAN_DIR, "routes/a.test.tsx"), jaFile(1));
  writeFileSync(join(root, SCAN_DIR, "routes/a.integration.test.ts"), jaFile(1));
  writeFileSync(join(root, SCAN_DIR, "routes/styleguide.tsx"), jaFile(1));
  const { violations, counts } = checkHardcodedJapanese(root);
  assert.deepEqual(violations, []);
  assert.equal(counts.size, 0);
});

// --- e2e copy agreement (ADR-0099) ------------------------------------------
//
// `expect(hits).toEqual([])` is green over a correct sweep and over NO sweep at all, so the two
// anti-vacuity pins below carry the weight: the scan set is pinned non-empty BY IDENTITY, and the
// matcher is proven to FIRE by planting the literal that actually rotted and watching it go red. An
// empty matching corpus is a violation of its own. A cardinality floor is deliberately not the pin,
// because a floor far below the real count stays green after most of the walk drops out.

function makeE2eTree(t) {
  const root = makeTree(t);
  seedHealthyCatalogs(root);
  mkdirSync(join(root, E2E_COPY_SCAN_DIR), { recursive: true });
  return root;
}

function writeSpec(root, name, source) {
  const file = join(root, E2E_COPY_SCAN_DIR, name);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, source);
}

test("pins the assertion call names to their exact values", () => {
  // This array is the whole reach of the guard. If it shrank quietly the guard would report a scan
  // while reading nothing, so the test pins every entry.
  assert.deepEqual(E2E_ASSERTION_CALLS, [
    "getByAltText",
    "getByLabel",
    "getByPlaceholder",
    "getByRole",
    "getByText",
    "getByTitle",
    "hasNotText",
    "hasText",
    "toBe",
    "toContain",
    "toContainText",
    "toEqual",
    "toHaveAccessibleDescription",
    "toHaveAccessibleName",
    "toHaveAttribute",
    "toHaveText",
    "toHaveTitle",
    "toHaveValue",
    "toMatch",
  ]);
});

test("anti-vacuity (i): the real tree's scan set is not empty and names the known specs", () => {
  const files = listE2eCopyFiles(REPO_ROOT);
  for (const known of [
    "apps/web-e2e/tests/job-lifecycle.spec.ts",
    "apps/web-e2e/tests/i18n-final.spec.ts",
    "apps/web-e2e/tests/pools.spec.ts",
    "apps/web-e2e/tests/search.spec.ts",
    "apps/web-e2e/tests/staff-home.spec.ts",
  ]) {
    assert.ok(files.includes(known), `the scan set does not include ${known}`);
  }
  const { scanned, files: scannedFiles } = checkE2eCopyAgreement(REPO_ROOT);
  assert.deepEqual(scannedFiles, files);
  // Beyond a non-empty set, each named file must supply at least one literal.
  for (const supplier of [
    "apps/web-e2e/tests/decisions.spec.ts",
    "apps/web-e2e/tests/job-lifecycle.spec.ts",
    "apps/web-e2e/tests/pools.spec.ts",
    "apps/web-e2e/tests/search.spec.ts",
    "apps/web-e2e/tests/staff-home.spec.ts",
  ]) {
    assert.ok(scanned.get(supplier) > 0, `${supplier} supplies no literal`);
  }
  const switched = extractE2eCopyLiterals(
    readFileSync(join(REPO_ROOT, E2E_COPY_SCAN_DIR, "locale.spec.ts"), "utf8"),
  );
  assert.ok(switched.some((hit) => hit.locale === "en" && hit.literal === "Hiring-team log-in"));
  assert.ok(switched.some((hit) => hit.locale === "zh-Hant" && hit.literal === "繁體中文"));
  // The four-locale table supplies variable references at the call sites.
  assert.ok(files.includes("apps/web-e2e/tests/i18n-final.spec.ts"));
  assert.equal(scanned.get("apps/web-e2e/tests/i18n-final.spec.ts"), undefined);
  assert.ok(scanned.size >= 30, `only ${scanned.size} files supply literals`);
});

test("anti-vacuity (iii): a planted stale literal fires the guard, and the catalog's full text turns it green", (t) => {
  const root = makeE2eTree(t);
  writeCatalog(root, "ja", "jobs", {
    brief: { delegation: { active: "委任中(公開中)", heading: "任せ方" } },
  });
  const assertion = (copy) =>
    `await expect(page.getByTestId("rail-delegation-state")).toContainText("${copy}"); // copy-locale: ja\n`;

  // A stale substring, the shape that once broke e2e on main (ADR-0099).
  writeSpec(root, "vrt/job-lifecycle.spec.ts", assertion("任せている"));
  const fired = checkE2eCopyAgreement(root).violations;
  assert.equal(fired.length, 1);
  assert.equal(fired[0].rule, "e2e-copy-agreement");
  assert.equal(fired[0].file, "apps/web-e2e/tests/vrt/job-lifecycle.spec.ts");
  assert.equal(fired[0].line, 1);
  assert.match(fired[0].message, /任せている/);

  // With the catalog's full text the same scan and corpus turn green. Only seeing both red and
  // green proves the scan reads the spec.
  writeSpec(root, "vrt/job-lifecycle.spec.ts", assertion("委任中(公開中)"));
  assert.deepEqual(checkE2eCopyAgreement(root).violations, []);
});

test("ordinary, VRT and axe specs inherit English even when another catalog contains the assertion", (t) => {
  const root = makeE2eTree(t);
  for (const file of ["ordinary.spec.ts", "vrt/page.spec.ts", "axe/page.spec.ts"])
    writeSpec(root, file, 'page.getByText("Save");\npage.getByText("保存");');
  const hits = checkE2eCopyAgreement(root).violations;
  assert.deepEqual(
    hits.map((hit) => hit.line),
    [2, 2, 2],
  );
  assert.match(hits[0].message, /"保存".*en catalog/);
});

test("English copy follows the suite or local override even when another catalog keeps the text", (t) => {
  const root = makeE2eTree(t);
  writeCatalog(root, "ja", "common", { action: "保存", other: "Delete" });
  writeSpec(
    root,
    "axe/mixed.spec.ts",
    [
      'test.describe("English", () => {',
      '  expect(a).toHaveText("Delete");',
      '  test.use({ locale: "en-US" });',
      "  expect(b).toContainText(/Delete/i);",
      '  expect(c).toHaveText("保存"); // copy-locale: ja',
      '  expect(d).toHaveText("Save");',
      "});",
      "// copy-locale: en",
      'page.getByText("Delete");',
      'expect(a).toBe("送信"); // copy-locale: ja',
      'expect(rows).toEqual([{ body: "送信" }]); // copy-locale: ja',
    ].join("\n"),
  );
  const hits = checkE2eCopyAgreement(root).violations;
  assert.deepEqual(
    hits.map((hit) => [hit.file, hit.line]),
    [2, 4, 9, 10, 11].map((line) => [`${E2E_COPY_SCAN_DIR}/axe/mixed.spec.ts`, line]),
  );
  for (const hit of hits) {
    assert.match(hit.message, hit.line <= 9 ? /"Delete".*en catalog/ : /"送信".*ja catalog/);
  }
  writeCatalog(root, "ja", "common", { action: "保存", other: "Delete", send: "送信" });
  writeCatalog(root, "en", "common", { action: "Save", other: "Delete account" });
  assert.deepEqual(checkE2eCopyAgreement(root).violations, []);
  rmSync(join(root, LOCALES_DIR, "en"), { recursive: true });
  assert.ok(
    checkE2eCopyAgreement(root).violations.some(
      (hit) => hit.file === `${LOCALES_DIR}/en` && /empty/.test(hit.message),
    ),
  );
});

test("English text arguments exclude roles, identifiers, inputs, machine attributes and nested data", () => {
  const source = [
    'test.use({ locale: "en-US" });',
    'page.getByRole("button", { name: "Delete" }).fill("data");',
    'page.getByTestId("id").filter({ hasText: /Save/ });',
    'page.locator("#item", { hasNotText: "Hidden" });',
    'page.getByLabel("Name"); expect(input).toHaveValue("Joe");',
    'expect(input).toHaveAttribute("aria-label", "Email");',
    'expect(input).toHaveAttribute("data-state", "empty");',
    "expect(a).toHaveText([",
    "  `First`,",
    '  "Second",',
    '  helper("nested"),',
    "  /complex|expression/,",
    "  `dynamic ${name}`,",
    "]);",
    'expect(a).toHaveAccessibleName("Close"); expect(b).toBe("value");',
    'expect(a).toHaveAccessibleDescription("Details");',
    'expect(page).toHaveTitle("Home");',
  ].join("\n");
  assert.deepEqual(
    extractE2eCopyLiterals(source).map((hit) => hit.literal),
    ["Delete", "Save", "Hidden", "Name", "Email", "First", "Second", "Close", "Details", "Home"],
  );
});

test("invalid locale declarations report their line", (t) => {
  const root = makeE2eTree(t);
  writeSpec(
    root,
    "bad.spec.ts",
    [
      'test.use({ locale: "zz" });',
      'page.getByText("Save"); // copy-locale: bogus',
      "// copy-locale:",
      'page.getByText("Save");',
    ].join("\n"),
  );
  assert.deepEqual(
    checkE2eCopyAgreement(root).violations.map((hit) => hit.line),
    [1, 2, 3],
  );
});

test("matching goes one way: a catalog value inside a literal does not explain the literal", (t) => {
  const root = makeE2eTree(t);
  // One- or two-character values. If the reverse direction counted, this one entry would explain
  // almost every literal and turn the whole guard falsely green.
  writeCatalog(root, "ja", "common", { unit: "件", tail: "を外す" });
  writeSpec(root, "a.spec.ts", 'await expect(a).toContainText("まったく別の文言が3件");\n');
  const hits = checkE2eCopyAgreement(root).violations;
  assert.equal(hits.length, 1);
  assert.match(hits[0].message, /まったく別の文言が3件/);
  assert.equal(matchesCatalogCopy("まったく別の文言が3件", new Set(["件"])), false);
  assert.equal(matchesCatalogCopy("件", new Set(["3件です"])), true);
});

test("// copy-free: <reason> works on the same and the previous line, and not without a reason", (t) => {
  const root = makeE2eTree(t);
  writeSpec(
    root,
    "a.spec.ts",
    [
      'await expect(a).toContainText("種まき太郎"); // copy-free: seedしたDB上の氏名',
      "// copy-free: seedしたDB上の氏名",
      'await expect(b).toContainText("種まき次郎");',
      "// copy-free:",
      'await expect(c).toContainText("種まき三郎");',
      "",
    ].join("\n"),
  );
  const hits = checkE2eCopyAgreement(root).violations;
  assert.equal(hits.length, 1);
  assert.match(hits[0].message, /種まき三郎/);
  writeSpec(
    root,
    "a.spec.ts",
    [
      'test.use({ locale: "en-US" });',
      'page.getByText("Joe"); // copy-free: seed',
      'page.getByText("Jane"); // copy-free:   ',
      'page.getByText("Jim"); page.fill("#id", "// copy-free: input");',
    ].join("\n"),
  );
  assert.deepEqual(
    checkE2eCopyAgreement(root).violations.map((hit) => hit.line),
    [3, 4],
  );
});

test("the baseline only shrinks: a missing entry fails, and --update-baseline adds nothing new", (t) => {
  const root = makeE2eTree(t);
  writeSpec(
    root,
    "vrt/a.spec.ts",
    'await expect(a).toContainText("旧seed名"); // copy-locale: ja\n',
  );
  writeFileSync(
    join(root, E2E_COPY_BASELINE_FILE),
    `${JSON.stringify({ "apps/web-e2e/tests/vrt/a.spec.ts": ["旧seed名", "消えたseed名"] }, null, 2)}\n`,
  );
  const stale = checkE2eCopyAgreement(root).violations;
  assert.equal(stale.length, 1);
  assert.match(stale[0].message, /消えたseed名/);

  writeSpec(
    root,
    "vrt/a.spec.ts",
    'await expect(a).toContainText("旧seed名"); // copy-locale: ja\nawait expect(b).toContainText("新seed名"); // copy-locale: ja\n',
  );
  checkE2eCopyAgreement(root, { updateBaseline: true });
  assert.deepEqual(JSON.parse(readFileSync(join(root, E2E_COPY_BASELINE_FILE), "utf8")), {
    "apps/web-e2e/tests/vrt/a.spec.ts": ["旧seed名"],
  });
  const after = checkE2eCopyAgreement(root).violations;
  assert.equal(after.length, 1);
  assert.match(after[0].message, /新seed名/);

  writeSpec(
    root,
    "vrt/a.spec.ts",
    [
      'expect(a).toHaveText("旧seed名"); // copy-locale: ja',
      'expect(a).toHaveText("旧seed名"); // copy-locale: en',
      'expect(b).toHaveText("Delete"); // copy-locale: en',
    ].join("\n"),
  );
  for (const bootstrap of [false, true]) {
    if (bootstrap) rmSync(join(root, E2E_COPY_BASELINE_FILE));
    const result = checkE2eCopyAgreement(root, { updateBaseline: true });
    assert.deepEqual(
      result.violations.map((hit) => hit.line),
      [2, 3],
    );
    assert.deepEqual(JSON.parse(readFileSync(join(root, E2E_COPY_BASELINE_FILE), "utf8")), {
      "apps/web-e2e/tests/vrt/a.spec.ts": ["旧seed名"],
    });
  }
});

test("an empty scan or an empty corpus is itself a violation, so the guard never passes on nothing", (t) => {
  const empty = makeE2eTree(t);
  const noFiles = checkE2eCopyAgreement(empty).violations;
  assert.equal(noFiles.length, 1);
  assert.match(noFiles[0].message, /the scan found 0 files/);

  const noCorpus = makeE2eTree(t);
  writeSpec(noCorpus, "a.spec.ts", 'await expect(a).toContainText("保存");\n');
  rmSync(join(noCorpus, LOCALES_DIR, E2E_COPY_LOCALE), { recursive: true, force: true });
  const hits = checkE2eCopyAgreement(noCorpus).violations;
  assert.ok(hits.some((hit) => /the match corpus is empty/.test(hit.message)));
});

test("the guard does not apply to a tree without apps/web-e2e", (t) => {
  const root = makeTree(t);
  seedHealthyCatalogs(root);
  const result = checkE2eCopyAgreement(root);
  assert.deepEqual(result.violations, []);
  assert.deepEqual(result.files, []);
});

test("an assertion call named in a comment does not pull a literal into the scan", (t) => {
  const root = makeE2eTree(t);
  writeSpec(root, "a.spec.ts", '// toContainText("カタログに無い散文") と書きたくなるが対象外\n');
  assert.deepEqual(checkE2eCopyAgreement(root).violations, []);
  assert.deepEqual(extractE2eCopyLiterals('// toContainText("散文")\n'), []);
});

test("ignores literals outside an assertion position: E2E_ASSERTION_CALLS is the guard's whole reach", (t) => {
  const root = makeE2eTree(t);
  // Input and seed values are not copy, so the guard skips them. This states what the guard does not
  // cover; it is not a gap, because E2E_ASSERTION_CALLS lists the whole reach.
  writeSpec(
    root,
    "vrt/a.spec.ts",
    'await page.fill("#note", "カタログに無い入力文言"); // copy-locale: ja\n',
  );
  assert.deepEqual(checkE2eCopyAgreement(root).violations, []);
  // The same text becomes visible once it sits in an assertion position.
  writeSpec(
    root,
    "vrt/a.spec.ts",
    'await expect(note).toHaveValue("カタログに無い入力文言"); // copy-locale: ja\n',
  );
  assert.equal(checkE2eCopyAgreement(root).violations.length, 1);
});

test("a wrapped assertion yields every element of its array", () => {
  // The navigation table in decisions.spec.ts once had this shape. An extractor that read only the
  // first element let the other four pass after they left the catalog.
  const source = [
    'await expect(nav.getByRole("link")).toHaveText([',
    '  "ホーム",',
    '  "探す",',
    '  "レポート",',
    '  "プロフィール",',
    '  "希望条件",',
    "]);",
    "",
  ].join("\n");
  assert.deepEqual(
    extractE2eCopyLiterals(source).map((hit) => [hit.literal, hit.line]),
    [
      ["ホーム", 2],
      ["探す", 3],
      ["レポート", 4],
      ["プロフィール", 5],
      ["希望条件", 6],
    ],
  );
});

test("also reads a regex literal in an assertion position, if it has no metacharacters", () => {
  // `/12件中 1〜10件/` asserts rendered catalog copy as it is, the same shape that went stale
  // before (ADR-0099), so it gets the same reach as a string literal.
  assert.deepEqual(
    extractE2eCopyLiterals("await expect(a).toHaveText(/12件中 1〜10件/);\n").map(
      (hit) => hit.literal,
    ),
    ["12件中 1〜10件"],
  );
  // An alternation is not a string, so the scan skips it. The test pins that it is out of reach.
  assert.deepEqual(extractE2eCopyLiterals("await expect(a).toHaveText(/削除|Delete/);\n"), []);
  // Parentheses are metacharacters too: a regex that has no other metacharacter is still a pattern,
  // so the scan skips it.
  assert.deepEqual(
    extractE2eCopyLiterals(
      'await expect(a).toHaveText(/(見出し)/);\nawait page.fill("#n", "カタログに無い入力文言");\n',
    ),
    [],
  );
});

test("reads a string literal whole, with the parentheses it contains", () => {
  // Catalog copy such as `委任中(公開中)` carries parentheses. They make a regex a pattern, which the
  // scan skips, but in a string they are plain text.
  const source = [
    'await expect(a).toContainText("委任中(公開中)");',
    'await page.fill("#note", "カタログに無い入力文言");',
    "",
  ].join("\n");
  assert.deepEqual(
    extractE2eCopyLiterals(source).map((hit) => hit.literal),
    ["委任中(公開中)"],
  );
});

test("rejects direct Intl calls and allows only the shared module and machine uses", (t) => {
  const root = makeTree(t);
  mkdirSync(join(root, SCAN_DIR, "lib"), { recursive: true });
  writeFileSync(
    join(root, SCAN_DIR, "routes", "bad.tsx"),
    [
      'export const a = new Date().toLocaleString("ja-JP");',
      "export const b = (1234).toLocaleString();",
      'export const c = new Intl.DateTimeFormat("en").format(new Date());',
      'export const d = new Intl.NumberFormat("en").format(1);',
      'export const e = new Intl.RelativeTimeFormat("en").format(-1, "day");',
      'export const f = new Intl.DisplayNames("en", { type: "region" }).of("JP");',
    ].join("\n"),
  );
  writeFileSync(
    join(root, SCAN_DIR, "routes", "pipeline-candidacy.tsx"),
    'export const ok = new Date().toLocaleDateString("sv-SE");\n',
  );
  writeFileSync(
    join(root, SCAN_DIR, "lib", "intl-format.ts"),
    [
      'export const ok = new Intl.NumberFormat("en").format(1);',
      'export const bad = new Intl.DisplayNames("en", { type: "region" }).of("JP");',
    ].join("\n"),
  );
  writeFileSync(
    join(root, SCAN_DIR, "lib", "zoned-time.ts"),
    'export const ok = new Intl.DateTimeFormat("en-US").format(new Date());\n',
  );
  writeFileSync(
    join(root, SCAN_DIR, "lib", "use-device-time-zone.ts"),
    "export const ok = Intl.DateTimeFormat().resolvedOptions().timeZone;\n",
  );

  const hits = checkIntlFormatting(root);
  assert.equal(hits.length, 7);
  assert.equal(hits.filter((hit) => hit.file.endsWith("routes/bad.tsx")).length, 6);
  assert.equal(hits.filter((hit) => hit.file.endsWith("lib/intl-format.ts")).length, 1);
  const displayName = hits.find((hit) => hit.file.endsWith("lib/intl-format.ts"));
  for (const remedy of [
    "locations:countryName.<CC>",
    "salary:currencyName.<CODE>",
    "pnpm i18n:check",
  ]) {
    assert.ok(displayName.message.includes(remedy), displayName.message);
  }
});

// --- English completeness has no baseline exception ------------------------

test("an empty en value fails directly in every namespace with no baseline", (t) => {
  // This goes through checkI18nCatalogs, so it is also the test that fails when the completeness rule is
  // left out of the aggregate the CLI reports.
  const root = makeTree(t);
  seedHealthyCatalogs(root);
  writeCatalog(root, "ja", "anyns", { x: "え" });
  writeCatalog(root, "en", "anyns", { x: "" });
  writeCatalog(root, "zh-Hans", "anyns", { x: "值" });
  writeCatalog(root, "zh-Hant", "anyns", { x: "值" });
  const hits = checkI18nCatalogs(root).violations;
  assert.equal(hits.length, 1);
  assert.equal(hits[0].file, `${LOCALES_DIR}/en/anyns.json`);
  assert.equal(hits[0].rule, "terminal-completeness");
  assert.match(hits[0].message, /en catalog has an empty value at anyns:x/);
});

// --- Real i18next-cli catalog drift -----------------------------------------

test("extract --ci --dry-run exits non-zero on a reference to a key missing from the catalog", (t) => {
  const bin = join(REPO_ROOT, "apps/web/node_modules/.bin/i18next-cli");
  assert.ok(existsSync(bin), "i18next-cli must be installed in apps/web");
  // The extractor arguments and the config are the ones `pnpm i18n:check` runs, so dropping
  // `--ci` from the script or pointing the real config's input elsewhere turns this test red.
  const { scripts } = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
  const wired = /\bi18next-cli ([^&]+?)\s*(?:&&|$)/.exec(scripts["i18n:check"]);
  assert.ok(wired, `i18n:check must run i18next-cli: ${scripts["i18n:check"]}`);
  const config = join(REPO_ROOT, "apps/web/i18next.config.ts");
  const root = mkdtempSync(join(tmpdir(), "i18n-extract-ci-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "app"), { recursive: true });
  writeFileSync(join(root, "app/page.tsx"), 'export const s = t("missing.key");\n');
  for (const locale of CATALOG_LOCALES) {
    mkdirSync(join(root, "app/locales", locale), { recursive: true });
    writeFileSync(join(root, "app/locales", locale, "common.json"), "{}\n");
  }

  // The real config is TypeScript, which the CLI loads through jiti; its cache goes under the
  // test's own temp directory, not the shared temp root.
  const env = { ...process.env, TMPDIR: join(root, ".tmp") };
  mkdirSync(env.TMPDIR);
  const ci = () =>
    spawnSync(bin, ["-c", config, ...wired[1].split(/\s+/)], { cwd: root, encoding: "utf8", env });
  const missing = ci();
  assert.notEqual(
    missing.status,
    0,
    `--ci must fail on a missing key\n${missing.stdout}${missing.stderr}`,
  );

  const write = spawnSync(bin, ["-c", config, "extract"], { cwd: root, encoding: "utf8", env });
  assert.equal(write.status, 0, write.stdout + write.stderr);
  const synced = ci();
  assert.equal(
    synced.status,
    0,
    `--ci must pass once catalogs are synced\n${synced.stdout}${synced.stderr}`,
  );
});

// --- Repository tree and CLI ------------------------------------------------

test("a file that vanishes between enumeration and read is a skip, not a crash", (t) => {
  const root = makeTree(t);
  seedHealthyCatalogs(root);
  writeFileSync(join(root, SCAN_DIR, "routes/page.tsx"), "export const n = 1;\n");
  // A dangling symlink is the deterministic stand-in for the race: it appears
  // in readdir but ENOENTs on stat/read — exactly like a sibling test's
  // on-tree fixture deleted after enumeration.
  symlinkSync(join(root, SCAN_DIR, "routes/gone.tsx"), join(root, SCAN_DIR, "routes/vanished.tsx"));
  assert.deepEqual(listScanFiles(root), [`${SCAN_DIR}/routes/page.tsx`]);
  assert.deepEqual(checkI18nCatalogs(root).violations, []);
});

// --- retired scout vocabulary (ADR-0172 §6) ----------------------------------

/** Build a catalogs Map from plain objects: {locale: {namespace: {key: value}}}. */
function vocabCatalogs(entries) {
  const catalogs = new Map();
  for (const [locale, namespaces] of Object.entries(entries)) {
    const namespaceMap = new Map();
    for (const [namespace, kv] of Object.entries(namespaces)) {
      namespaceMap.set(namespace, new Map(Object.entries(kv)));
    }
    catalogs.set(locale, namespaceMap);
  }
  return catalogs;
}

test("retired-scout-vocab: fires when a retired sense comes back (positive case, four locales)", () => {
  const catalogs = vocabCatalogs({
    ja: { interestRoom: { "thread.sys.arrival": "スカウトが届きました" } },
    en: { decisions: { "detail.meetFrom": "A scout from {counterpart}." } },
    "zh-Hans": { messages: { "refusal.x": "未找到招募对话。" } },
    "zh-Hant": { reports: { "summary.replyLine": "主動接洽回覆率中位數" } },
  });
  const violations = checkRetiredScoutVocab(catalogs, {});
  assert.equal(violations.length, 4);
  for (const violation of violations) {
    assert.equal(violation.rule, "retired-scout-vocab");
  }
  assert.match(violations.map((v) => v.message).join("\n"), /スカウト/);
});

test("retired-scout-vocab: passes the general-word allowlist and does not sweep out-of-scope namespaces or engagements (negative case)", () => {
  const catalogs = vocabCatalogs({
    "zh-Hans": {
      decisions: { "detail.counterpartGone": "已注销的招聘负责人" },
      // The general word (recruiting) is free outside the swept namespaces; the glossary forbids a
      // character check over every namespace.
      jobs: { "some.key": "一般招聘业务" },
    },
    ja: {
      // hard-exclude: the value of rail.withdrawQuestionScout has the engagement sense (ADR-0172 §6-2).
      engagements: { "rail.withdrawQuestionScout": "スカウトを取り下げますか" },
    },
  });
  const violations = checkRetiredScoutVocab(catalogs, {
    "zh-Hans:decisions:detail.counterpartGone": "招聘",
  });
  assert.deepEqual(violations, []);
});

test("retired-scout-vocab: a dead allowlist entry and an interestRoom exception are each a violation", () => {
  const catalogs = vocabCatalogs({
    ja: {
      interestRoom: { "thread.notFound": "会話が見つかりません。" },
      decisions: { "detail.meetFrom": "{counterpart}から声がかかっています。" },
    },
  });
  const violations = checkRetiredScoutVocab(catalogs, {
    "ja:decisions:gone.key": "スカウト",
    "ja:interestRoom:thread.notFound": "スカウト",
  });
  assert.equal(violations.length, 2);
  assert.match(violations.map((v) => v.message).join("\n"), /dead allowlist entry/);
  assert.match(violations.map((v) => v.message).join("\n"), /interestRoom takes no exception/);
});

test("retired-scout-vocab: the scan set matches its declaration (anti-vacuity)", () => {
  // An identity pin on the scan set: a green won by narrowing the list is not a green (unit.md step 2).
  assert.deepEqual(RETIRED_SCOUT_VOCAB_NAMESPACES, [
    "interestRoom",
    "decisions",
    "messages",
    "org",
    "reports",
  ]);
  assert.deepEqual(Object.keys(RETIRED_SCOUT_VOCAB_TOKENS).sort(), [
    "en",
    "ja",
    "zh-Hans",
    "zh-Hant",
  ]);
  assert.deepEqual(RETIRED_SCOUT_VOCAB_TOKENS["zh-Hant"], ["招募", "招聘", "接洽"]);
});

// --- tab titles left in English --------------------------------------------

test("tab-title-untranslated: only a tab title copied from English is a violation; a title of only placeholders and the product name, a translated title and a non-title key pass", () => {
  const titles = (profile, record) => ({
    profile: { "overview.metaTitle": profile, "overview.title": "Profile" },
    search: { "job.metaTitle": "{title} — matchwire" },
    settings: { "privacy.historyMetaTitle": record },
    conditions: { "meta.title": "Terms — matchwire" },
  });
  const violations = checkTabTitlesTranslated(
    vocabCatalogs({
      en: titles("Profile — matchwire", "Record — matchwire"),
      ja: titles("Profile — matchwire", "記録 — matchwire"),
      "zh-Hans": titles("个人资料 — matchwire", "Record — matchwire"),
      "zh-Hant": titles("個人資料 — matchwire", "紀錄 — matchwire"),
    }),
  );
  assert.deepEqual(violations.map((violation) => `${violation.rule} ${violation.file}`).sort(), [
    "tab-title-untranslated apps/web/app/locales/ja/conditions.json",
    "tab-title-untranslated apps/web/app/locales/ja/profile.json",
    "tab-title-untranslated apps/web/app/locales/zh-Hans/conditions.json",
    "tab-title-untranslated apps/web/app/locales/zh-Hans/settings.json",
    "tab-title-untranslated apps/web/app/locales/zh-Hant/conditions.json",
  ]);
});

// --- half-width spaces between Japanese and ASCII or a value -----------------

/** One namespace per locale with the same planted values, so only the locale decides. */
function spacingCatalogs(values) {
  const entries = {};
  for (const locale of CATALOG_LOCALES) entries[locale] = { spacing: values };
  return vocabCatalogs(entries);
}

test("ja-spacing: a half-width space between Japanese and ASCII, a value, a number, a plural's # or a value before an opening corner bracket fails, named by file, key and fragment", () => {
  const violations = checkJaSpacing(
    spacingCatalogs({
      before: "合計 3件",
      after: "matchwire ホーム",
      argBefore: "選択中 {selected}人",
      argAfter: "{date} 追加",
      number: "{n, number} 件目",
      pound: "{count, plural, other {# 件}}",
      quote: "{date} 「{organizationName}」に共有",
      tagged: "<b>確認</b> {code}",
    }),
  );
  assert.deepEqual(
    violations.map(
      (violation) => `${violation.file} ${violation.rule} ${violation.message.split(" (")[0]}`,
    ),
    [
      'apps/web/app/locales/ja/spacing.json ja-spacing spacing:before — "合計 3件"',
      'apps/web/app/locales/ja/spacing.json ja-spacing spacing:after — "wire ホーム"',
      'apps/web/app/locales/ja/spacing.json ja-spacing spacing:argBefore — "選択中 {selected}人"',
      'apps/web/app/locales/ja/spacing.json ja-spacing spacing:argAfter — "{date} 追加"',
      'apps/web/app/locales/ja/spacing.json ja-spacing spacing:number — "{n} 件目"',
      'apps/web/app/locales/ja/spacing.json ja-spacing spacing:pound — "# 件"',
      'apps/web/app/locales/ja/spacing.json ja-spacing spacing:quote — "{date} 「{organizationName}」に"',
      'apps/web/app/locales/ja/spacing.json ja-spacing spacing:tagged — "確認 {code}"',
    ],
  );
});

test("ja-spacing: the same values in en and zh never fail, and in ja two words, two values, two Japanese words, a symbol or a fullwidth bracket around the space pass", () => {
  const violations = checkJaSpacing(
    spacingCatalogs({
      words: "matchwire AI",
      values: "{date} {time}",
      japanese: "例: 開発部 決済チーム",
      dash: "見送り{date} — もう一度",
      plus: "＋ {label}",
      plusWord: "＋ 追加する",
      fullwidth: "公開チェック（ {n} ）",
      closed: "選択中{selected}人",
    }),
  );
  assert.deepEqual(violations, []);
  const elsewhere = spacingCatalogs({ planted: "合計 3件", value: "{date} 追加" });
  elsewhere.delete("ja");
  assert.deepEqual(checkJaSpacing(elsewhere), []);
});

test("ja-dash-explanation: a sentence on a side of a dash fails in ja, named by file, key and value, and a tab title, a lone dash and two names pass", () => {
  const values = {
    metaTitle: "保存しました — matchwire",
    lone: "—",
    names: "{title} — 両想い",
    trailing: "はじめての方 —",
    plainClause: "あなたが別の求人の提案を求めた — 先方に届いた",
    endingInside: "未設定ですが確認中 — {title}",
    "og.title": "matchwire — あなたのキャリアに、代理人AIを。",
    fullStop: "下書き — 公開はまだです。",
    polite: "{date}に記録しました — {name}さんの答え待ち",
    request: "確定枠が残っています ― キャンセルしてください",
    option: "{count, plural, other {#件 – まだ届いていません}}",
    masu: "届きます — 次",
    desu: "下書きです — 次",
    kudasai: "開いてください — 次",
    deshita: "未設定でした — 次",
    mashou: "やり直しましょう — 次",
    bracket: "{title} — 見送り（もう一度提案できます）",
    "blog.title": "下書きです — 次",
  };
  assert.deepEqual(
    checkJaDashExplanation(spacingCatalogs(values)).map(
      (violation) => `${violation.file} ${violation.rule} ${violation.message.split(" (")[0]}`,
    ),
    [
      "fullStop",
      "polite",
      "request",
      "option",
      "masu",
      "desu",
      "kudasai",
      "deshita",
      "mashou",
      "bracket",
      "blog.title",
    ].map(
      (key) =>
        `apps/web/app/locales/ja/spacing.json ja-dash-explanation spacing:${key} — "${values[key]}"`,
    ),
  );
  const elsewhere = spacingCatalogs(values);
  elsewhere.delete("ja");
  assert.deepEqual(checkJaDashExplanation(elsewhere), []);
});

test("en-dash-explanation: two dashes in a run and a sentence end on a side of a dash fail in en, named by file, key and value, and a delimiter, a range, a tab title and the share card title pass", () => {
  const values = {
    metaTitle: "Saved. Done — matchwire",
    "og.title": "matchwire — Your career, represented.",
    lone: "—",
    names: "{title} — mutual interest",
    range: "{min}–{max}",
    rangeInSentence: "In the office 1–2 days a week.",
    rangeBesideSentences: "Open 9–5. Closed on Sunday.",
    clauseWithoutStop: "Passed {date} — you can propose again",
    optionsApart: "{count, plural, one {# draft.} other {# drafts.}} — {title}",
    pair: "When your name is shared — through an application — companies appear here",
    endOfSide: "Saved — reload the page to see it.",
    insideSide: "Too many attempts. Locked — try again later",
    question: "Which one do you want — this one?",
    exclamation: "Saved! — {title}",
    quoted: "It answered “done.” — {title}",
    bracketed: "{title} — passed (you can propose again.)",
    spacedEnDash: "Saved – reload the page to see it.",
    horizontalBar: "Saved ― reload the page to see it.",
    enDashSpaceBefore: "Saved –reload the page to see it.",
    enDashSpaceAfter: "Saved– reload the page to see it.",
    exclamationInside: "Done! Locked — try again later",
    questionInside: "Sure? Locked — try again later",
    straightQuoted: 'It answered "done." — {title}',
    apostropheQuoted: "It answered 'done.' — {title}",
    curlyApostropheQuoted: "It answered ‘done.’ — {title}",
    squareBracketed: "{title} — passed [you can propose again.]",
    option: "{count, plural, one {# draft — not published yet.} other {# drafts}}",
    "blog.title": "Saved. — {title}",
  };
  assert.deepEqual(
    checkEnDashExplanation(spacingCatalogs(values)).map(
      (violation) => `${violation.file} ${violation.rule} ${violation.message.split(" (docs/")[0]}`,
    ),
    [
      "pair",
      "endOfSide",
      "insideSide",
      "question",
      "exclamation",
      "quoted",
      "bracketed",
      "spacedEnDash",
      "horizontalBar",
      "enDashSpaceBefore",
      "enDashSpaceAfter",
      "exclamationInside",
      "questionInside",
      "straightQuoted",
      "apostropheQuoted",
      "curlyApostropheQuoted",
      "squareBracketed",
      "option",
      "blog.title",
    ].map(
      (key) =>
        `apps/web/app/locales/en/spacing.json en-dash-explanation spacing:${key} — "${values[key]}"`,
    ),
  );
  const elsewhere = spacingCatalogs(values);
  elsewhere.delete("en");
  assert.deepEqual(checkEnDashExplanation(elsewhere), []);
});

test("ja-inserted-explanation: a parenthesis after or around a sentence and a colon after one fail in ja, named by file, key and value, and delimiters pass", () => {
  const values = {
    condition: "一言（任意）",
    insideSentence: "新しいパスワード（確認）が一致しません。",
    field: "評価者: {name}",
    example: "例: 設立",
    whole: "（新しいタブで開きます）",
    url: "https://example.com",
    afterPolite: "保存しました（もう一度開いてください）",
    afterPoliteNoun: "接続は維持されます(再認可は不要)",
    afterFullStop: "下書き。（任意）",
    holdsSentence: "検索用の埋め込み（検索結果に出なくなります）",
    holdsNested: "記録（匿名(1件)です）",
    closedElsewhere: "(宛先が未設定です。",
    twoParentheses: "（任意）保存しました（再度）",
    colon: "削除しました: {name}",
    colonAtEnd: "お使いください：",
    colonAfterQuote: "「保存しました」: {name}",
    option: "{count, plural, other {#件を外しました（{pool}）}}",
  };
  assert.deepEqual(
    checkJaInsertedExplanation(spacingCatalogs(values)).map(
      (violation) => `${violation.file} ${violation.rule} ${violation.message.split(" (docs/")[0]}`,
    ),
    [
      "afterPolite",
      "afterPoliteNoun",
      "afterFullStop",
      "holdsSentence",
      "holdsNested",
      "closedElsewhere",
      "twoParentheses",
      "colon",
      "colonAtEnd",
      "colonAfterQuote",
      "option",
    ].map(
      (key) =>
        `apps/web/app/locales/ja/spacing.json ja-inserted-explanation spacing:${key} — "${values[key]}"`,
    ),
  );
  const elsewhere = spacingCatalogs(values);
  elsewhere.delete("ja");
  assert.deepEqual(checkJaInsertedExplanation(elsewhere), []);
});

// --- dashes, parentheses, colons and half-width marks in Chinese copy --------

/** What a Chinese rule reported, as `<file> <rule> <namespace>:<key> — "<value>"`. */
const zhReported = (violations) =>
  violations.map(
    (violation) => `${violation.file} ${violation.rule} ${violation.message.split(" (docs/")[0]}`,
  );

/** The lines a Chinese rule owes for `keys`: every key in zh-Hans, then every key in zh-Hant. */
const zhExpected = (rule, values, keys) =>
  ["zh-Hans", "zh-Hant"].flatMap((locale) =>
    keys.map(
      (key) =>
        `apps/web/app/locales/${locale}/spacing.json ${rule} spacing:${key} — "${values[key]}"`,
    ),
  );

/** The same planted values with both Chinese catalogs taken out. */
function withoutChinese(values) {
  const catalogs = spacingCatalogs(values);
  catalogs.delete("zh-Hans");
  catalogs.delete("zh-Hant");
  return catalogs;
}

test("zh-dash-explanation: two dashes, a sentence mark on a side, a dash without its two spaces and a dash beside a colon fail in zh-Hans and zh-Hant, named by file, key and value, and a delimiter, a range, a lone dash, a tab title and the share card title pass", () => {
  const values = {
    metaTitle: "已保存。完成 — matchwire",
    "og.title": "matchwire — 你的职业，由AI代理人代表。",
    lone: "—",
    names: "{title} — {companyName}",
    state: "{title} — 等待回答",
    range: "{min}–{max}",
    rangeInWords: "每周到岗1–2天",
    rangeBesideSentences: "每周到岗1–2天。周日休息。",
    commaOnSide: "{title} — 东京，日本",
    clauseWithoutStop: "已提案 {date} — 等待回答",
    clockTime: "{title} — 10:30",
    optionsApart: "{count, plural, other {#份草稿。}} — {title}",
    doubled: "已选择——{slot}",
    pair: "共享姓名后 — 通过投递 — 企业会显示在这里",
    sentenceAfter: "已保存 — 请重新加载页面。",
    sentenceBefore: "尝试次数过多。已锁定 — 请稍后再试",
    question: "要保留哪一个？ — {title}",
    exclamation: "已保存！ — {title}",
    halfwidthQuestion: "Saved? — {title}",
    halfwidthExclamation: "Saved! — {title}",
    unspaced: "{title}—{companyName}",
    spaceBeforeOnly: "{title} —{companyName}",
    spaceAfterOnly: "{title}— {companyName}",
    atStart: "— 选择所有符合项",
    atEnd: "未设置接收人 —",
    fullwidthColon: "来源：{date} — {event}",
    halfwidthColon: "Source: {date} — {event}",
    horizontalBar: "已保存 ― 请重新加载页面。",
    spacedEnDash: "已保存 – 请重新加载页面。",
    enDashSpaceBefore: "已保存。请稍候 –{title}",
    enDashSpaceAfter: "已保存。请稍候– {title}",
    option: "{count, plural, other {#份草稿 — 尚未发布。}}",
    "blog.title": "已保存。 — {title}",
  };
  assert.deepEqual(
    zhReported(checkZhDashExplanation(spacingCatalogs(values))),
    zhExpected("zh-dash-explanation", values, [
      "doubled",
      "pair",
      "sentenceAfter",
      "sentenceBefore",
      "question",
      "exclamation",
      "halfwidthQuestion",
      "halfwidthExclamation",
      "unspaced",
      "spaceBeforeOnly",
      "spaceAfterOnly",
      "atStart",
      "atEnd",
      "fullwidthColon",
      "halfwidthColon",
      "horizontalBar",
      "spacedEnDash",
      "enDashSpaceBefore",
      "enDashSpaceAfter",
      "option",
      "blog.title",
    ]),
  );
  assert.deepEqual(checkZhDashExplanation(withoutChinese(values)), []);
});

test("zh-inserted-explanation: a parenthesis after or around a sentence and a colon after one fail in zh-Hans and zh-Hant, named by file, key and value, and delimiters pass", () => {
  const values = {
    condition: "备注（可选）",
    insideSentence: "新密码（确认）不一致。",
    field: "评价人：{name}",
    example: "例：成立时间",
    whole: "（在新标签页中打开）",
    format: "开始时间（HH:MM）",
    more: "(+{n})",
    url: "https://example.com",
    labelAfterSentence: "无法更改。原因：{reason}",
    afterFullStop: "请选择一项。（之后可以更改）",
    afterQuestion: "请选择一项？（之后可以更改）",
    afterExclamation: "已保存！（可撤销）",
    halfwidthParenthesis: "已保存。(可撤销)",
    holdsSentence: "搜索嵌入数据（你将不再出现在搜索结果中。）",
    closedElsewhere: "（未设置接收人。",
    twoParentheses: "（可选）已保存。（再次）",
    colon: "已删除。：{name}",
    colonAfterQuote: "「已保存。」：{name}",
    colonAfterDoubleCorner: "『已保存。』：{name}",
    colonAfterCurlyDouble: "“已保存。”：{name}",
    colonAfterCurlySingle: "‘已保存。’：{name}",
    colonAfterParenthesis: "（已保存。）：{name}",
    colonAfterHalfwidthParenthesis: "(Saved。)：{name}",
    spaceBeforeParenthesis: "已保存。 （可撤销）",
    colonAfterLoneClosing: "已保存。）：{name}",
    colonAfterLoneHalfwidthClosing: "已保存。)：{name}",
    option: "{count, plural, other {已移出#人。（{pool}）}}",
  };
  assert.deepEqual(
    zhReported(checkZhInsertedExplanation(spacingCatalogs(values))),
    zhExpected("zh-inserted-explanation", values, [
      "afterFullStop",
      "afterQuestion",
      "afterExclamation",
      "halfwidthParenthesis",
      "holdsSentence",
      "closedElsewhere",
      "twoParentheses",
      "colon",
      "colonAfterQuote",
      "colonAfterDoubleCorner",
      "colonAfterCurlyDouble",
      "colonAfterCurlySingle",
      "colonAfterParenthesis",
      "colonAfterHalfwidthParenthesis",
      "spaceBeforeParenthesis",
      "colonAfterLoneClosing",
      "colonAfterLoneHalfwidthClosing",
      "option",
    ]),
  );
  assert.deepEqual(checkZhInsertedExplanation(withoutChinese(values)), []);
});

test("zh-halfwidth-punctuation: each of the seven half-width marks beside a Chinese character, a CJK mark, a full-width form or a curly quotation mark fails in zh-Hans and zh-Hant, named by file, key and value, and a mark inside Latin text or between two values passes", () => {
  const values = {
    format: "开始时间（HH:MM）",
    more: "(+{n})",
    url: "详见https://example.com/a?b=1",
    betweenValues: "{reason}: {total}",
    latinList: "Go, Kubernetes",
    thousands: "上限60,000字",
    extension: "添加到日历（.ics）",
    opening: "文件过大(上限10MB)",
    closingOnly: "{code}(10分钟内有效)",
    colonWithSpace: "导入: {date}",
    colonTight: "处理状态:{status}",
    comma: "验证码已过期,请重发。",
    semicolon: "可选;也可选择草稿",
    question: "收不到验证码?使用备用代码",
    exclamation: "已保存!",
    besideCornerBracket: "{category}:「{expression}」",
    besideCurlyQuote: "{field}:“{expression}”",
    besideFullwidthForm: "（可选）:{name}",
    besideCurlySingle: "{field}:‘{expression}’",
    acrossSpaceBefore: "谷歌 (Google)",
    acrossSpaceAfter: "Google, 和{name}",
    option: "{count, plural, other {#项,已保存}}",
  };
  assert.deepEqual(
    zhReported(checkZhHalfwidthPunctuation(spacingCatalogs(values))),
    zhExpected("zh-halfwidth-punctuation", values, [
      "opening",
      "closingOnly",
      "colonWithSpace",
      "colonTight",
      "comma",
      "semicolon",
      "question",
      "exclamation",
      "besideCornerBracket",
      "besideCurlyQuote",
      "besideFullwidthForm",
      "besideCurlySingle",
      "acrossSpaceBefore",
      "acrossSpaceAfter",
      "option",
    ]),
  );
  assert.deepEqual(checkZhHalfwidthPunctuation(withoutChinese(values)), []);
});
