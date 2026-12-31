// Acceptance tests for check-design-tokens.mjs — every rule gets a
// violation fixture that fails and a clean fixture that passes, the §3/§10⇄
// @theme sync is exercised in both directions, and the Biome GritQL plugin
// (biome-plugins/no-raw-color-css.grit) is driven through real `biome lint`
// runs for its error(exit≠0) contract.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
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
  CANON_DOC,
  DEFAULT_TYPE_SCALE_CLASSES,
  DESIGN_LEDGER,
  LEGACY_CLASS_ALLOWLIST,
  TOKEN_CSS,
  checkAmber,
  checkArbitraryValues,
  checkCanonSync,
  checkDefaultTypeScale,
  checkDesignTokens,
  checkEmptyActionReason,
  checkHandwrittenPrimitives,
  checkLedgerNumbering,
  checkLegacyClasses,
  checkPageCanvas,
  checkRawColors,
  checkSignoutOutsideShell,
  checkWidthBoundGap,
  findInlineStyleViolations,
  listScanFiles,
} = await import("./check-design-tokens.mjs");

const TSX = "apps/web/app/routes/fixture.tsx";

// --- rule 1: raw colors -----------------------------------------------------

test("rule 1: raw hex and rgb() in tsx are violations", () => {
  const hits = checkRawColors(TSX, 'const a = "#ff0000";\nconst b = "rgba(1, 2, 3, 0.5)";\n');
  assert.equal(hits.length, 2);
  assert.equal(hits[0].line, 1);
  assert.equal(hits[1].line, 2);
});

test("rule 1: the brand constants module admits exactly the §3 bg pair", () => {
  const file = "apps/web/app/brand.ts";
  assert.equal(checkRawColors(file, 'const LIGHT = "#fafafa";\nconst DARK = "#12122a";').length, 0);
  assert.equal(checkRawColors(file, 'const OTHER = "#ffffff";').length, 1);
});

test("rule 1: the brand resolver admits its rgba() template, nothing more", () => {
  const file = "apps/web/app/brand.server.ts";
  assert.equal(checkRawColors(file, "return `rgba(${r}, ${g}, ${b}, ${alpha})`;").length, 0);
  assert.equal(checkRawColors(file, 'const HEX = "#4a6cf7";').length, 1);
});

test("rule 1: token references via var() are clean", () => {
  assert.equal(checkRawColors(TSX, 'const c = "var(--color-wire)";\n').length, 0);
});

// --- rule 2: arbitrary values ------------------------------------------------

test("rule 2: Tailwind arbitrary values are violations", () => {
  const hits = checkArbitraryValues(TSX, '<div className="w-[13px] text-[#fff]" />');
  assert.equal(hits.length, 2);
});

test("rule 2: variant selectors and the var shorthand are exempt", () => {
  const clean =
    '<div className="data-[state=open]:underline supports-[display:grid]:grid bg-(--color-bg)" />';
  assert.equal(checkArbitraryValues(TSX, clean).length, 0);
});

// --- rule 3: inline styles ---------------------------------------------------

test("rule 3: custom-property bridges are the allowed form", () => {
  const bridge = '<div style={{ "--meter-value": `${score}%` }} />';
  assert.equal(findInlineStyleViolations(TSX, bridge).length, 0);
  const cast = '<div style={{ "--x": v } as React.CSSProperties} />';
  assert.equal(findInlineStyleViolations(TSX, cast).length, 0);
});

test("rule 3: plain objects, mixed objects, and expressions are violations", () => {
  assert.equal(findInlineStyleViolations(TSX, "<div style={{ width: '5%' }} />").length, 1);
  assert.equal(findInlineStyleViolations(TSX, '<div style={{ "--x": v, width: 1 }} />').length, 1);
  assert.equal(findInlineStyleViolations(TSX, "<div style={someStyle} />").length, 1);
  assert.equal(findInlineStyleViolations(TSX, "<div style={cond ? a : b} />").length, 1);
});

// --- rule 4: amber allowlist ---------------------------------------------------

test("rule 4: amber references outside the allowlist are violations", () => {
  const text = '<div className="bg-amber text-amber-tint" style={{ color: "#ff9e2b" }} />';
  const rules = checkAmber(TSX, text).map((v) => v.rule);
  assert.ok(rules.length >= 2, "utility + hex forms are caught");
  assert.equal(checkAmber(TSX, "rgba(255, 158, 43, 0.16)").length, 1);
  assert.equal(checkAmber(TSX, "rgb(255, 158, 43)").length, 1, "alpha-less rgb() form too");
});

test("rule 4: app.css (the token definition) is allowlisted", () => {
  assert.equal(checkAmber(TOKEN_CSS, "--color-amber: #ff9e2b;").length, 0);
});

// --- rule 6: legacy classes ----------------------------------------------------

test("rule 6: legacy class tokens in every className string form are violations", () => {
  const text = [
    '<main className="page">',
    "<header className={'page-header'}>",
    "<ul className={`stack ${extra}`}>",
    '<li className={selected ? "entry saved" : "entry"}>',
    '<span className={cn("badge", FOCUS_RING)}>',
  ].join("\n");
  const hits = checkLegacyClasses(TSX, text);
  assert.deepEqual(
    hits.map((v) => v.line),
    [1, 2, 3, 4, 4, 4, 5],
  );
  assert.ok(hits.every((v) => v.rule === "legacy-class"));
});

test("rule 6: the allowlist seat exempts a listed file and remains empty in production", () => {
  assert.equal(LEGACY_CLASS_ALLOWLIST.size, 0, "the production allowlist stays empty");
  // The exemption mechanism itself is pinned with an explicit fixture entry
  // (added and removed here — never a real file).
  const fixture = "apps/web/app/routes/__allowlist-fixture__.tsx";
  LEGACY_CLASS_ALLOWLIST.add(fixture);
  try {
    assert.equal(checkLegacyClasses(fixture, '<main className="page">').length, 0);
  } finally {
    LEGACY_CLASS_ALLOWLIST.delete(fixture);
  }
  // A route outside the (empty) allowlist is born clean — enforced.
  assert.equal(checkLegacyClasses("apps/web/app/routes/newcomer.tsx", "").length, 0);
  assert.equal(
    checkLegacyClasses("apps/web/app/routes/newcomer.tsx", '<div className="entry" />').length,
    1,
  );
});

test("rule 6: whole-token match only — near-miss tokens and non-className strings pass", () => {
  const clean = [
    '<div className="sg-page pagination entry-card meta page-x" />',
    '<nav aria-label="Breadcrumbs" className={cn(FOCUS_RING)} />',
    'const key = t("candidates:badge.label");',
    '<div className={`sg-${section}`} data-testid="section" />',
  ].join("\n");
  assert.deepEqual(checkLegacyClasses(TSX, clean), []);
});

test("rule 6: template-literal interpolations are stripped before token split", () => {
  assert.equal(checkLegacyClasses(TSX, "<div className={`${badge} card`} />").length, 0);
  assert.equal(checkLegacyClasses(TSX, "<div className={`${x} badge`} />").length, 1);
});

// --- rule 7: handwritten primitive signatures ---------------------------------

test("rule 7: banner/empty-state class pairs in one literal outside components/ui fail", () => {
  const banner =
    '<p className="m-0 rounded-input border border-error-text bg-error-tint px-3 py-2 text-body text-error-text" />';
  const success =
    '<p className="rounded-input border border-success-text bg-success-tint px-3 py-2" />';
  const empty = '<p className="rounded-card border-dashed px-5 py-8 text-center" />';
  for (const text of [banner, success, empty]) {
    const hits = checkHandwrittenPrimitives(TSX, text);
    assert.equal(hits.length, 1, text);
    assert.equal(hits[0].rule, "handwritten-primitive");
  }
});

test("rule 7: module-constant indirection is caught (string pattern, not name grep)", () => {
  const text =
    'const EMPTY_CLASSES =\n  "m-0 rounded-card border border-border-soft border-dashed px-5 py-8 text-center text-body text-fg-muted";\n';
  const hits = checkHandwrittenPrimitives(TSX, text);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].line, 2);
});

test("rule 7: components/ui may write the faces; split literals and Banner usage pass", () => {
  const faces = '"border-error-text bg-error-tint text-error-text"';
  assert.equal(
    checkHandwrittenPrimitives("apps/web/app/components/ui/banner.tsx", faces).length,
    0,
  );
  // Half a signature per literal is not a copy.
  const split = '<div className="bg-error-tint" /><div className="border-error-text" />';
  assert.equal(checkHandwrittenPrimitives(TSX, split).length, 0);
  // The migrated form.
  assert.equal(
    checkHandwrittenPrimitives(TSX, '<Banner variant="error" data-testid="x">{error}</Banner>')
      .length,
    0,
  );
  // Whole-token match only: text-center alone, border-dashed inside a longer token, etc.
  assert.equal(
    checkHandwrittenPrimitives(TSX, '<div className="text-center sg-border-dashed" />').length,
    0,
  );
});

// --- rule 12: Tailwind default type-scale names ---------------------------------

test("rule 12: the default names in an attribute, behind a variant, and in a module const fail", () => {
  const forms = [
    '<p className="text-sm text-fg-muted" />',
    '<p className="sm:text-lg" />',
    'const BALANCE = "mt-2 text-3xl";',
  ];
  for (const text of forms) {
    const hits = checkDefaultTypeScale(TSX, text);
    assert.equal(hits.length, 1, text);
    assert.equal(hits[0].rule, "default-type-scale");
    assert.equal(hits[0].line, 1);
  }
});

test("rule 12: every default name rings, with or without a variant prefix or `!`", () => {
  for (const cls of DEFAULT_TYPE_SCALE_CLASSES) {
    for (const spelled of [cls, `md:${cls}`, `data-[state=open]:${cls}`, `!${cls}`, `${cls}!`]) {
      assert.equal(checkDefaultTypeScale(TSX, `<p className="${spelled}" />`).length, 1, spelled);
    }
  }
});

test("rule 12: a comment's apostrophe cannot hide the next className (the org-billing window)", () => {
  // Measured on origin/main: `// … the forms' errors` opened a phantom '…'
  // literal that swallowed 86 lines including the balance block, so a planted
  // text-sm there passed unseen and later hits were attributed to line 277.
  const text = [
    "// Validation keeps the forms' errors on the page.",
    '<span className="text-sm">x</span>',
    "/* the page's own note */",
    '<p className="text-lg" />',
  ].join("\n");
  assert.deepEqual(
    checkDefaultTypeScale(TSX, text).map((v) => v.line),
    [2, 4],
  );
  // A `//` inside a string is a string, not a comment — the literal still scans.
  assert.equal(
    checkDefaultTypeScale(TSX, '<a className="text-sm" href="https://x.test/" />').length,
    1,
  );
  // Rule 7 shares the scanner: the same window no longer hides a primitive face.
  const face = [
    "// the form's errors",
    '<p className="border-dashed px-5 py-8 text-center" />',
  ].join("\n");
  assert.equal(checkHandwrittenPrimitives(TSX, face).length, 1);
});

test("rule 12: the line-height modifier and a string inside a template interpolation still ring", () => {
  assert.equal(checkDefaultTypeScale(TSX, '<p className="text-sm/6" />').length, 1);
  assert.equal(checkDefaultTypeScale(TSX, '<p className="md:text-lg/tight" />').length, 1);
  const ternary = '<p className={`flex ${open ? "text-sm" : "text-meta"}`} />';
  assert.equal(checkDefaultTypeScale(TSX, ternary).length, 1);
  // A `/` inside brackets is a value, not a modifier boundary.
  assert.equal(checkDefaultTypeScale(TSX, '<p className="bg-[url(/a/text-sm)]" />').length, 0);
  // Round 2: a named group's `/` is part of the variant, the modifier after it still cuts.
  assert.equal(
    checkDefaultTypeScale(TSX, '<p className="group-hover/edit:text-sm/6" />').length,
    1,
  );
  // Round 2: nested braces inside the interpolation do not end it early.
  const nested = '<p className={`flex ${cn({ a: open }, "text-sm")}`} />';
  assert.equal(checkDefaultTypeScale(TSX, nested).length, 1);
  // An unterminated `${` is not valid source; the text still scans as tokens.
  assert.equal(checkDefaultTypeScale(TSX, "const x = `${open text-sm`;").length, 1);
});

test("rule 12: the §10 steps, colours, alignment and near-miss tokens are clean", () => {
  const clean = [
    '<p className="text-stat leading-stat text-meta text-fg text-center" />',
    '<p className={cn("text-legend", open && "text-section")} />',
    '<p className="text-sm-foo supports-[display:grid]:text-body" />',
    "<p className={`text-${step}`} />",
    // An i18n key: `usage:` strips as a variant, `text-base.label` is not a
    // whole-token match — the rule reads every literal (the rule-7 reach), so
    // the near-miss has to be pinned, not assumed.
    'const key = t("usage:text-base.label");',
  ].join("\n");
  assert.deepEqual(checkDefaultTypeScale(TSX, clean), []);
});

test("rule 12 ANCHOR: the banned set is exactly the installed Tailwind theme.css --text-* names", () => {
  const themeCss = join(REPO_ROOT, "apps/web/node_modules/tailwindcss/theme.css");
  assert.ok(existsSync(themeCss), "tailwindcss theme.css is installed under apps/web");
  const names = new Set();
  for (const match of readFileSync(themeCss, "utf8").matchAll(/^\s*--text-([a-z0-9]+)\s*:/gm)) {
    names.add(`text-${match[1]}`);
  }
  assert.equal(names.size, 13, [...names].join(" "));
  assert.deepEqual([...DEFAULT_TYPE_SCALE_CLASSES].sort(), [...names].sort());
});

// --- rule 8: signout outside the shell -----------------------------------------

test("rule 8: a signout form action in a route file fails (both realms)", () => {
  const candidate = '<Form method="post" action="/signout">\n  <Button>Sign out</Button>\n</Form>';
  const staff = '<Form method="post" action="/org/signout">\n  <Button>Sign out</Button>\n</Form>';
  for (const text of [candidate, staff]) {
    const hits = checkSignoutOutsideShell(TSX, text);
    assert.equal(hits.length, 1, text);
    assert.equal(hits[0].rule, "signout-outside-shell");
    assert.equal(hits[0].line, 1);
  }
});

test("rule 8: the shell context menu, the signout routes, and the gated onboarding page are allowlisted", () => {
  const staffForm = '<form method="post" action="/org/signout" />';
  const candidateForm = '<form method="post" action="/signout" />';
  for (const file of [
    "apps/web/app/components/shell/context-menu.tsx",
    "apps/web/app/routes/signout.tsx",
    "apps/web/app/routes/org-signout.tsx",
    // While the account gates hold, the shell context menu is
    // unreachable — the onboarding page carries its own quiet signout.
    "apps/web/app/routes/org-onboarding.tsx",
    // The legal-revision interstitial faces have the same gated side-entrance
    // shape — "do not agree" needs a sign-out exit on each face.
    "apps/web/app/routes/legal-notice.tsx",
    "apps/web/app/routes/org-legal-notice.tsx",
  ]) {
    assert.equal(checkSignoutOutsideShell(file, staffForm).length, 0, file);
    assert.equal(checkSignoutOutsideShell(file, candidateForm).length, 0, file);
  }
});

test("rule 8: navigation links and redirects to the signout routes are clean", () => {
  const text = '<Link to="/signout">…</Link>\nreturn redirect("/org/signout");';
  assert.equal(checkSignoutOutsideShell(TSX, text).length, 0);
});

// --- rule 9: empty-action reason -----------------------------------------------

test("rule 9: action={null} without an empty-action-none reason fails", () => {
  const bare = '<EmptyState title={t("x.empty")} action={null} data-testid="x-empty" />';
  const hits = checkEmptyActionReason(TSX, bare);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].rule, "empty-action-reason");
  assert.equal(hits[0].line, 1);
});

test("rule 9: a same-line or within-3-preceding-lines marker exempts", () => {
  const sameLine =
    "<EmptyState title={x} action={null} /> {/* empty-action-none: waiting for inflow is correct */}\n";
  assert.equal(checkEmptyActionReason(TSX, sameLine).length, 0);
  const preceding = [
    "<EmptyState",
    "  title={x}",
    "  // empty-action-none: waiting for inflow is correct",
    "  action={null}",
    "/>",
  ].join("\n");
  assert.equal(checkEmptyActionReason(TSX, preceding).length, 0);
  const thirdLineUp = [
    "// empty-action-none: waiting for inflow is correct",
    "<EmptyState",
    "  title={x}",
    "  action={null}",
    "/>",
  ].join("\n");
  assert.equal(checkEmptyActionReason(TSX, thirdLineUp).length, 0);
});

test("rule 9: a reason-less marker does NOT exempt, and four lines up is too far", () => {
  const noReason = "// empty-action-none:\n<EmptyState title={x} action={null} />\n";
  assert.equal(checkEmptyActionReason(TSX, noReason).length, 1, "the reason is mandatory");
  const tooFar = [
    "// empty-action-none: reason",
    "<EmptyState",
    "  className={y}",
    "  title={x}",
    "  action={null}",
    "/>",
  ].join("\n");
  assert.equal(checkEmptyActionReason(TSX, tooFar).length, 1, "4 lines up is out of the window");
});

test("rule 9: a real action and a conditional expression are not the literal form", () => {
  const real = "<EmptyState title={x} action={<Link to=\"/search\">{t('go')}</Link>} />";
  assert.equal(checkEmptyActionReason(TSX, real).length, 0);
  const conditional =
    '<EmptyState title={x} action={tab === "all" ? null : <Link to="/">x</Link>} />';
  assert.equal(checkEmptyActionReason(TSX, conditional).length, 0);
});

// --- rule 5: canon sync --------------------------------------------------------

const MINI_DOC = `
## 3. Token vocabulary

| Token | light | dark | Usage |
| -------- | -------------------- | ----------------------- | -------- |
| \`bg\` | \`#fafafa\` (paper) | \`#12122a\` | Page background |
| \`border\` | \`rgba(26,26,46,.14)\` | \`rgba(236,236,244,.16)\` | Border |
| \`amber\` | \`#ff9e2b\` | \`#ff9e2b\` (same) | Decision |

## 10. Typography and spacing

| px | Usage |
| --- | ---- |
| 15 | Body |
| 22 | Heading |

## 11. Next section
`;

const MINI_CSS = `@import "tailwindcss";

@theme {
  --color-*: initial;
  --color-bg: light-dark(#fafafa, #12122a);
  --color-border: light-dark(rgba(26, 26, 46, 0.14), rgba(236, 236, 244, 0.16));
  --color-amber: #ff9e2b;
  --text-body: 15px;
  --text-body--line-height: 1.7;
  --text-page: 22px;
}
`;

test("rule 5: doc and css in sync pass (rgba/.14 formatting normalized, amber single-value)", () => {
  assert.deepEqual(checkCanonSync(MINI_DOC, MINI_CSS), []);
});

test("rule 5: a css value drift fails per scheme", () => {
  const drifted = MINI_CSS.replace("#12122a", "#000000");
  const hits = checkCanonSync(MINI_DOC, drifted);
  assert.equal(hits.length, 1);
  assert.match(hits[0].message, /dark value/);
});

test("rule 5: a doc-side edit fails the same run (two-way)", () => {
  const editedDoc = MINI_DOC.replace("`#fafafa` (paper)", "`#f0f0f0` (paper)");
  assert.equal(checkCanonSync(editedDoc, MINI_CSS).length, 1);
});

test("rule 5: missing and extra tokens fail in both directions", () => {
  const cssMissing = MINI_CSS.replace(
    "  --color-border: light-dark(rgba(26, 26, 46, 0.14), rgba(236, 236, 244, 0.16));\n",
    "",
  );
  assert.match(checkCanonSync(MINI_DOC, cssMissing)[0].message, /is not defined/);
  const cssExtra = MINI_CSS.replace("@theme {", "@theme {\n  --color-mystery: #123456;");
  assert.match(checkCanonSync(MINI_DOC, cssExtra)[0].message, /is not in the §3 table/);
});

test("rule 5: the §10 type scale is synced in both directions", () => {
  const cssMissing = MINI_CSS.replace("  --text-page: 22px;\n", "");
  assert.match(checkCanonSync(MINI_DOC, cssMissing)[0].message, /22px/);
  const cssExtra = MINI_CSS.replace(
    "--text-page: 22px;",
    "--text-page: 22px;\n  --text-huge: 90px;",
  );
  assert.match(checkCanonSync(MINI_DOC, cssExtra)[0].message, /90px/);
});

test("rule 5: an apostrophe in a css comment cannot derail the @theme block scan", () => {
  // Regression: matchBrace treats ' as a string opener — without comment
  // stripping, "Tailwind's" would swallow the closing brace and later rules'
  // custom properties would leak in as theme tokens.
  const commented = MINI_CSS.replace(
    "@theme {",
    "@theme {\n  /* keep Tailwind's default spacing */",
  ).concat("\n.later { --color-smuggled: #bad; }\n");
  assert.deepEqual(checkCanonSync(MINI_DOC, commented), []);
});

test("rule 5: an unparsable @theme block fails loudly instead of scanning past it", () => {
  const unclosed = "@theme {\n  --color-bg: light-dark(#fafafa, #12122a);\n";
  const hits = checkCanonSync(MINI_DOC, unclosed);
  assert.equal(hits.length, 1);
  assert.match(hits[0].message, /cannot parse/);
});

// --- rule 11: ledger numbering ---------------------------------------------------

const MINI_LEDGER = `# Design ruling ledger

## The first rulings

- **D-001** in force from 2026-01-01 — the first.
- **D-002** in force from 2026-01-02 — the second (it cites D-001).
`;

test("rule 11: two entries with the same number fail on the second line, naming both", () => {
  const hits = checkLedgerNumbering("- **D-001** a\n\n- **D-002** b\n\n- **D-002** c\n");
  assert.equal(hits.length, 1);
  assert.equal(hits[0].rule, "ledger-duplicate-number");
  assert.equal(hits[0].file, DESIGN_LEDGER);
  assert.equal(hits[0].line, 5);
  assert.match(hits[0].message, /D-002 is numbered twice, on line 3 and line 5/);
});

test("rule 11: three entries with one number are two findings", () => {
  assert.deepEqual(
    checkLedgerNumbering("- **D-007** a\n- **D-007** b\n- **D-007** c\n").map((v) => v.line),
    [2, 3],
  );
});

test("rule 11: distinct numbers pass; body cross-references and other numbers never count", () => {
  assert.deepEqual(checkLedgerNumbering(MINI_LEDGER), []);
  const nearMiss = [
    "- **D-081** a (D-081 is cited in the body too)",
    "  a continuation line of D-081, not an entry at the line start",
    "- **D-0815** a different number",
    "- D-081 a line without the bold is not an entry",
    "> - **D-081** inside a block quote",
  ].join("\n");
  assert.deepEqual(checkLedgerNumbering(nearMiss), []);
});

test("rule 11: a dropped leading zero is the same number, not an escape", () => {
  const hits = checkLedgerNumbering("- **D-081** a\n- **D-81** b\n- **D-0081** c\n");
  assert.deepEqual(
    hits.map((v) => v.line),
    [2, 3],
  );
  assert.match(hits[0].message, /D-081 is numbered twice, on line 1 and line 2/);
});

test("rule 11: a ledger with no entry at all is unparsed, not green", () => {
  const hits = checkLedgerNumbering("# Ledger\n\nBody text only.\n");
  assert.equal(hits.length, 1);
  assert.equal(hits[0].rule, "ledger-unparsed");
});

// --- rule 13: a width ceiling and floor one pixel apart ---------------------------

const gap = (text) => checkWidthBoundGap(TSX, text);
const rail = (ceiling, floor) =>
  `const LINK = "px-3 ${ceiling}rounded-full";\nexport function F() {\n  return <nav className="flex ${floor}flex-col" />;\n}\n`;

test("rule 13: max-[980px]: beside min-[981px]: leaves 980 in neither, and fails once at the ceiling's line", () => {
  const hits = gap(rail("max-[980px]:", "min-[981px]:"));
  assert.equal(hits.length, 1, JSON.stringify(hits));
  assert.equal(hits[0].rule, "width-bound-gap");
  assert.equal(hits[0].file, TSX);
  assert.equal(hits[0].line, 1);
  assert.match(hits[0].message, /max-\[980px\]: and min-\[981px\]: leave a width in neither/);
  // The repair it names keeps 980 in the chip row: the ceiling takes the floor's number.
  assert.match(hits[0].message, /with the same number \(make the ceiling max-\[981px\]:;/);
});

test("rule 13: max-[982px]: beside min-[981px]: puts 981 in both, and fails", () => {
  const hits = gap(rail("max-[982px]:", "min-[981px]:"));
  assert.equal(hits.length, 1, JSON.stringify(hits));
  assert.match(hits[0].message, /max-\[982px\]: and min-\[981px\]: put a width in both/);
});

test("rule 13: container bounds are their own pair, and rem is read at 16px", () => {
  const hits = gap(rail("@max-[559px]:", "@min-[35rem]:"));
  assert.equal(hits.length, 1, JSON.stringify(hits));
  assert.match(hits[0].message, /@max-\[559px\]: and @min-\[35rem\]: leave a width in neither/);
  // A viewport ceiling and a container floor measure different boxes.
  assert.deepEqual(gap(rail("max-[559px]:", "@min-[35rem]:")), []);
  assert.deepEqual(gap(rail("@max-[980px]:", "min-[981px]:")), []);
  // A named container keeps its bound, and is compared with its own name only.
  const named = gap(rail("@max-[900px]/main:", "@min-[901px]/main:"));
  assert.equal(named.length, 1, JSON.stringify(named));
  assert.match(named[0].message, /make the ceiling @max-\[901px\]\/main:;/);
  assert.deepEqual(gap(rail("@max-[900px]/main:", "@min-[901px]/side:")), []);
  // An unnamed query answers to the nearest container, which may be the named one.
  assert.equal(gap(rail("@max-[900px]/main:", "@min-[901px]:")).length, 1);
  assert.equal(gap(rail("@max-[900px]:", "@min-[901px]/main:")).length, 1);
  // The container floor's short spelling is a floor.
  assert.equal(gap(rail("@max-[900px]:", "@[901px]:")).length, 1);
  assert.deepEqual(gap(rail("@max-[901px]:", "@[901px]:")), []);
});

test("rule 13: a bound stacked among other variants is read", () => {
  const hits = gap(
    rail("dark:max-[980px]:aria-[current=page]:border-transparent ", "hover:min-[981px]:"),
  );
  assert.equal(hits.length, 1, JSON.stringify(hits));
  // Many classes on one pair are one finding, not one per class.
  assert.equal(
    gap('const A = "max-[980px]:px-3 max-[980px]:py-0.5 min-[981px]:sticky min-[981px]:top-20";\n')
      .length,
    1,
  );
  // Inside a template's interpolation, the way rule 12 reads.
  assert.equal(
    gap('const A = `flex ${open ? "max-[980px]:hidden" : "min-[981px]:grid"}`;\n').length,
    1,
  );
});

test("rule 13: the same number, a lone ceiling and neighbouring floors are clean", () => {
  assert.deepEqual(gap(rail("max-[981px]:", "min-[981px]:")), []);
  assert.deepEqual(gap(rail("max-[61.25rem]:", "min-[980px]:")), []);
  assert.deepEqual(gap(rail("max-[560px]:", "")), []);
  assert.deepEqual(gap(rail("", "min-[981px]:")), []);
  assert.deepEqual(
    gap('const A = "min-[1000px]:grid min-[1001px]:sticky max-[560px]:hidden";\n'),
    [],
  );
  // Two pixels apart is two breakpoints, not a slip of one.
  assert.deepEqual(gap(rail("max-[979px]:", "min-[981px]:")), []);
  // A unit the rule cannot compare says nothing; a comment is not a class.
  assert.deepEqual(gap(rail("max-[60em]:", "min-[961px]:")), []);
  assert.deepEqual(gap('// max-[980px]: was the slip\nconst A = "min-[981px]:grid";\n'), []);
  // An arbitrary VALUE is not a variant.
  assert.deepEqual(gap('const A = "max-w-[980px] min-w-[981px]";\n'), []);
});

// --- whole-tree runs (tmp tree) ------------------------------------------------

function makeTree(t) {
  const root = mkdtempSync(join(tmpdir(), "design-tokens-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "apps/web/app/routes"), { recursive: true });
  mkdirSync(join(root, "docs/design"), { recursive: true });
  writeFileSync(join(root, CANON_DOC), MINI_DOC);
  writeFileSync(join(root, TOKEN_CSS), MINI_CSS);
  writeFileSync(join(root, DESIGN_LEDGER), MINI_LEDGER);
  return root;
}

const styles = (n) =>
  `export function F() {\n  return <div>${Array.from({ length: n }, () => "<i style={{ width: 1 }} />").join("")}</div>;\n}\n`;

test("a file that vanishes between enumeration and read is a skip, not a crash", (t) => {
  const root = makeTree(t);
  writeFileSync(join(root, TSX), "export function F() {\n  return null;\n}\n");
  // A dangling symlink is the deterministic stand-in for the race: it appears
  // in readdir but ENOENTs on stat/read — exactly like a sibling test's
  // on-tree fixture deleted after enumeration.
  symlinkSync(
    join(root, "apps/web/app/routes/gone.tsx"),
    join(root, "apps/web/app/routes/vanished.tsx"),
  );
  assert.deepEqual(listScanFiles(root), [TOKEN_CSS, TSX]);
  assert.deepEqual(checkDesignTokens(root).violations, []);
});

test("SHAPE: the scan roots are exactly apps/web/app — a packages/ee/web tree beside it is not read", (t) => {
  const root = makeTree(t);
  writeFileSync(join(root, TSX), "export function F() {\n  return null;\n}\n");
  // A rule-12 violation planted where the retired EE web root used to be: if
  // the root ever rejoins SCAN_DIRS the planted file is listed and fires, so
  // the empty verdict below is a measurement, not a scan over nothing.
  const ee = "packages/ee/web/routes/x.tsx";
  mkdirSync(join(root, "packages/ee/web/routes"), { recursive: true });
  writeFileSync(join(root, ee), '<p className="mt-1 text-sm text-fg-muted" />');
  assert.deepEqual(listScanFiles(root), [TOKEN_CSS, TSX]);
  assert.deepEqual(checkDesignTokens(root).violations, []);
});

test("rule 3 on a tree: every inline style outside the bridge is a violation", (t) => {
  const root = makeTree(t);
  writeFileSync(join(root, TSX), styles(2));
  const inline = checkDesignTokens(root).violations.filter((v) => v.rule === "inline-style");
  assert.deepEqual(
    inline.map((v) => [v.file, v.line]),
    [
      [TSX, 2],
      [TSX, 2],
    ],
  );
});

test("rule 11 on a tree: a planted duplicate fails, a missing ledger fails", (t) => {
  const root = makeTree(t);
  writeFileSync(
    join(root, DESIGN_LEDGER),
    `${MINI_LEDGER}\n- **D-002** the third, numbered twice.\n`,
  );
  const planted = checkDesignTokens(root).violations;
  assert.ok(
    planted.some((v) => v.rule === "ledger-duplicate-number" && /D-002/.test(v.message)),
    JSON.stringify(planted),
  );

  rmSync(join(root, DESIGN_LEDGER));
  const missing = checkDesignTokens(root).violations;
  assert.ok(
    missing.some((v) => v.rule === "ledger-duplicate-number" && /is missing/.test(v.message)),
    JSON.stringify(missing),
  );
});

test("rule 13 on a tree: a pair in one file fails in ts and tsx; the same pair split over two files is not read", (t) => {
  const root = makeTree(t);
  const ceiling = 'export const LINK = "max-[980px]:rounded-full";\n';
  const floor = 'export const RAIL = "min-[981px]:flex-col";\n';
  writeFileSync(join(root, "apps/web/app/routes/link.ts"), ceiling);
  writeFileSync(join(root, "apps/web/app/routes/rail.tsx"), floor);
  // The rule's reach, recorded: a ceiling in a component and a floor in a
  // route are two files, and the rule compares inside one.
  assert.deepEqual(checkDesignTokens(root).violations, []);

  writeFileSync(join(root, "apps/web/app/routes/link.ts"), ceiling + floor);
  writeFileSync(join(root, "apps/web/app/routes/rail.tsx"), floor + ceiling);
  assert.deepEqual(
    checkDesignTokens(root).violations.map((v) => [v.file, v.rule]),
    [
      ["apps/web/app/routes/link.ts", "width-bound-gap"],
      ["apps/web/app/routes/rail.tsx", "width-bound-gap"],
    ],
  );
});

test("the default palette is wiped: @theme namespace wipe + no red-500 in build output", (t) => {
  const css = readFileSync(join(REPO_ROOT, TOKEN_CSS), "utf8");
  for (const ns of ["--color-*", "--text-*", "--font-*", "--radius-*"]) {
    assert.ok(css.includes(`${ns}: initial;`), `${ns} wipe line present`);
  }
  const assets = join(REPO_ROOT, "apps/web/build/client/assets");
  if (!existsSync(assets)) {
    t.diagnostic("apps/web build output absent (turbo cache hit?) — source-level assertions only");
    return;
  }
  for (const file of readdirSync(assets).filter((f) => f.endsWith(".css"))) {
    const built = readFileSync(join(assets, file), "utf8");
    assert.ok(!built.includes("--color-red-500"), `${file} has no default palette variable`);
    assert.ok(!built.includes("bg-red-500"), `${file} has no default palette utility`);
  }
});

// --- Biome GritQL plugin (criterion: error exit ≠ 0) -----------------------------

// The fixtures live under a temp parent the test owns, never in the real tree:
// the plugin row in biome.json matches `**/apps/web/app/**`, so an absolute path
// that carries those segments is linted by the repository's own configuration,
// found from `cwd`. `--vcs-use-ignore-file=false` drops only the .gitignore
// rules — macOS's tmpdir is /var/folders/…, which the root .gitignore's `var/`
// row would otherwise make biome ignore.
function biomeLint(absPath) {
  return spawnSync(
    join(REPO_ROOT, "node_modules/.bin/biome"),
    ["lint", "--vcs-use-ignore-file=false", absPath],
    { cwd: REPO_ROOT, encoding: "utf8" },
  );
}

// An ignored file is a run that judged nothing; it must not read as clean.
function assertLinted(run, name) {
  assert.match(run.stdout + run.stderr, /Checked 1 file\b/, `biome must have read ${name}`);
}

test("biome plugin: css raw color errors (exit 1), var() and custom properties stay clean", (t) => {
  const parent = mkdtempSync(join(tmpdir(), "design-token-biome-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const dir = join(parent, "apps/web/app");
  mkdirSync(dir, { recursive: true });

  writeFileSync(join(dir, "error.css"), ".fixture {\n  background: #fff;\n}\n");
  const css = biomeLint(join(dir, "error.css"));
  assertLinted(css, "error.css");
  assert.notEqual(css.status, 0, "error severity must fail biome lint");
  assert.match(css.stdout + css.stderr, /Raw color value/);

  writeFileSync(
    join(dir, "clean.css"),
    ".fixture {\n  background: var(--color-surface);\n  --bridge: #fff;\n}\n",
  );
  const clean = biomeLint(join(dir, "clean.css"));
  assertLinted(clean, "clean.css");
  assert.equal(clean.status, 0, "var() usage and custom-property declarations stay clean");
});

// --- rule 10: the page container -------------------------------------------

const mainWith = (main, inner) => `<main className="${main}">\n  <div className="${inner}">`;

test("rule 10: the outer frame plus the one inner canvas is clean", () => {
  assert.equal(
    checkPageCanvas(TSX, mainWith("mx-auto w-full max-w-shell p-6", "mx-auto w-full max-w-shell"))
      .length,
    0,
  );
});

test("rule 10: the retired page-type canvases are violations — one canvas for every page", () => {
  for (const canvas of ["max-w-7xl", "max-w-decision", "max-w-availability", "max-w-form"]) {
    const hits = checkPageCanvas(
      TSX,
      mainWith("mx-auto w-full max-w-shell p-6", `mx-auto w-full ${canvas}`),
    );
    assert.equal(hits.length, 1, canvas);
    assert.match(hits[0].message, /max-w-shell on every page/);
    assert.match(hits[0].message, new RegExp(canvas));
  }
});

test("rule 10: a type canvas on <main> is a violation", () => {
  const hits = checkPageCanvas(TSX, mainWith("mx-auto w-full max-w-decision p-6", "space-y-4"));
  assert.ok(
    hits.some((v) =>
      /only width <main> may carry is the outer frame's max-w-shell/.test(v.message),
    ),
  );
});

test("rule 10: a missing inner canvas is a violation — full width must be spelled out", () => {
  const hits = checkPageCanvas(
    TSX,
    '<main className="mx-auto w-full max-w-shell p-6">\n  <PageHeader />',
  );
  assert.equal(hits.length, 1);
  assert.match(
    hits[0].message,
    /inner canvas div directly under <main> is max-w-shell on every page/,
  );
});

test("rule 10: any other width on the inner canvas is a violation", () => {
  const hits = checkPageCanvas(
    TSX,
    mainWith("mx-auto w-full max-w-shell p-6", "mx-auto w-full max-w-5xl"),
  );
  assert.equal(hits.length, 1);
});

test("rule 10: the retired px-4 py-6 pb-16 padding is a violation", () => {
  const hits = checkPageCanvas(
    TSX,
    mainWith("mx-auto w-full max-w-shell px-4 py-6 pb-16 lg:px-8", "mx-auto w-full max-w-7xl"),
  );
  assert.ok(hits.some((v) => /outer frame/.test(v.message)));
});

test("rule 10: a canvas handed down as {body} resolves through the binding", () => {
  const ok = `const body = (\n  <div className="mx-auto w-full max-w-shell flex-1">\n);\n<main className="mx-auto w-full max-w-shell p-6">{body}</main>`;
  assert.equal(checkPageCanvas(TSX, ok).length, 0);
  const bare = `const body = (\n  <div className="flex flex-1">\n);\n<main className="mx-auto w-full max-w-shell p-6">{body}</main>`;
  assert.equal(checkPageCanvas(TSX, bare).length, 1);
  // An unresolvable binding never falls back to scanning the file from the top.
  const missing = '<main className="mx-auto w-full max-w-shell p-6">{body}</main>';
  assert.equal(checkPageCanvas(TSX, missing).length, 1);
});

test("rule 10: shell-less surfaces are exempt", () => {
  const paths = [
    "apps/web/app/routes/not-found.tsx",
    "apps/web/app/routes/styleguide.tsx",
    "apps/web/app/components/shell/route-error.tsx",
  ];
  for (const file of paths) {
    assert.equal(
      checkPageCanvas(file, '<main className="mx-auto max-w-md px-4 py-16">').length,
      0,
      file,
    );
  }
});

// --- CLI ------------------------------------------------------------------------------

test("the design:check CLI exits 0 on the conforming tree", () => {
  const run = spawnSync(process.execPath, ["scripts/check-design-tokens.mjs"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /design:check ok/);
});
