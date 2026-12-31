// Self-test of the subject-rule guard (docs/decisions/0226): SPELLING (every
// band planted goes red), ANCHOR (the English align claim is a verb–object
// pair, the stem alone stays silent), SHAPE (the carriers each walk reads, the
// floors, the spelling bands, the retired docs words and both marker tables
// pinned by identity, every walk proven non-empty BEFORE any
// `deepEqual([], …)`), and the ledger's four ratchet directions.
//
// Plantings run on a COPY of the real scan set — exactly the carriers the
// instrument's exported constants name, copied under a mkdtemp parent this
// file creates — so a test never edits the tree it runs in and the copy is small
// (no node_modules, no build output).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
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
  ALIGN_PAIR,
  ALIGNMENT_NOUN,
  CATALOG_LEAF_FLOOR,
  CATALOG_NAMESPACE_FLOOR,
  CODE_CARRIERS,
  CONTRACT_COUNT_FLOOR,
  CONTRACT_SENTINELS,
  CONTRACTS_DIR,
  DOCS_CONTENT_DIR,
  DOCS_PAGE_FLOOR,
  DOCS_SENTINEL,
  DOCUMENT_CARRIERS,
  INSTRUCTIONS_CARRIER,
  INSTRUCTIONS_FLOOR,
  LEDGER_FILE,
  MATCHWIRE_SUBJECT_MARKERS,
  PARTY_SUBJECT_MARKERS,
  RETIRED_DOCS_WORDS,
  SPELLING_TOKENS,
  TEXT_CARRIER_FLOOR,
  checkSubjectRule,
  collectCarriers,
  readSubject,
  sentenceDigest,
  spellingHits,
  splitSentences,
} = await import("./check-subject-rule.mjs");
const { LOCALES_DIR } = await import("./check-i18n-catalogs.mjs");

// --- fixture plumbing --------------------------------------------------------

/** The scan set, copied: every path the instrument's constants name, and the ledger. */
function copyScanSet(t) {
  const parent = mkdtempSync(join(tmpdir(), "subject-rule-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const root = join(parent, "tree");
  const paths = [
    LOCALES_DIR,
    ...CODE_CARRIERS,
    INSTRUCTIONS_CARRIER,
    CONTRACTS_DIR,
    ...DOCUMENT_CARRIERS,
    DOCS_CONTENT_DIR,
    LEDGER_FILE,
  ];
  for (const rel of paths) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    cpSync(join(REPO_ROOT, rel), join(root, rel), { recursive: true });
  }
  return root;
}

function readJson(root, rel) {
  return JSON.parse(readFileSync(join(root, rel), "utf8"));
}

function writeJson(root, rel, value) {
  writeFileSync(join(root, rel), `${JSON.stringify(value, null, 2)}\n`);
}

/** Set a dotted key in a parsed catalog / contract to `value`. */
function setLeaf(node, dotted, value) {
  const parts = dotted.split(".");
  let cursor = node;
  for (const part of parts.slice(0, -1)) {
    if (cursor[part] === undefined) cursor[part] = {};
    cursor = cursor[part];
  }
  cursor[parts.at(-1)] = value;
}

function plantLeaf(root, rel, key, value) {
  const parsed = readJson(root, rel);
  setLeaf(parsed, key, value);
  writeJson(root, rel, parsed);
}

function plantCatalog(root, locale, namespace, key, value) {
  const rel = `${LOCALES_DIR}/${locale}/${namespace}.json`;
  plantLeaf(root, rel, key, value);
}

function plantContract(root, file, key, value) {
  const rel = `${CONTRACTS_DIR}/${file}`;
  plantLeaf(root, rel, key, value);
}

function appendText(root, rel, text) {
  writeFileSync(join(root, rel), `${readFileSync(join(root, rel), "utf8")}\n${text}\n`);
}

const byRule = (violations, rule) => violations.filter((v) => v.rule === rule);
const messages = (violations) => violations.map((v) => `${v.file} ${v.message}`);

// --- SHAPE: the scan set is pinned by identity, and every walk is real -------

test("SHAPE: the carriers each walk reads, the floors, the spelling bands, the retired docs words and both marker tables are pinned by identity", () => {
  assert.equal(CATALOG_NAMESPACE_FLOOR, 37);
  assert.equal(CATALOG_LEAF_FLOOR, 4000);
  assert.deepEqual(CODE_CARRIERS, [
    "apps/web/app/i18n/og.ts",
    "apps/web/app/root.tsx",
    "apps/web/app/routes/home.tsx",
  ]);
  assert.equal(INSTRUCTIONS_CARRIER, "packages/mcp/src/instructions.ts");
  assert.equal(INSTRUCTIONS_FLOOR, 2000);
  assert.equal(CONTRACT_COUNT_FLOOR, 100);
  assert.deepEqual(DOCUMENT_CARRIERS, [
    "README.md",
    "AGENTS.md",
    "docs/domain-conventions.md",
    "scripts/generate-llms-txt.mjs",
    "docker/.env.example",
  ]);
  assert.equal(TEXT_CARRIER_FLOOR, 400);
  assert.equal(DOCS_CONTENT_DIR, "apps/docs/content");
  assert.equal(DOCS_PAGE_FLOOR, 8);

  assert.deepEqual(SPELLING_TOKENS, {
    en: ["negotiat", "bargain", "haggl"],
    ja: ["交渉", "すり合わせ", "擦り合わせ"],
    "zh-Hans": ["谈判", "协商"],
    "zh-Hant": ["談判", "協商"],
  });
  assert.equal(
    ALIGN_PAIR.source,
    String.raw`\balign(?:s|ed|ing|ment)?(?:\s+(?!with\b)[a-z0-9'-]+){0,2}\s+(terms|conditions)\b`,
  );
  assert.equal(ALIGNMENT_NOUN.source, String.raw`\b(terms|conditions)\s+alignment\b`);
  assert.deepEqual(RETIRED_DOCS_WORDS, {
    room: ["room", "部屋", "房间", "房間"],
    outreach: ["scout", "スカウト", "人才邀约", "人才邀約"],
  });

  assert.deepEqual(MATCHWIRE_SUBJECT_MARKERS, [
    "matchwire",
    "coordinator",
    "the system",
    "the platform",
    "this feature",
    "we",
    "our",
    "matching",
    "summary",
    "コーディネーター",
    "システム",
    "プラットフォーム",
    "この機能",
    "お知らせ",
    "通知",
    "照合",
    "マッチング",
    "要約",
    "任せ方",
    "平台",
  ]);
  assert.deepEqual(PARTY_SUBJECT_MARKERS, [
    "you",
    "your",
    "the person",
    "candidate",
    "candidates",
    "job-seeker",
    "company",
    "companies",
    "hiring team",
    "staff",
    "the parties",
    "either side",
    "both sides",
    "agent",
    "representative ai",
    "ai representing",
    "'s ai",
    "本人",
    "あなた",
    "自分",
    "ご自身",
    "代理人AI",
    "AI代理人",
    "あなたのAI",
    "候補者",
    "企業",
    "会社",
    "担当者",
    "先方",
    "相手",
    "当事者",
    "双方",
    "你",
    "您",
    "候选人",
    "候選人",
    "公司",
    "企业",
    "你的AI",
    "您的AI",
    "对方",
    "對方",
    "雙方",
  ]);
});

test("SHAPE: every walk over the real tree is non-empty, and only then is the tree green", () => {
  const { units, violations, census } = collectCarriers(REPO_ROOT);
  assert.deepEqual(violations, []);
  assert.ok(census.catalogLeaves > CATALOG_LEAF_FLOOR, `catalog leaves ${census.catalogLeaves}`);
  assert.ok(census.contracts > CONTRACT_COUNT_FLOOR, `contracts ${census.contracts}`);
  assert.ok(census.docsPages > DOCS_PAGE_FLOOR, `docs pages ${census.docsPages}`);
  for (const group of ["catalog", "code", "instructions", "contract", "document", "docs"]) {
    assert.ok(
      units.some((unit) => unit.group === group),
      `group ${group} produced no unit`,
    );
  }
  for (const carrier of [
    ...CODE_CARRIERS,
    INSTRUCTIONS_CARRIER,
    ...DOCUMENT_CARRIERS,
    DOCS_SENTINEL,
  ]) {
    assert.ok(
      units.some((unit) => unit.carrier === carrier),
      `${carrier} produced no unit`,
    );
  }
  for (const sentinel of CONTRACT_SENTINELS) {
    assert.ok(
      units.some((unit) => unit.carrier === `${CONTRACTS_DIR}/${sentinel}`),
      sentinel,
    );
  }
  // Only after the walks are proven real does the verdict count.
  assert.deepEqual(checkSubjectRule(REPO_ROOT), []);
});

test("SHAPE: emptying any walk is a subject-rule-scan-set red, not a quieter green", (t) => {
  const cases = [
    ["locales", (root) => rmSync(join(root, LOCALES_DIR), { recursive: true })],
    ["one locale", (root) => rmSync(join(root, LOCALES_DIR, "zh-Hant"), { recursive: true })],
    ["a sentinel namespace", (root) => rmSync(join(root, LOCALES_DIR, "ja", "engagements.json"))],
    ["contracts", (root) => rmSync(join(root, CONTRACTS_DIR), { recursive: true })],
    ["a contract sentinel", (root) => rmSync(join(root, CONTRACTS_DIR, CONTRACT_SENTINELS[0]))],
    ["docs pages", (root) => rmSync(join(root, DOCS_CONTENT_DIR), { recursive: true })],
    ["the docs sentinel", (root) => rmSync(join(root, DOCS_SENTINEL))],
    ["a code carrier", (root) => writeFileSync(join(root, CODE_CARRIERS[0]), "")],
    [
      "the instructions",
      (root) => writeFileSync(join(root, INSTRUCTIONS_CARRIER), "export const X = 1;\n"),
    ],
    ["a document carrier", (root) => rmSync(join(root, DOCUMENT_CARRIERS[2]))],
  ];
  for (const [label, empty] of cases) {
    const root = copyScanSet(t);
    empty(root);
    const violations = byRule(checkSubjectRule(root), "subject-rule-scan-set");
    assert.ok(violations.length > 0, `${label}: no scan-set violation`);
  }
});

function assertFeatureSubjectWinsOverLedger(t) {
  const featureRoot = copyScanSet(t);
  plantCatalog(
    featureRoot,
    "ja",
    "notifications",
    "planted.featureSubject",
    "マッチングが条件をすり合わせます",
  );
  const ledger = readJson(featureRoot, LEDGER_FILE);
  ledger.push({
    carrier: `${LOCALES_DIR}/ja/notifications.json`,
    key: "planted.featureSubject",
    token: "すり合わせ",
    sha256: sentenceDigest("マッチングが条件をすり合わせます"),
    subject: "本人",
    reason: "planted",
  });
  writeJson(featureRoot, LEDGER_FILE, ledger);
  const held = checkSubjectRule(featureRoot);
  assert.equal(byRule(held, "subject-rule").length, 1, messages(held));
  assert.match(byRule(held, "subject-rule")[0].message, /the matchwire-side subject "マッチング"/);
}

// --- SPELLING and subject reading (AC1, AC2) ---------------------------------

test("AC1: each band planted in a catalog goes red; a representative-AI subject stays green", (t) => {
  const plants = [
    // Subject-less plants: `AI談判，由你決定` would read `你` as the party and stay green,
    // which is the rule working (the person decides), not the band failing.
    ["zh-Hant", "home", "landing.lead", "由AI談判決定。", "談判"],
    ["zh-Hans", "home", "landing.lead", "由AI谈判决定。", "谈判"],
    ["ja", "home", "landing.lead", "AIが交\n渉して決める。", "交渉"],
    ["ja", "decisions", "planted.noSubject", "条件のすり合わせを始めます", "すり合わせ"],
    [
      "ja",
      "notifications",
      "planted.featureSubject",
      "マッチングが条件をすり合わせます",
      "すり合わせ",
    ],
  ];
  for (const [locale, namespace, key, value, token] of plants) {
    const root = copyScanSet(t);
    plantCatalog(root, locale, namespace, key, value);
    const violations = byRule(checkSubjectRule(root), "subject-rule");
    assert.equal(violations.length, 1, `${locale}/${namespace} ${key}: ${messages(violations)}`);
    assert.equal(violations[0].file, `${LOCALES_DIR}/${locale}/${namespace}.json`);
    assert.match(violations[0].message, new RegExp(`^${key.replace(/\./g, "\\.")}: `));
    assert.ok(violations[0].message.includes(token), `${key} names ${token}`);
    // An unreadable sentence's message hands over the digest a ledger row would need.
    if (key === "planted.noSubject") {
      assert.ok(violations[0].message.includes(sentenceDigest(value)), violations[0].message);
    }
  }
  // The feature-subject plant is red even with a ledger row: R3-1 wins over the ledger.
  assertFeatureSubjectWinsOverLedger(t);

  const green = copyScanSet(t);
  plantCatalog(
    green,
    "ja",
    "decisions",
    "planted.agentSubject",
    "あなたの代理人AIが企業の代理人AIと条件を交渉します",
  );
  assert.deepEqual(checkSubjectRule(green), []);
});

test("AC2: the instructions and a contract description are read like copy", (t) => {
  const red = copyScanSet(t);
  appendText(
    red,
    INSTRUCTIONS_CARRIER,
    "export const PLANTED = `matchwire negotiates terms for you.`;",
  );
  plantContract(
    red,
    "annotate_interest.v1.json",
    "description",
    "matchwire negotiates the terms directly.",
  );
  const violations = byRule(checkSubjectRule(red), "subject-rule");
  assert.equal(violations.length, 2, messages(violations));
  assert.deepEqual(violations.map((v) => v.file).sort(), [
    `${CONTRACTS_DIR}/annotate_interest.v1.json`,
    INSTRUCTIONS_CARRIER,
  ]);
  for (const v of violations) assert.match(v.message, /the matchwire-side subject "matchwire"/);

  const green = copyScanSet(t);
  appendText(
    green,
    INSTRUCTIONS_CARRIER,
    "export const PLANTED = `the candidate's AI negotiates terms with the company's AI.`;",
  );
  plantContract(
    green,
    "annotate_interest.v1.json",
    "description",
    "the candidate's AI negotiates terms with the company's AI.",
  );
  assert.deepEqual(checkSubjectRule(green), []);
});

test("subject reading: matchwire-side wins over party-side in one sentence, either side alone reads as itself", () => {
  assert.deepEqual(readSubject("マッチングが成立し、代理人AIが交渉します"), {
    subject: "matchwire",
    marker: "マッチング",
  });
  assert.deepEqual(readSubject("代理人 AI が交渉します"), { subject: "party", marker: "代理人AI" });
  assert.deepEqual(readSubject("the candidate's AI negotiates"), {
    subject: "party",
    marker: "candidate",
  });
  assert.deepEqual(readSubject("It's AI negotiates"), { subject: "party", marker: "'s ai" });
  assert.deepEqual(readSubject("The coordinator aligns terms"), {
    subject: "matchwire",
    marker: "coordinator",
  });
  assert.deepEqual(readSubject("条件のすり合わせを始めます"), {
    subject: "unreadable",
    marker: null,
  });
  // matchwire's first-person voice (README, AGENTS, the server instructions) is matchwire-side.
  assert.deepEqual(readSubject("We negotiate terms for you"), {
    subject: "matchwire",
    marker: "we",
  });
  assert.equal(readSubject("our coordinator aligns terms").subject, "matchwire");
  // Declared limit: a pronoun subject beside a party in object position reads as the party.
  assert.equal(readSubject("It negotiates terms for you").subject, "party");
  // Letter boundaries: an English marker is a word, never a run inside another word
  // (`you` in layout, `company` in accompanies).
  assert.equal(readSubject("the layout accompanies").subject, "unreadable");
  assert.equal(readSubject("the layout accompanies staff").subject, "party");
});

function assertInvisibleCharactersAreWhitespace() {
  assert.deepEqual(spellingHits("negoti\u200bates"), ["negotiat"]);
  assert.deepEqual(spellingHits("交\u00ad渉"), ["交渉"]);
  assert.deepEqual(spellingHits("negoti\u2060ates"), ["negotiat"]);
  assert.deepEqual(spellingHits("交\u200d渉"), ["交渉"]);
  assert.equal(readSubject("match\u200cwire negotiates terms").subject, "matchwire");
}

// --- ANCHOR: the English align claim is a pair (AC5) ---------------------------

test("AC5: aligning terms fires, terms alignment fires, the stem alone stays silent", () => {
  assert.deepEqual(spellingHits("proceeds as far as aligning terms"), ["align terms"]);
  assert.deepEqual(spellingHits("terms alignment by the coordinator"), ["terms alignment"]);
  assert.deepEqual(spellingHits("aligns the conditions of the offer"), ["align conditions"]);
  assert.deepEqual(spellingHits("Alignment with the candidate's conditions"), []);
  assert.deepEqual(spellingHits("HR Open Standards aligned"), []);
  assert.deepEqual(spellingHits("Will apply with the existing spelling"), []);
  assert.deepEqual(spellingHits("Negotiation kinds are additive"), ["negotiat"]);
  assert.deepEqual(spellingHits("nego\ntiates"), ["negotiat"]);
  assert.deepEqual(spellingHits("Bargains over salary"), ["bargain"]);
  assert.deepEqual(spellingHits("haggling over pay"), ["haggl"]);
  // Invisible characters are whitespace for the spelling too (zero-width space, soft hyphen).
  assertInvisibleCharactersAreWhitespace();
  // …and one AFTER the marker keeps its word boundary standing (the folded form).
  assert.equal(readSubject("matchwire\u200bnegotiates terms for you").subject, "matchwire");
  assert.equal(readSubject("the system\u00adnegotiates terms for your AI").subject, "matchwire");
});

test("AC5 on the tree: the two align claims planted in a docs page go red, the live senses stay green", (t) => {
  const root = copyScanSet(t);
  appendText(
    root,
    DOCS_SENTINEL,
    "\nThe preference page proceeds as far as aligning terms.\n\nTerms alignment by the coordinator.\n",
  );
  const violations = byRule(checkSubjectRule(root), "subject-rule");
  assert.equal(violations.length, 2, messages(violations));
  const silent = copyScanSet(t);
  appendText(
    silent,
    DOCS_SENTINEL,
    "\nAlignment with the candidate's conditions. HR Open Standards aligned. Will apply with the existing spelling.\n",
  );
  assert.deepEqual(checkSubjectRule(silent), []);
});

test("R6: a Room word on any docs page and the outreach word outside the FAQ's naming h2 go red", (t) => {
  const root = copyScanSet(t);
  appendText(root, DOCS_SENTINEL, "Open the job room.");
  appendText(root, `${DOCS_CONTENT_DIR}/docs/ja/faq.mdx`, "スカウトを送る。");
  appendText(
    root,
    `${DOCS_CONTENT_DIR}/docs/en/getting-started.mdx`,
    "## Why no scout?\n\nNo scout.",
  );
  const red = byRule(checkSubjectRule(root), "retired-word");
  assert.deepEqual(
    red.map((v) => v.file).sort(),
    [
      DOCS_SENTINEL,
      `${DOCS_CONTENT_DIR}/docs/en/getting-started.mdx`,
      `${DOCS_CONTENT_DIR}/docs/ja/faq.mdx`,
    ].sort(),
    messages(red),
  );
});

// --- fusion (AC6) ---------------------------------------------------------------

test("AC6: whitespace removal intentionally joins Japanese interview and decision terms into a false positive absent from the actual tree", () => {
  assert.deepEqual(spellingHits("面談 判断"), ["談判"]);
  assert.deepEqual(spellingHits("面談\n判断"), ["談判"]);
  // The real tree: no ledger row freezes a fusion, and the tree is green (checked above), so the count is 0.
  const rows = readJson(REPO_ROOT, LEDGER_FILE);
  assert.deepEqual(
    rows.filter((row) => row.token === "談判" || row.token === "谈判"),
    [],
  );
});

// --- sentence cut (R2) ----------------------------------------------------------

test("R2: a wrapped line is one sentence; a block opener, a heading, a clause and a table cell cut", () => {
  const texts = (input) => splitSentences(input).map((s) => s.text);
  assert.deepEqual(texts("AIが交\n渉し、自分で決める。"), ["AIが交\n渉し、自分で決める"]);
  assert.deepEqual(texts("- matchwire sends notifications\n- your AI negotiates terms"), [
    "- matchwire sends notifications",
    "- your AI negotiates terms",
  ]);
  assert.deepEqual(texts("## Heading\nprose follows"), ["## Heading", "prose follows"]);
  assert.deepEqual(texts("first para\n\nsecond para"), ["first para", "second para"]);
  assert.deepEqual(texts("a; b； c| d"), ["a", "b", "c", "d"]);
  assert.deepEqual(texts("Kind: text. Negotiation kinds are additive!"), [
    "Kind: text",
    "Negotiation kinds are additive",
  ]);
  // A dot between two digits is a number, not a full stop; one inside `e.g.` still cuts (declared limit).
  assert.deepEqual(texts("matchwire (v1.2) negotiates terms for the company"), [
    "matchwire (v1.2) negotiates terms for the company",
  ]);
  assert.deepEqual(texts("e.g. your AI"), ["e", "g", "your AI"]);
  assert.deepEqual(
    splitSentences("x\n\nyy").map((s) => s.offset),
    [0, 3],
  );
});

// --- the ledger's four directions (AC4) --------------------------------------------

test("AC4-1b: a second unreadable sentence under a frozen key reads as 'no row', never as its sibling's stale row", (t) => {
  const root = copyScanSet(t);
  const rows = readJson(root, LEDGER_FILE);
  const frozen = rows.find((row) => row.key === "nextWhat.interestScheduling");
  plantCatalog(
    root,
    "ja",
    "engagements",
    frozen.key,
    "両想いが成立。面談枠のすり合わせを始めます。条件のすり合わせも始めます",
  );
  const violations = checkSubjectRule(root);
  assert.equal(violations.length, 1, messages(violations));
  assert.equal(violations[0].rule, "subject-rule");
  assert.match(violations[0].message, /cannot read the subject/);
  assert.doesNotMatch(violations[0].message, /sha256 does not match the current sentence/);
});

test("AC4-1c: a frozen sentence beside a sibling with a truly stale row reads as one stale row and no dead row", (t) => {
  const root = copyScanSet(t);
  const rows = readJson(root, LEDGER_FILE);
  const frozen = rows.find((row) => row.key === "nextWhat.interestScheduling");
  plantCatalog(
    root,
    "ja",
    "engagements",
    frozen.key,
    "両想いが成立。面談枠のすり合わせを始めます。条件のすり合わせも始めます",
  );
  rows.push({ ...frozen, sha256: "0".repeat(64), reason: "planted stale sibling" });
  writeJson(root, LEDGER_FILE, rows);
  const violations = checkSubjectRule(root);
  assert.equal(violations.length, 1, messages(violations));
  assert.equal(violations[0].rule, "subject-rule-ledger");
  assert.match(violations[0].message, /sha256 does not match the current sentence/);
  assert.equal(
    byRule(violations, "subject-rule-ledger").filter((v) => /dead row/.test(v.message)).length,
    0,
  );
});

test("AC4-2: a row whose sha256 no longer matches the sentence is red, not silently re-bound", (t) => {
  const root = copyScanSet(t);
  const rows = readJson(root, LEDGER_FILE);
  rows[0].sha256 = "0".repeat(64);
  writeJson(root, LEDGER_FILE, rows);
  const violations = checkSubjectRule(root);
  assert.equal(violations.length, 1, messages(violations));
  assert.equal(violations[0].rule, "subject-rule-ledger");
  assert.match(violations[0].message, /sha256 does not match the current sentence/);
});

function assertVanishedCarrierIsDeadRow(t) {
  const gone = copyScanSet(t);
  rmSync(join(gone, LOCALES_DIR, "zh-Hans", "jobs.json"));
  const goneViolations = byRule(checkSubjectRule(gone), "subject-rule-ledger");
  assert.ok(
    goneViolations.some((v) =>
      /dead row: apps\/web\/app\/locales\/zh-Hans\/jobs\.json/.test(v.message),
    ),
    messages(goneViolations),
  );
}

test("AC4-3: a row whose carrier:key no longer fires is a dead row — the ledger only shrinks", (t) => {
  const root = copyScanSet(t);
  const rows = readJson(root, LEDGER_FILE);
  rows.push({
    carrier: `${LOCALES_DIR}/ja/home.json`,
    key: "landing.lead",
    token: "交渉",
    sha256: "0".repeat(64),
    subject: "本人",
    reason: "planted dead row",
  });
  writeJson(root, LEDGER_FILE, rows);
  const violations = checkSubjectRule(root);
  assert.equal(violations.length, 1, messages(violations));
  assert.equal(violations[0].rule, "subject-rule-ledger");
  assert.match(
    violations[0].message,
    /dead row: apps\/web\/app\/locales\/ja\/home\.json:landing\.lead/,
  );

  assertVanishedCarrierIsDeadRow(t);
});

function assertMissingLedgerIsRed(t) {
  const root = copyScanSet(t);
  rmSync(join(root, LEDGER_FILE));
  assert.ok(
    byRule(checkSubjectRule(root), "subject-rule-ledger").some((v) =>
      /the ledger file is missing/.test(v.message),
    ),
  );
}

test("AC4-4: a row with an empty subject, an empty reason, or a matchwire-side subject is red", (t) => {
  for (const [patch, expected] of [
    [{ subject: "" }, /has an empty subject/],
    [{ reason: "  " }, /has an empty reason/],
    [{ subject: "matchwire（通知が代わりに詰める）" }, /the matchwire-side marker "matchwire"/],
    [{ subject: "コーディネーター" }, /the matchwire-side marker "コーディネーター"/],
  ]) {
    const root = copyScanSet(t);
    const rows = readJson(root, LEDGER_FILE);
    Object.assign(rows[0], patch);
    writeJson(root, LEDGER_FILE, rows);
    const violations = byRule(checkSubjectRule(root), "subject-rule-ledger");
    assert.ok(
      violations.some((v) => expected.test(v.message)),
      `${JSON.stringify(patch)}: ${messages(violations)}`,
    );
  }
  // And a missing ledger is itself red, never an empty allowlist.
  assertMissingLedgerIsRed(t);
});

// --- CLI (AC7) -----------------------------------------------------------------------

test("AC7: the CLI exits 1 with the failing line when a copy carries a planted claim", (t) => {
  const root = copyScanSet(t);
  plantCatalog(root, "zh-Hant", "home", "landing.aboutSite", "由AI談判決定。");
  // The CLI resolves its root from its own location, so the instrument (and the two modules
  // it imports) live beside the copy; node_modules is a symlink so the ICU parser the i18n
  // reader imports resolves from the copy exactly as it does from the tree.
  for (const file of ["check-subject-rule.mjs", "check-i18n-catalogs.mjs", "sweep-fs.mjs"]) {
    cpSync(join(REPO_ROOT, "scripts", file), join(root, "scripts", file));
  }
  symlinkSync(join(REPO_ROOT, "node_modules"), join(root, "node_modules"), "dir");
  const run = spawnSync(process.execPath, [join(root, "scripts/check-subject-rule.mjs")], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(run.status, 1, `${run.stdout}\n${run.stderr}`);
  assert.match(run.stderr, /zh-Hant\/home\.json:1 \[subject-rule\] landing\.aboutSite/);
  assert.match(run.stderr, /1 violation\(s\)/);
});
