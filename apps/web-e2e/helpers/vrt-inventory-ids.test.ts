import { strict as assert } from "node:assert";
import { test } from "node:test";
import { stableScanTargetIds, stableScanTargets } from "./vrt-inventory-ids.ts";

/** Wrap array elements the way the real inventory does, `satisfies` included. */
function inventory(elements: string, declaration = "VRT_STABLE_SCAN_TARGETS"): string {
  return [
    'import { VRT_FIND_JOB_ID, VRT_JOB_FULL_ROOM_ID } from "./vrt-seed.ts";',
    "",
    'export const VRT_PROJECTS = [{ name: "desktop-light" }] as const;',
    "",
    `export const ${declaration} = [`,
    elements,
    "] as const satisfies readonly {",
    "  id: string;",
    "  realm: string;",
    "  slug: string;",
    "  url: string;",
    "  settleTestId?: string;",
    "  modal?: boolean;",
    "  viewports?: readonly string[];",
    "}[];",
    "",
    "export type VrtStableScanTarget = (typeof VRT_STABLE_SCAN_TARGETS)[number];",
    "",
  ].join("\n");
}

// An excerpt of today's inventory: the `id`-first block and one-line shapes
// (table B and D), a `settleTestId`, and a template-literal `url` whose braces
// a hand-rolled block reader would have to understand (AC3).
const TODAY_EXCERPT = `
  { id: "staff-company", realm: "staff", slug: "company", url: "/company" },
  { id: "staff-inbox", realm: "staff", slug: "inbox", url: "/messages" },
  {
    id: "staff-job-public-preview",
    realm: "staff",
    slug: "job-public-preview",
    url: \`/jobs/\${VRT_JOB_FULL_ROOM_ID}/public-preview\`,
  },
  {
    // This public page has no app shell. Wait for its own public-chrome marker.
    id: "anonymous-public-job",
    realm: "anonymous",
    slug: "public-job",
    url: \`/public/jobs/\${VRT_FIND_JOB_ID}\`,
    settleTestId: "public-chrome",
  },
  {
    id: "anonymous-signin-job-context",
    realm: "anonymous",
    slug: "signin-job-context",
    url: \`/signin?returnTo=\${encodeURIComponent(\`/search/\${VRT_FIND_JOB_ID}\`)}\`,
    settleTestId: "entrance-frame",
  },
  {
    id: "staff-settings-account",
    realm: "staff",
    slug: "staff-settings-modal-account",
    url: "/company?settings=account",
    modal: true,
  },
  { id: "staff-org-ready", realm: "staff", slug: "org-ready", url: "/org/ready", viewports: ["desktop"] },`;
const TODAY_IDS = [
  "staff-company",
  "staff-inbox",
  "staff-job-public-preview",
  "anonymous-public-job",
  "anonymous-signin-job-context",
  "staff-settings-account",
  "staff-org-ready",
];

test("a viewports list is read as string literals, absent reads as every viewport", () => {
  const targets = stableScanTargets(inventory(TODAY_EXCERPT));
  assert.deepEqual(
    targets.map((target) => target.viewports),
    [null, null, null, null, null, null, ["desktop"]],
  );
  assert.throws(
    () =>
      stableScanTargets(
        inventory('{ id: "a", realm: "staff", slug: "a", url: "/a", viewports: [] },'),
      ),
    /non-empty array literal/,
  );
  assert.throws(
    () =>
      stableScanTargets(
        inventory('{ id: "a", realm: "staff", slug: "a", url: "/a", viewports: [DESKTOP] },'),
      ),
    /string literals/,
  );
  assert.throws(
    () =>
      stableScanTargets(
        inventory('{ id: "a", realm: "staff", slug: "a", url: "/a", viewports: ONLY_DESKTOP },'),
      ),
    /non-empty array literal/,
  );
});

test("today's shapes return their ids in declaration order", () => {
  assert.deepEqual(stableScanTargetIds(inventory(TODAY_EXCERPT)), TODAY_IDS);
});

test("a realm-first block target is read (the filed probe, table A)", () => {
  // Field order should not change the result.
  const probe = `
  {
    realm: "staff",
    id: "probe-realm-first",
    slug: "probe",
    url: "/probe",
  },`;
  assert.deepEqual(stableScanTargetIds(inventory(`${TODAY_EXCERPT}${probe}`)), [
    ...TODAY_IDS,
    "probe-realm-first",
  ]);
});

test("key order, an interposed comment and a third-position realm do not hide an id", () => {
  const shapes = `
  { realm: "staff", id: "probe-one-line-realm-first", slug: "a", url: "/a" },
  {
    id: "probe-comment-between",
    // a comment between id and realm
    realm: "staff",
    slug: "b",
    url: "/b",
  },
  {
    id: "probe-realm-third",
    slug: "c",
    realm: "staff",
    url: "/c",
  },`;
  assert.deepEqual(stableScanTargetIds(inventory(shapes)), [
    "probe-one-line-realm-first",
    "probe-comment-between",
    "probe-realm-third",
  ]);
});

test("a duplicated id is returned twice, never collapsed", () => {
  const twice = `
  { id: "staff-company", realm: "staff", slug: "company", url: "/company" },
  { realm: "staff", id: "staff-company", slug: "company-again", url: "/company" },`;
  assert.deepEqual(stableScanTargetIds(inventory(twice)), ["staff-company", "staff-company"]);
});

test("a comment mentioning id: or a string holding a brace is not a target", () => {
  const noise = `
  // { id: "commented-out", realm: "staff", slug: "x", url: "/x" },
  { id: "real", realm: "staff", slug: "x", url: "/x}" }, /* id: "trailing" */`;
  assert.deepEqual(stableScanTargetIds(inventory(noise)), ["real"]);
});

test("the declaration itself is pinned: a renamed or non-array scan set throws", () => {
  assert.throws(
    () => stableScanTargetIds(inventory(TODAY_EXCERPT, "VRT_STABLE_SCAN_TARGETS_X")),
    /no top-level VRT_STABLE_SCAN_TARGETS declaration/,
  );
  assert.throws(
    () =>
      stableScanTargetIds(
        "export const VRT_STABLE_SCAN_TARGETS = buildTargets() as const satisfies readonly { id: string }[];",
      ),
    /initializer is not an array literal \(got CallExpression\)/,
  );
  assert.throws(
    () => stableScanTargetIds("export const VRT_STABLE_SCAN_TARGETS: never[];"),
    /without an initializer/,
  );
});

test("an element that breaks the string-literal id contract throws with its position", () => {
  const noId = `
  { id: "first", realm: "staff", slug: "a", url: "/a" },
  { realm: "staff", slug: "b", url: "/b" },`;
  assert.throws(
    () => stableScanTargetIds(inventory(noId)),
    /VRT_STABLE_SCAN_TARGETS\[1\] \(line 8\) must carry exactly one `id` property assignment \(found 0\)/,
  );
  assert.throws(
    () =>
      stableScanTargetIds(
        inventory(`\n  { id: SOME_CONST, realm: "staff", slug: "a", url: "/a" },`),
      ),
    /VRT_STABLE_SCAN_TARGETS\[0\] \(line 7\) must give `id` a string literal \(got Identifier\)/,
  );
  assert.throws(
    () => stableScanTargetIds(inventory('\n  { id: `x`, realm: "staff", slug: "a", url: "/a" },')),
    /must give `id` a string literal \(got NoSubstitutionTemplateLiteral\)/,
  );
  assert.throws(
    () =>
      stableScanTargetIds(
        inventory(`\n  { id: "x", id: "y", realm: "staff", slug: "a", url: "/a" },`),
      ),
    /must carry exactly one `id` property assignment \(found 2\)/,
  );
  assert.throws(
    () => stableScanTargetIds(inventory(`\n  { id, realm: "staff", slug: "a", url: "/a" },`)),
    /must be plain `key: value` assignments with literal keys only \(has ShorthandPropertyAssignment\)/,
  );
  assert.throws(
    () =>
      stableScanTargetIds(inventory(`\n  { ["id"]: "x", realm: "staff", slug: "a", url: "/a" },`)),
    /must be plain `key: value` assignments with literal keys only \(has ComputedPropertyName\)/,
  );
  assert.throws(
    () =>
      stableScanTargetIds(
        inventory(
          `\n  { id: "first", realm: "staff", slug: "a", url: "/a" },\n  ...OTHER_TARGETS,`,
        ),
      ),
    /VRT_STABLE_SCAN_TARGETS\[1\] \(line 8\) is not an object literal \(got SpreadElement\)/,
  );
});

test("a spread or a computed key beside a pinned id is refused, whichever side it sits on", () => {
  // The escapes the judge rounds built: the spread's or the computed key's own
  // `id` wins at runtime, so a pinned id in the literal is not the id the scan runs.
  assert.throws(
    () =>
      stableScanTargetIds(
        inventory(
          `\n  { id: "staff-company", realm: "staff", slug: "company", url: "/company", ["i" + "d"]: "x" },`,
        ),
      ),
    /VRT_STABLE_SCAN_TARGETS\[0\] \(line 7\) must be plain `key: value` assignments with literal keys only \(has ComputedPropertyName\)/,
  );
  assert.throws(
    () =>
      stableScanTargetIds(
        inventory(
          `\n  { [KEY]: "x", id: "staff-company", realm: "staff", slug: "company", url: "/company" },`,
        ),
      ),
    /has ComputedPropertyName/,
  );
  assert.throws(
    () =>
      stableScanTargetIds(
        inventory(
          `\n  { id: "staff-company", realm: "staff", slug: "company", url: "/company", ...OVERRIDE },`,
        ),
      ),
    /VRT_STABLE_SCAN_TARGETS\[0\] \(line 7\) must be plain `key: value` assignments with literal keys only \(has SpreadAssignment\)/,
  );
  assert.throws(
    () =>
      stableScanTargetIds(
        inventory(
          `\n  { ...BASE, id: "staff-company", realm: "staff", slug: "company", url: "/company" },`,
        ),
      ),
    /has SpreadAssignment/,
  );
  assert.throws(
    () =>
      stableScanTargetIds(
        inventory(
          `\n  { id: "a", realm: "staff", slug: "a", url: "/a", get settleTestId() { return "x"; } },`,
        ),
      ),
    /has GetAccessor/,
  );
});

test("a source that does not parse is refused rather than read in part", () => {
  assert.throws(
    () => stableScanTargetIds('export const VRT_STABLE_SCAN_TARGETS = [ { id: "a" ;'),
    /axe inventory does not parse \(line 1\)/,
  );
});
