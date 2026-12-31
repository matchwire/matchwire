// Check that each scan reaches its fixtures before trusting an empty result.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const {
  BANNED_TOKENS,
  BASELINE_FILE,
  DEFAULT_FLOORS,
  DEFAULT_SENTINELS,
  EXEMPTIONS,
  GUARD_FILES,
  LOCALES_DIR,
  SKIP_DIRS,
  SOURCE_EXTENSIONS,
  checkEeVocabulary,
  collectLocaleFiles,
  collectSourceFiles,
  flattenKeys,
  pairsOf,
  rowsFiring,
  scanTree,
  splitWords,
} = await import("./ee-vocabulary-guard.mjs");
const { UNREADABLE_SHAPES } = await import("./js-source-view.mjs");

// --- fixture plumbing ----------------------------------------------------------------

const SENTINEL_SOURCE = "apps/fixture/sentinel.ts";
const SENTINEL_LOCALE = `${LOCALES_DIR}/en/common.json`;
const FLOORS = { sources: 0, locales: 0 };
const SENTINELS = { sources: [SENTINEL_SOURCE], locales: [SENTINEL_LOCALE] };

/** A fixture tree carrying only the two sentinels; `source`/`locale` add files. */
function makeTree(t) {
  const parent = mkdtempSync(join(tmpdir(), "ee-vocabulary-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const root = join(parent, "tree");
  const write = (rel, text) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  };
  write(SENTINEL_SOURCE, "export const sentinel = 1;\n");
  write(SENTINEL_LOCALE, "{}\n");
  return {
    root,
    source: (rel, text) => write(rel, text),
    locale: (locale, namespace, object) =>
      write(`${LOCALES_DIR}/${locale}/${namespace}.json`, `${JSON.stringify(object, null, 2)}\n`),
    baseline: (object) => write(BASELINE_FILE, `${JSON.stringify(object, null, 2)}\n`),
    readBaseline: () =>
      existsSync(join(root, BASELINE_FILE))
        ? JSON.parse(readFileSync(join(root, BASELINE_FILE), "utf8"))
        : null,
  };
}

// Fixture trees carry none of the real table's exempted spellings, so the
// real exemption rows would read as dead there: the fixtures scan with an
// empty exemption table unless a test injects its own rows. The real rows
// are pinned by the SHAPE test and exercised by the real-tree gate.
const check = (root, options = {}) =>
  checkEeVocabulary(root, { floors: FLOORS, sentinels: SENTINELS, exemptions: [], ...options });
const scan = (root, options = {}) =>
  scanTree(root, { floors: FLOORS, sentinels: SENTINELS, exemptions: [], ...options });
const rules = (violations) => violations.map((v) => v.rule);
const tokensHit = (hits) => [...new Set(hits.map((h) => h.token))].sort();

/** The real tree, scanned once (about three seconds) and shared by the SHAPE and gate tests. */
let realReport;
const real = () => {
  realReport ??= checkEeVocabulary(REPO_ROOT);
  return realReport;
};

// --- SHAPE: the scan set and the table are pinned by identity --------------------------

// The other scan-set constants are not pinned here: a changed baseline path, locale
// directory, root, floor, sentinel, occurrence kind or emitted rule name turns
// the gate, the real-walk, the floor or the ratchet tests below red.
test("SHAPE: the lists that narrow the walk and the exemption table are pinned by identity", () => {
  assert.deepEqual(SOURCE_EXTENSIONS, [
    ".ts",
    ".tsx",
    ".mts",
    ".cts",
    ".mjs",
    ".cjs",
    ".js",
    ".jsx",
  ]);
  assert.deepEqual(SKIP_DIRS, [
    "node_modules",
    "dist",
    "build",
    ".turbo",
    ".react-router",
    ".next",
    "coverage",
    "drizzle",
  ]);
  assert.deepEqual(GUARD_FILES, [
    "scripts/ee-vocabulary-guard.mjs",
    "scripts/ee-vocabulary-guard.test.mjs",
  ]);
  assert.deepEqual(EXEMPTIONS, [
    {
      token: "/openapi.json",
      kind: "string",
      files: ["apps/backend/src/app-edition-routes.test.ts"],
      reason:
        "The test checks that a bundle can register this path and that the community backend returns 404 without the bundle.",
    },
    {
      token: "/openapi-never-existed.json",
      kind: "string",
      files: ["apps/backend/src/app-edition-routes.test.ts"],
      reason:
        "The test uses this unregistered path to compare its 404 response with the response for the missing bundle route.",
    },
    {
      token: "billing",
      kind: "string",
      files: ["scripts/product-canon-edition.test.mjs"],
      reason:
        "The test lists this word to detect it in the community product canon. Remove the exemption when the test stops checking the word.",
    },
    {
      token: "credit",
      kind: "string",
      files: ["scripts/product-canon-edition.test.mjs"],
      reason:
        "The test lists this word to detect it in the community product canon. Remove the exemption when the test stops checking the word.",
    },
    {
      token: "credits",
      kind: "string",
      files: ["scripts/product-canon-edition.test.mjs"],
      reason:
        "The test lists this word to detect it in the community product canon. Remove the exemption when the test stops checking the word.",
    },
    {
      token: "purchase",
      kind: "string",
      files: ["scripts/product-canon-edition.test.mjs"],
      reason:
        "The test lists this word to detect it in the community product canon. Remove the exemption when the test stops checking the word.",
    },
    {
      token: "stripe",
      kind: "string",
      files: ["scripts/product-canon-edition.test.mjs"],
      reason:
        "The test lists this word to detect it in the community product canon. Remove the exemption when the test stops checking the word.",
    },
    {
      token: "billing",
      kind: "string",
      files: ["scripts/ee-dev-public-surface.test.mjs"],
      reason:
        "The test lists this word to detect billing terms in .env.example. Remove the exemption when the test stops checking the word.",
    },
    {
      token: "credit",
      kind: "string",
      files: ["scripts/ee-dev-public-surface.test.mjs"],
      reason:
        "The test lists this word to detect billing terms in .env.example. Remove the exemption when the test stops checking the word.",
    },
    {
      token: "stripe",
      kind: "string",
      files: ["scripts/ee-dev-public-surface.test.mjs"],
      reason:
        "The test lists this word to detect billing terms in .env.example. Remove the exemption when the test stops checking the word.",
    },
    {
      token: "MW_BILLING",
      kind: "string",
      files: ["scripts/ee-dev-public-surface.test.mjs"],
      reason:
        "The test lists this prefix to detect billing variables in docs/development/README.md. Remove the exemption when the test stops checking the prefix.",
    },
    {
      token: "MW_STRIPE",
      kind: "string",
      files: ["scripts/ee-dev-public-surface.test.mjs"],
      reason:
        "The test lists this prefix to detect billing variables in docs/development/README.md. Remove the exemption when the test stops checking the prefix.",
    },
  ]);
  assert.ok(Object.isFrozen(EXEMPTIONS) && Object.isFrozen(BANNED_TOKENS));
});

test("SHAPE: the banned table is pinned verbatim — 44 rows, each a word sequence or a whole spelling", () => {
  assert.deepEqual(BANNED_TOKENS, [
    { token: "stripe", match: "words", origin: "billing" },
    { token: "credit", match: "words", origin: "billing" },
    { token: "credits", match: "words", origin: "billing" },
    { token: "billing", match: "words", origin: "billing" },
    { token: "replenish", match: "words", origin: "billing" },
    { token: "purchase", match: "words", origin: "billing" },
    { token: "checkoutSession", match: "words", origin: "billing" },
    { token: "checkoutOutcome", match: "words", origin: "billing" },
    { token: "capacityEdge", match: "words", origin: "billing" },
    { token: "scim", match: "words", origin: "SCIM" },
    { token: "requireStaffSso", match: "words", origin: "SSO enforcement" },
    { token: "ssoEnforcement", match: "words", origin: "SSO enforcement" },
    { token: "staffSsoPolicy", match: "words", origin: "SSO enforcement" },
    { token: "staffSsoPolicies", match: "words", origin: "SSO enforcement" },
    { token: "staffSsoRequirement", match: "words", origin: "SSO enforcement" },
    { token: "marketTransparency", match: "words", origin: "market" },
    { token: "marketBenchmark", match: "words", origin: "market" },
    { token: "marketRate", match: "words", origin: "market" },
    { token: "marketRead", match: "words", origin: "contract" },
    { token: "matching_paused", match: "whole", origin: "contract" },
    { token: "matching_resumed", match: "whole", origin: "contract" },
    { token: "matchingLimit", match: "words", origin: "matching caps" },
    { token: "matchingLimits", match: "words", origin: "matching caps" },
    { token: "matchingUsage", match: "words", origin: "matching caps" },
    { token: "matchingCounts", match: "words", origin: "matching caps" },
    { token: "jobMatchingPause", match: "words", origin: "matching caps" },
    { token: "jobMatchingPaused", match: "words", origin: "matching caps" },
    { token: "jobMatchingNotPaused", match: "words", origin: "matching caps" },
    { token: "matchesJobPaused", match: "words", origin: "matching caps" },
    { token: "pausedJob", match: "words", origin: "matching caps" },
    { token: "jobsWithoutPlace", match: "words", origin: "matching caps" },
    { token: "usageUnit", match: "words", origin: "usage" },
    { token: "usageCount", match: "words", origin: "usage" },
    { token: "orgUsage", match: "words", origin: "usage" },
    { token: "navUsage", match: "words", origin: "usage" },
    { token: "mutualOpenings", match: "words", origin: "usage" },
    { token: "openapi", match: "words", origin: "REST" },
    { token: "openApi", match: "words", origin: "REST" },
    { token: "apiCredential", match: "words", origin: "API keys" },
    { token: "apiCredentials", match: "words", origin: "API keys" },
    { token: "mwSk", match: "words", origin: "API keys" },
    { token: "mwPat", match: "words", origin: "API keys" },
    { token: "webhook_endpoints", match: "whole", origin: "job webhooks" },
    { token: "webhook_deliveries", match: "whole", origin: "job webhooks" },
  ]);
  assert.equal(new Set(BANNED_TOKENS.map((row) => row.token)).size, BANNED_TOKENS.length);
});

test("SHAPE: the real walks are above their floors with their sentinels, free of the guard, and the report counts them", () => {
  const sources = collectSourceFiles(REPO_ROOT);
  const locales = collectLocaleFiles(REPO_ROOT);
  assert.ok(sources.length > DEFAULT_FLOORS.sources, `${sources.length} sources`);
  assert.ok(locales.length > DEFAULT_FLOORS.locales, `${locales.length} locales`);
  for (const sentinel of DEFAULT_SENTINELS.sources) assert.ok(sources.includes(sentinel), sentinel);
  for (const sentinel of DEFAULT_SENTINELS.locales) assert.ok(locales.includes(sentinel), sentinel);
  assert.deepEqual(
    sources.filter((f) => GUARD_FILES.includes(f)),
    [],
  );
  assert.ok(
    sources.some((f) => f.startsWith("apps/web-e2e/tests/")),
    "e2e specs are in the set",
  );
  assert.ok(
    sources.some((f) => /\.test\.ts$/.test(f)),
    "tests are in the set",
  );
  assert.ok(
    sources.some((f) => f.includes("/testing/")),
    "fixtures are in the set",
  );
  assert.deepEqual(
    sources.filter((f) => /\/drizzle\//.test(f) || f.endsWith(".mdx")),
    [],
    "migrations and documents are not read",
  );

  const report = real();
  assert.equal(report.census.sources, sources.length);
  assert.equal(report.census.locales, locales.length);
  assert.ok(report.census.hits > 0 && report.census.pairs > 0 && report.census.tokens > 0);
  assert.equal(report.baselineUpdated, false);
});

test("SHAPE: a floor break, a missing sentinel or the guard itself in the walk is a scan-set red", (t) => {
  const tree = makeTree(t);
  // Floors: the real floors against a two-file fixture.
  assert.match(
    checkEeVocabulary(tree.root, { sentinels: SENTINELS, exemptions: [] })
      .violations.map((v) => v.message)
      .join("\n"),
    /floor of 140\b[\s\S]*floor of 2500\b/,
  );
  // Sentinels: the real sentinels are not in the fixture.
  const missing = checkEeVocabulary(tree.root, { floors: FLOORS, exemptions: [] }).violations;
  assert.deepEqual([...new Set(rules(missing))], ["ee-vocabulary-scan-set"]);
  assert.equal(missing.filter((v) => /^sentinel /.test(v.message)).length, 4);
  // Exclusion: injected into the enumeration through the seam.
  tree.source("scripts/ee-vocabulary-guard.mjs", "export const stripe = 1;\n");
  const injected = check(tree.root, {
    files: {
      sources: [SENTINEL_SOURCE, "scripts/ee-vocabulary-guard.mjs"],
      locales: [SENTINEL_LOCALE],
    },
  }).violations;
  assert.match(injected.map((v) => v.message).join("\n"), /the guard does not scan itself/);
  // The walk itself never enumerates them.
  assert.deepEqual(collectSourceFiles(tree.root), [SENTINEL_SOURCE]);
  // An empty walk is red, not green.
  assert.match(
    scanTree(tree.root, {
      floors: FLOORS,
      sentinels: SENTINELS,
      exemptions: [],
      files: { sources: [], locales: [] },
    })
      .violations.map((v) => v.message)
      .join("\n"),
    /the source walk is empty[\s\S]*the locale walk is empty/,
  );
});

// --- words ------------------------------------------------------------------------------

test("words: a spelling is cut at camelCase, all-caps runs and every non-alphanumeric, lower-cased", () => {
  assert.deepEqual(splitWords("SSOEnforcement"), ["sso", "enforcement"]);
  assert.deepEqual(splitWords("MAX_STRIPE_EVENT_BYTES"), ["max", "stripe", "event", "bytes"]);
  assert.deepEqual(splitWords("https://checkout.stripe.test/x"), [
    "https",
    "checkout",
    "stripe",
    "test",
    "x",
  ]);
  assert.deepEqual(splitWords("org:webhooks.kinds.matching_paused"), [
    "org",
    "webhooks",
    "kinds",
    "matching",
    "paused",
  ]);
  assert.deepEqual(splitWords("/scim/v2/Users"), ["scim", "v2", "users"]);
  assert.deepEqual(splitWords("mw_sk_unit-valid"), ["mw", "sk", "unit", "valid"]);
  assert.deepEqual(splitWords("OpenAPI"), ["open", "api"]);
  assert.deepEqual(splitWords("openapi"), ["openapi"]);
  assert.throws(() => rowsFiring("x", "comment"), /unknown occurrence kind/);
});

// --- SPELLING: every row fires on itself and on nothing else ------------------------------

test("SPELLING: each row, as an identifier, a property name, a whitespace-free string and a locale key, fires that row only", (t) => {
  const tree = makeTree(t);
  const plant = {};
  BANNED_TOKENS.forEach((row, index) => {
    tree.source(
      `apps/fixture/row-${index}.ts`,
      `const ${row.token} = 1;\nconst o = { ${row.token}: 2 };\nconst s = "${row.token}";\nexport { o, s, ${row.token} };\n`,
    );
    plant[row.token] = "x";
  });
  tree.locale("en", "plant", plant);
  const { hits, violations } = scan(tree.root);
  assert.deepEqual(violations, []);
  BANNED_TOKENS.forEach((row, index) => {
    const file = `apps/fixture/row-${index}.ts`;
    const own = hits.filter((h) => h.file === file);
    assert.deepEqual(tokensHit(own), [row.token], `${file} fires only ${row.token}`);
    const kinds = own.map((h) => `${h.kind}:${h.line}`).sort();
    assert.deepEqual(
      kinds,
      ["identifier:1", "identifier:2", "identifier:4", "string:3"],
      `${row.token}: a ${row.match} row fires on the declaration, the property name and the string`,
    );
    const key = hits.filter((h) => h.spelling === `plant:${row.token}`);
    assert.deepEqual(tokensHit(key), [row.token], `locale key plant:${row.token}`);
    assert.deepEqual(
      key.map((h) => h.kind),
      ["locale-key"],
    );
  });
  // Pure form of the same claim, every kind.
  for (const row of BANNED_TOKENS) {
    assert.deepEqual(rowsFiring(row.token, "identifier"), [row.token]);
    assert.deepEqual(rowsFiring(row.token, "string"), [row.token]);
    assert.deepEqual(rowsFiring(`ns:${row.token}`, "locale-key"), [row.token]);
  }
});

test("SPELLING: the spellings the issue and the consolidation listed are pinned to the rows that catch them", () => {
  const pinned = [
    ["require_staff_sso", "identifier", ["requireStaffSso"]],
    ["org_staff_sso_policies", "string", ["staffSsoPolicies"]],
    ["readStaffSsoPolicy", "identifier", ["staffSsoPolicy"]],
    ["setStaffSsoRequirement", "identifier", ["staffSsoRequirement"]],
    ["STAFF_SSO_POLICY_COOKIE", "identifier", ["staffSsoPolicy"]],
    ["market_benchmark", "identifier", ["marketBenchmark"]],
    ["market-rate", "string", ["marketRate"]],
    ["MarketRateStrip", "identifier", ["marketRate"]],
    ["org_scim_users", "identifier", ["scim"]],
    ["scim:write", "string", ["scim"]],
    ["market:read", "string", ["marketRead"]],
    ["credit_balance_low", "string", ["credit"]],
    ["job_matching_paused", "string", ["jobMatchingPaused"]],
    ["monthly_matching_limit", "identifier", ["matchingLimit"]],
    ["total_matching_limit", "string", ["matchingLimit"]],
    ["JobMatchingPause", "identifier", ["jobMatchingPause"]],
    ["listPausedJobIds", "identifier", ["pausedJob"]],
    ["jobs:room.matches.jobPaused", "locale-key", ["matchesJobPaused"]],
    ["api_credentials", "string", ["apiCredentials"]],
    ["createApiCredential", "identifier", ["apiCredential"]],
    ["mw_sk_", "string", ["mwSk"]],
    ["mw_pat_", "string", ["mwPat"]],
    ["webhook_endpoints", "string", ["webhook_endpoints"]],
    ["webhook_deliveries", "string", ["webhook_deliveries"]],
    ["/openapi.json", "string", ["openapi"]],
    ["buildOpenApiDocument", "identifier", ["openApi"]],
    ["OpenAPI", "identifier", ["openApi"]],
    ["fumadocs-openapi/ui", "string", ["openapi"]],
    ["createStripeWebhookHandler", "identifier", ["stripe"]],
    ["BILLING_CREDIT_INTEGRITY_TASK", "identifier", ["credit", "billing"]],
    ["billing:purchase.title", "locale-key", ["billing", "purchase"]],
    ["auth:oauthConsent.scope.market_read", "locale-key", ["marketRead"]],
    ["org:webhooks.kinds.matching_paused", "locale-key", ["matching_paused"]],
    ["webhooks.kinds.matching_resumed", "string", ["matching_resumed"]],
    ["matching_paused", "identifier", ["matching_paused"]],
    ["notifications:matching_paused", "string", ["matching_paused"]],
    ["/api/webhook_endpoints", "string", ["webhook_endpoints"]],
    ["employerReport:marketRate.title", "locale-key", ["marketRate"]],
    // The spellings the wire format compels, read as strings.
    ["/webhooks/stripe", "string", ["stripe"]],
    ["stripe-signature", "string", ["stripe"]],
    ["/scim/v2/", "string", ["scim"]],
    ["credit_expiry_upcoming", "string", ["credit"]],
    ["matching_paused", "string", ["matching_paused"]],
    ["matching_resumed", "string", ["matching_resumed"]],
    ["market_benchmark_update", "string", ["marketBenchmark"]],
    ["require_staff_sso", "string", ["requireStaffSso"]],
    ["monthly_matching_limit", "string", ["matchingLimit"]],
    ["notifications:capacity_edge", "string", ["capacityEdge"]],
    ["https://checkout.stripe.test/x", "string", ["stripe"]],
  ];
  for (const [spelling, kind, rows] of pinned) {
    assert.deepEqual(rowsFiring(spelling, kind), rows, `${kind} ${spelling}`);
  }
});

// --- ANCHOR: the community's spellings do not fire (the wire's are pinned above) -------------

test("ANCHOR: the community's neighbouring spellings are silent", () => {
  const identifiers = [
    "pushSubscriptions",
    "subscriptions",
    "checkoutKey",
    "findCheckoutRoot",
    "checkout",
    "hold",
    "holdPosts",
    "usage",
    "sso",
    "provisionStaffSsoIdentity",
    "startStaffSsoSignIn",
    "STAFF_SSO_DISABLED_PATHS",
    "StaffSsoOidcConfig",
    "market",
    "marketSnapshotForJobs",
    "matchingPaused",
    "organizationMatchingPaused",
    "newMatchingPauseMemo",
    "interviewConfirmations",
    "personWebhookEndpoints",
    "webhookEndpoints",
    "listPersonWebhookDeliveries",
    "MW_SKIP_INT_PRECHECK",
    "stripes",
    "credited",
    "Checkbox",
    "placeholder",
    "openings",
    "mutualOpening",
  ];
  for (const spelling of identifiers)
    assert.deepEqual(rowsFiring(spelling, "identifier"), [], spelling);
  const strings = [
    "on_hold",
    "get_employer_report_market",
    "./matching-pause.server",
    "interview_confirmations",
    "job_not_accepting",
    "person_webhook_endpoints",
    "person_webhook_deliveries",
    "public-job-paused",
    "matching_paused_x",
    "list_webhook_endpoints",
    "ssoProvider",
    "set-sso-policy",
    "org-sso-policy-switch",
  ];
  for (const spelling of strings) assert.deepEqual(rowsFiring(spelling, "string"), [], spelling);
  const keys = [
    "org:webhooks.kinds.job_published",
    "jobs:public.face.paused.title",
    "employerReport:market.title",
    "org:nav.members",
    "org:sso.title",
    "usage:title",
  ];
  for (const spelling of keys) assert.deepEqual(rowsFiring(spelling, "locale-key"), [], spelling);
});

test("ANCHOR: comments, regular expressions, prose strings and JSX text are not tokens; a whitespace-free template chunk is", (t) => {
  const tree = makeTree(t);
  tree.source(
    "apps/fixture/silent.tsx",
    [
      "// billing and stripe in a line comment",
      "/* credits, scim and marketRate in a block comment */",
      "const re = /billing|stripe|scim/g;",
      'const prose = "a billing sentence with credits in it";',
      "const tpl = `${re} stripe credit`;",
      "export const View = () => <p>billing credits scim</p>;",
      "export default prose;",
    ].join("\n"),
  );
  assert.deepEqual(scan(tree.root).hits, []);
  tree.source("apps/fixture/chunk.ts", "export const path = `${1}/billing`;\n");
  const { hits } = scan(tree.root);
  assert.deepEqual(
    hits.map((h) => [h.token, h.file, h.line, h.spelling, h.kind]),
    [["billing", "apps/fixture/chunk.ts", 1, "/billing", "string"]],
  );
});

// --- the ratchet ------------------------------------------------------------------------------

test("ratchet: no baseline and no hits is green; a hit with no baseline is spread; --update-baseline bootstraps once", (t) => {
  const tree = makeTree(t);
  assert.deepEqual(check(tree.root).violations, []);
  tree.source("apps/fixture/debt.ts", "export const billingSlot = 1;\nexport const scim = 2;\n");
  const red = check(tree.root);
  assert.deepEqual(rules(red.violations), ["ee-vocabulary-spread", "ee-vocabulary-spread"]);
  assert.deepEqual(red.baseline, {});
  assert.equal(tree.readBaseline(), null);
  const boot = check(tree.root, { updateBaseline: true });
  assert.equal(boot.baselineUpdated, true);
  assert.deepEqual(boot.violations, []);
  assert.deepEqual(tree.readBaseline(), {
    billing: ["apps/fixture/debt.ts"],
    scim: ["apps/fixture/debt.ts"],
  });
  assert.deepEqual(boot.baseline, pairsOf(boot.hits));
  assert.deepEqual(check(tree.root).violations, []);
});

test("ratchet: a frozen pair whose hit is gone demands a shrink, and the update writes the intersection", (t) => {
  const tree = makeTree(t);
  tree.source("apps/fixture/debt.ts", "export const billingSlot = 1;\n");
  tree.baseline({
    billing: ["apps/fixture/debt.ts", "apps/fixture/gone.ts"],
    scim: ["apps/fixture/debt.ts"],
  });
  const red = check(tree.root);
  assert.deepEqual(
    red.violations.map((v) => [v.rule, v.file]),
    [
      ["ee-vocabulary-shrink", "apps/fixture/debt.ts"],
      ["ee-vocabulary-shrink", "apps/fixture/gone.ts"],
    ],
  );
  assert.match(red.violations[0].message, /--update-baseline/);
  const shrunk = check(tree.root, { updateBaseline: true });
  assert.deepEqual(shrunk.violations, []);
  assert.deepEqual(tree.readBaseline(), { billing: ["apps/fixture/debt.ts"] });
});

test("ratchet: a new pair stays red after --update-baseline — the intersection never adds", (t) => {
  const tree = makeTree(t);
  tree.source("apps/fixture/debt.ts", "export const billingSlot = 1;\n");
  tree.source(
    "apps/fixture/spread.ts",
    "export const stripeKey = 1;\nexport const billingX = 2;\n",
  );
  tree.baseline({ billing: ["apps/fixture/debt.ts"] });
  const updated = check(tree.root, { updateBaseline: true });
  assert.deepEqual(
    updated.violations.map((v) => [
      v.rule,
      v.file,
      v.line,
      v.message.includes("stripe") ? "stripe" : "billing",
    ]),
    [
      ["ee-vocabulary-spread", "apps/fixture/spread.ts", 1, "stripe"],
      ["ee-vocabulary-spread", "apps/fixture/spread.ts", 2, "billing"],
    ],
  );
  assert.deepEqual(tree.readBaseline(), { billing: ["apps/fixture/debt.ts"] });
});

test("ratchet: an empty intersection deletes the baseline, and an absent baseline reads as empty", (t) => {
  const tree = makeTree(t);
  tree.baseline({ billing: ["apps/fixture/gone.ts"] });
  assert.deepEqual(rules(check(tree.root).violations), ["ee-vocabulary-shrink"]);
  const emptied = check(tree.root, { updateBaseline: true });
  assert.deepEqual(emptied.violations, []);
  assert.deepEqual(emptied.baseline, {});
  assert.equal(tree.readBaseline(), null);
  assert.deepEqual(check(tree.root).violations, []);
});

test("ratchet: a red scan leaves the baseline untouched even under --update-baseline", (t) => {
  const tree = makeTree(t);
  tree.source("apps/fixture/debt.ts", "export const billingSlot = 1;\n");
  tree.baseline({ billing: ["apps/fixture/debt.ts", "apps/fixture/gone.ts"] });
  const red = check(tree.root, {
    updateBaseline: true,
    files: { sources: [], locales: [SENTINEL_LOCALE] },
  });
  assert.equal(red.baselineUpdated, false);
  assert.ok(rules(red.violations).includes("ee-vocabulary-scan-set"));
  assert.deepEqual(tree.readBaseline(), {
    billing: ["apps/fixture/debt.ts", "apps/fixture/gone.ts"],
  });
  tree.source("apps/fixture/broken.ts", "export const = ;\n");
  const refused = check(tree.root, { updateBaseline: true });
  assert.equal(refused.baselineUpdated, false);
  assert.deepEqual(rules(refused.violations), ["ee-vocabulary-shrink", "ee-vocabulary-unreadable"]);
  assert.deepEqual(tree.readBaseline(), {
    billing: ["apps/fixture/debt.ts", "apps/fixture/gone.ts"],
  });
});

test("ratchet: a baseline key naming no banned token is a dead key", (t) => {
  const tree = makeTree(t);
  tree.baseline({ ghostToken: ["apps/fixture/sentinel.ts"] });
  const red = check(tree.root);
  assert.deepEqual(
    red.violations.map((v) => [v.rule, v.file]),
    [["ee-vocabulary-dead-key", BASELINE_FILE]],
  );
  assert.match(red.violations[0].message, /ghostToken/);
});

// --- the exemption table ---------------------------------------------------------------------

test("exemptions: a row exempts its exact spelling in its kind only, and a row with no live hit is red", (t) => {
  const tree = makeTree(t);
  tree.source(
    "apps/fixture/mixed.ts",
    'export const billingSlotMemo = 1;\nexport const billingSlot = "billingSlotMemo";\n',
  );
  const row = {
    token: "billingSlotMemo",
    kind: "identifier",
    reason: "community memo that keeps the word",
  };
  const { hits, violations } = scan(tree.root, { exemptions: [row] });
  assert.deepEqual(violations, []);
  assert.deepEqual(
    hits.map((h) => [h.spelling, h.kind, h.line]),
    [
      ["billingSlot", "identifier", 2],
      ["billingSlotMemo", "string", 2],
    ],
    "the identifier is exempt; the same spelling as a string and the shorter identifier are not",
  );
  const dead = scan(tree.root, {
    exemptions: [row, { token: "stripeNothing", kind: "string", reason: "nobody spells it" }],
  });
  assert.deepEqual(rules(dead.violations), ["ee-vocabulary-dead-exemption"]);
  assert.match(dead.violations[0].message, /stripeNothing \(string\)/);
});

test("exemptions: a row naming files exempts the spelling there only; the same spelling elsewhere is spread", (t) => {
  const tree = makeTree(t);
  tree.source("apps/fixture/seat.ts", 'export const SEAT = ["billing_seat_table"];\n');
  tree.source("apps/fixture/smuggle.ts", 'export const probe = "billing_seat_table";\n');
  const row = {
    token: "billing_seat_table",
    kind: "string",
    files: ["apps/fixture/seat.ts"],
    reason: "the one literal the gate pins",
  };
  const scoped = scan(tree.root, { exemptions: [row] });
  assert.deepEqual(scoped.violations, []);
  assert.deepEqual(
    scoped.hits.map((h) => [h.file, h.spelling, h.kind]),
    [["apps/fixture/smuggle.ts", "billing_seat_table", "string"]],
    "the named file is exempt; the same string in another file is a hit",
  );
  // One live hit in a named file keeps the row alive; a row whose files hold
  // no hit is dead even while the spelling lives elsewhere.
  const elsewhere = scan(tree.root, {
    exemptions: [{ ...row, files: ["apps/fixture/absent.ts"] }],
  });
  assert.deepEqual(rules(elsewhere.violations), ["ee-vocabulary-dead-exemption"]);
  assert.equal(elsewhere.hits.length, 2);
});

test("exemptions: two rows with one spelling and kind for two files are alive each by its own file — the live twin cannot cover the dead one", (t) => {
  const tree = makeTree(t);
  tree.source("apps/fixture/canon.ts", 'export const BANNED = ["billing_seat_table"];\n');
  const live = {
    token: "billing_seat_table",
    kind: "string",
    files: ["apps/fixture/canon.ts"],
    reason: "the canon guard's own list",
  };
  const twin = { ...live, files: ["apps/fixture/env.ts"], reason: "the env guard's own list" };
  // Both files spell it: both rows are alive, nothing is a hit.
  tree.source("apps/fixture/env.ts", 'export const BANNED = ["billing_seat_table"];\n');
  const both = scan(tree.root, { exemptions: [live, twin] });
  assert.deepEqual([both.hits, both.violations], [[], []]);
  // The second file stops spelling it: its row is dead while the first keeps
  // the same spelling and kind alive, and the message names the row's file.
  tree.source("apps/fixture/env.ts", "export const BANNED = [];\n");
  const dead = scan(tree.root, { exemptions: [live, twin] });
  assert.deepEqual(dead.hits, []);
  assert.deepEqual(rules(dead.violations), ["ee-vocabulary-dead-exemption"]);
  assert.match(dead.violations[0].message, /billing_seat_table \(string, apps\/fixture\/env\.ts\)/);
});

// --- refusals and the live tree -------------------------------------------------------------------

test("refusals: a file the parser rejects is a violation the baseline cannot absorb; a vanished file is a skip", (t) => {
  const tree = makeTree(t);
  tree.source("apps/fixture/broken.ts", "export const billing = ;\n");
  tree.locale("en", "broken", {});
  writeFileSync(join(tree.root, `${LOCALES_DIR}/en/broken.json`), "{ not json\n");
  const red = check(tree.root, { updateBaseline: true });
  assert.deepEqual(
    red.violations.map((v) => [v.rule, v.file]),
    [
      ["ee-vocabulary-unreadable", "apps/fixture/broken.ts"],
      ["ee-vocabulary-unreadable", `${LOCALES_DIR}/en/broken.json`],
    ],
  );
  assert.equal(tree.readBaseline(), null, "a refusal is never frozen");
  const vanished = scan(tree.root, {
    files: {
      sources: [SENTINEL_SOURCE, "apps/fixture/never-written.ts"],
      locales: [SENTINEL_LOCALE, `${LOCALES_DIR}/en/never-written.json`],
    },
  });
  assert.deepEqual(vanished.violations, []);
  assert.deepEqual(vanished.hits, []);
});

test("refusals: the rows of the shared reader's ledger this walk can reach come back as this guard's refusals", (t) => {
  // ADR-0197: the one ledger every instrument sharing `js-source-view.mjs`
  // reads is pinned by identity in that module's own suite. The walk reads
  // only the extensions the reader answers, so row 1 (no ScriptKind) is reached
  // through the enumeration seam alone; row 3 (a parse without diagnostics)
  // needs the reader's `parse` seam, which nothing outside a test may pass, and
  // row 4 (MDX) names a document this walk never reads — both stay with the
  // lanes that can turn them red.
  const tree = makeTree(t);
  tree.source("apps/fixture/plain.txt", "billing\n");
  tree.source("apps/fixture/broken.ts", "export const = ;\n");
  const { violations } = scan(tree.root, {
    files: {
      sources: [SENTINEL_SOURCE, "apps/fixture/plain.txt", "apps/fixture/broken.ts"],
      locales: [SENTINEL_LOCALE],
    },
  });
  assert.deepEqual(
    violations.map((v) => [v.rule, v.file, v.line]),
    [
      ["ee-vocabulary-unreadable", "apps/fixture/plain.txt", 1],
      ["ee-vocabulary-unreadable", "apps/fixture/broken.ts", 1],
    ],
  );
  assert.ok(violations[0].message.includes(UNREADABLE_SHAPES[0]), violations[0].message);
  assert.ok(violations[1].message.includes(UNREADABLE_SHAPES[1]), violations[1].message);
});

test("locale keys: nested catalogs flatten to dotted keys, and only keys are read", (t) => {
  assert.deepEqual(flattenKeys({ a: { b: { c: "x" }, d: "y" }, e: "z" }), ["a.b.c", "a.d", "e"]);
  const tree = makeTree(t);
  tree.locale("ja", "org", {
    webhooks: { kinds: { matching_paused: "Paused", job_published: "Published" } },
    nav: { members: "billing credits scim in a VALUE are not read" },
  });
  const { hits } = scan(tree.root);
  assert.deepEqual(
    hits.map((h) => [h.token, h.file, h.line, h.spelling, h.kind]),
    [
      [
        "matching_paused",
        `${LOCALES_DIR}/ja/org.json`,
        4,
        "org:webhooks.kinds.matching_paused",
        "locale-key",
      ],
    ],
  );
});

// --- the gate ---------------------------------------------------------------------------------

test("gate: the real tree's hits equal the committed baseline — no spread, nothing to shrink", () => {
  const report = real();
  assert.deepEqual(report.violations, []);
  assert.ok(
    report.census.hits > 0,
    "the baseline is not empty yet; a zero here would be a scan that read nothing",
  );
});

test("gate: the committed baseline is the bootstrap of today's hits, token → sorted files", () => {
  const committed = JSON.parse(readFileSync(join(REPO_ROOT, BASELINE_FILE), "utf8"));
  assert.deepEqual(committed, pairsOf(real().hits));
  const tokens = Object.keys(committed);
  assert.deepEqual(tokens, [...tokens].sort());
  const banned = new Set(BANNED_TOKENS.map((row) => row.token));
  for (const [token, files] of Object.entries(committed)) {
    assert.ok(banned.has(token), token);
    assert.deepEqual(files, [...new Set(files)].sort(), token);
  }
});

test("wiring: the CLI exits 0 on the real tree and 2 on a bad argument", () => {
  const script = join(REPO_ROOT, "scripts/ee-vocabulary-guard.mjs");
  const ok = spawnSync(process.execPath, [script], { cwd: REPO_ROOT, encoding: "utf8" });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /ee-vocabulary ok — scanned \d+ source files and \d+ locale files/);
  const bad = spawnSync(process.execPath, [script, "--bogus"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /usage:/);
});
