// Subject-rule guard over product copy, the MCP first voice, and the product
// documents (docs/product-canon.md §7 Subject rule; docs/decisions/0226).
//
// The canon allows a claim that terms are discussed or brought into line only
// when its SUBJECT is a person or a representative AI, never matchwire or the
// coordinator. So this guard does not ban a word: it finds every sentence that
// carries one of the spellings of that claim (R1), then reads the sentence's
// subject from two marker tables (R3). A matchwire-side marker is red and no
// ledger saves it; a party-side marker is green; a sentence that carries
// neither (a Japanese sentence with its subject dropped, a noun-phrase heading)
// is UNREADABLE by a machine, and stays green only while a ledger row names the
// subject a human read into it (R5). The ledger is shrink-only in all four
// directions and refuses a matchwire-side subject, so it is not a debt lane.
//
// Sentence cut (R2): a sentence ends at 。．.!?！？, at `;`/`；` (a clause has
// its own subject), at `|` (Markdown table cells), and at a line break that
// starts a new block (blank line, heading, list item, quote, fence, table row)
// or closes a heading. Any OTHER line break is whitespace inside a hand-wrapped
// sentence — prettier's proseWrap is unset, so nothing reflows these carriers,
// and a spelling split by a wrap (`交` + newline + `渉` means negotiation) must still be read.
// This is why the spelling match strips whitespace instead of collapsing it,
// and why `面談` (interview) + `判断` (judgment) triggers `談判` (negotiation). The self-test
// pins the fusion and this file never narrows the normalisation to avoid it.
// Invisible format characters (`\p{Cf}`) are removed for the spelling and read
// both ways for the markers — removed, so a marker split inside still reads;
// folded to a space, so a marker followed by one keeps its word boundary.
// The English align pair keeps its spaces because words carry meaning there.
//
// Declared limits of the reading, measured rather than tuned away: a marker
// is looked for ANYWHERE in the sentence, so a party marker in object position
// greens a sentence whose grammatical subject is a pronoun for matchwire
// ("it negotiates terms for you") — the first-person markers `we`/`our` close
// the voice README, AGENTS and the server instructions speak in, `it` stays
// out because it would turn every party sentence red, and the closure is
// English-only (a ja/zh first person falls to the ledger or to the same
// object-position limit; 当社 and 弊社 mean "our company" in employer copy, so they
// are not matchwire markers); a `.` inside `e.g.` cuts
// the sentence (a `.` between two digits does not); and in a file whose
// comment lines open with `#` (docker/.env.example) each such line is read as a
// heading, so a comment wrapped across lines is read line by line. Each of
// these fails toward the noisy side or toward the ledger, never toward a silent
// green on a matchwire-side subject that is spelled out.
//
// The scan set (R4) is every string leaf of every locale catalog, the three
// front-door code carriers, the MCP server instructions, every committed tool
// contract, the five hand-authored product documents, and every docs page.
// NOT scanned, on purpose: `prd/` (disposable planning prose — the founding
// guard keeps its own walk there); `specs/`, `docs/decisions/` and
// `docs/product-canon.md` (the homes of the rule and its decisions — a rule
// spelled out carries the words it rules on); `CHANGELOG.md` and
// `specs/archive/` (frozen history, ADR-0172 §7); `PROGRESS*.md` (untracked,
// ADR-0110 — a walk over it would be red locally and green in CI); the
// generated `apps/web/public/llms*.txt` (their inputs — README and the docs
// pages — are scanned upstream); source comments under apps/ and packages/ (a
// developer's note is neither product copy nor a sentence an AI reads first);
// and this instrument with its self-test and ledger.
//
// Retired words (R6): on the docs pages only, two words canon §7 retires from
// documents — Room, and the employer-first outreach word outside the one FAQ
// question that names it — are red wherever they stand. The subject reading
// does not reach them (they carry no terms claim), and a page's own list of
// words used to hold them only on the pages someone had rewritten (ADR-0226).
//
// NOT A TEST'S JOB: a ledger row is a human's reading of a sentence. The guard
// checks that the row is live, that it names a subject, and that the subject is
// not matchwire; it cannot tell an honest reading from a dishonest one. An
// edit to the ledger is the reviewer's cue in the diff, nothing more.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { CATALOG_LOCALES, LOCALES_DIR, loadCatalogs } from "./check-i18n-catalogs.mjs";
import { readdirRecursive } from "./sweep-fs.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// --- scan set (R4) — exported; the self-test pins what each walk reads ---------

/** The ledger of human-read subjects (R5). Repo-root-relative, posix. */
export const LEDGER_FILE = "scripts/subject-rule-ledger.json";

/** Catalog namespaces that must be present in every locale for the walk to count as real. */
export const CATALOG_SENTINEL_NAMESPACES = [
  "common",
  "conditions",
  "decisions",
  "engagements",
  "home",
];
export const CATALOG_NAMESPACE_FLOOR = 37;
export const CATALOG_LEAF_FLOOR = 4000;

/** Front-door modules that carry a string literal or wire one into the document head. */
export const CODE_CARRIERS = [
  "apps/web/app/i18n/og.ts",
  "apps/web/app/root.tsx",
  "apps/web/app/routes/home.tsx",
];

/** The MCP server instructions — the first sentences a representative AI reads. */
export const INSTRUCTIONS_CARRIER = "packages/mcp/src/instructions.ts";
export const INSTRUCTIONS_FLOOR = 2000;

/** Committed tool contracts; every string leaf (descriptions, titles, enum docs) is read. */
export const CONTRACTS_DIR = "packages/mcp/contracts/tools";
export const CONTRACT_SENTINELS = [
  "annotate_interest.v1.json",
  "express_interest.v1.json",
  "get_candidate_profile.v1.json",
];
export const CONTRACT_COUNT_FLOOR = 100;

/**
 * Hand-authored product documents outside the docs walk (the founding guard's
 * carriers: its explicit list and the one its release-lane half reads).
 */
export const DOCUMENT_CARRIERS = [
  "README.md",
  "AGENTS.md",
  "docs/domain-conventions.md",
  "scripts/generate-llms-txt.mjs",
  "docker/.env.example",
];
export const TEXT_CARRIER_FLOOR = 400;

/** Every `.mdx` page under the docs content root. */
export const DOCS_CONTENT_DIR = "apps/docs/content";
export const DOCS_SENTINEL = "apps/docs/content/docs/en/index.mdx";
export const DOCS_PAGE_FLOOR = 8;

// --- retired words on the docs pages (R6) ---------------------------------------

/**
 * Two words canon §7 retires from documents, read on every docs page (the
 * whole file, front matter included) — a WORD rule beside the subject rule,
 * because these two carry no subject to judge. `room` is the retired Room
 * metaphor; `outreach` is the word other services use for employer-first
 * outreach, which only a FAQ page (`faq.mdx`) may carry, and only inside the
 * one h2 section whose heading names it (the question that explains why
 * matchwire has none).
 * Every word is read as a substring of the page lower-cased with whitespace
 * and format characters removed, so a wrap cannot split one and "chatroom" or
 * "rescouting" still reads; an unrelated "bathroom" turns red too — the noisy
 * side, never a silent one. Only these words: per-page claims (billing per
 * interview, a promise of recall, …) are correct sentences on other pages and
 * stay with review.
 */
export const RETIRED_DOCS_WORDS = {
  room: ["room", "部屋", "房间", "房間"],
  outreach: ["scout", "スカウト", "人才邀约", "人才邀約"],
};

// --- spelling bands (R1) -------------------------------------------------------

/**
 * Spellings matched on the whitespace-STRIPPED, lower-cased sentence, in every
 * carrier regardless of locale. `negotiat` is a stem (negotiate / negotiates /
 * negotiating / negotiation), and so are `bargain` and `haggl` (haggle /
 * haggling), the two everyday verbs of the same claim. Stripping closes a wrap inside a word and buys
 * the deliberate overlap between interview and judgment (see the header).
 */
export const SPELLING_TOKENS = {
  en: ["negotiat", "bargain", "haggl"],
  ja: ["交渉", "すり合わせ", "擦り合わせ"],
  "zh-Hans": ["谈判", "协商"],
  "zh-Hant": ["談判", "協商"],
};

/**
 * The English align claim is a verb–object PAIR, matched on the whitespace-
 * COLLAPSED sentence: an align form followed within two words (none of them
 * `with`) by `terms` or `conditions`, or the noun pair `terms alignment` /
 * `conditions alignment`. The stem alone is not a spelling: `Alignment with the
 * candidate's conditions` (condition comparison) and `HR Open Standards aligned`
 * (contract descriptions) are live senses the canon does not touch.
 */
export const ALIGN_PAIR =
  /\balign(?:s|ed|ing|ment)?(?:\s+(?!with\b)[a-z0-9'-]+){0,2}\s+(terms|conditions)\b/;
export const ALIGNMENT_NOUN = /\b(terms|conditions)\s+alignment\b/;

// --- subject markers (R3) ------------------------------------------------------

/**
 * matchwire-side subjects. A sentence carrying one of these together with a
 * spelling is red, ledger or not — and it wins over a party marker in the same
 * sentence, which is a deliberately NOISY false red: split the sentence or
 * rewrite it. The feature names (notifications, matching, summary, …) are here
 * because a claim that a matchwire feature aligns terms is the very sentence
 * the canon retired.
 */
export const MATCHWIRE_SUBJECT_MARKERS = [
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
];

/** Party-side subjects: the person, the company and its staff, and either side's representative AI. */
export const PARTY_SUBJECT_MARKERS = [
  // en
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
  // ja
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
  // zh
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
];

// --- normalisation and matching ----------------------------------------------

const TYPOGRAPHIC_APOSTROPHE = /\u2019/g;

/**
 * Lower-cased, every whitespace character AND every format character (`\p{Cf}`:
 * zero-width space and joiners, word joiner, soft hyphen — none of them is
 * `\s`; the BOM is, and is in `\p{Cf}` too — all of them invisible inside a
 * word) removed, typographic apostrophe folded. The spelling is read on this
 * form.
 */
function stripWhitespace(text) {
  return text
    .toLowerCase()
    .replace(TYPOGRAPHIC_APOSTROPHE, "'")
    .replace(/[\s\p{Cf}]+/gu, "");
}

/**
 * Lower-cased, format characters removed (they are invisible and split no
 * word), whitespace runs folded to one space, typographic apostrophe folded,
 * trimmed — the form the English markers and the align pair are read on.
 */
function collapseWhitespace(text) {
  return text
    .toLowerCase()
    .replace(TYPOGRAPHIC_APOSTROPHE, "'")
    .replace(/\p{Cf}+/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Lower-cased, format characters folded to a space like whitespace, trimmed —
 * the third form the markers are read on, so a format character BETWEEN a
 * marker and the next word (`matchwire` + U+200B + `negotiates`) still leaves
 * the marker's word boundary standing. The two readings are both kept because
 * each closes what the other opens: removing reads a marker split inside,
 * folding reads a marker followed by an invisible character.
 */
function foldFormatCharacters(text) {
  return text
    .toLowerCase()
    .replace(TYPOGRAPHIC_APOSTROPHE, "'")
    .replace(/[\s\p{Cf}]+/gu, " ")
    .trim();
}

/** SHA-256 of the stripped sentence — the ledger's identity for a sentence. */
export function sentenceDigest(sentence) {
  return createHash("sha256").update(stripWhitespace(sentence)).digest("hex");
}

/** Every spelling token present in `sentence`, in band order; `[]` when the sentence is not a claim. */
export function spellingHits(sentence) {
  const stripped = stripWhitespace(sentence);
  const hits = [];
  for (const tokens of Object.values(SPELLING_TOKENS)) {
    for (const token of tokens) {
      if (stripped.includes(token.toLowerCase())) hits.push(token);
    }
  }
  const collapsed = collapseWhitespace(sentence);
  const pair = ALIGN_PAIR.exec(collapsed);
  if (pair !== null) hits.push(`align ${pair[1]}`);
  const noun = ALIGNMENT_NOUN.exec(collapsed);
  if (noun !== null) hits.push(`${noun[1]} alignment`);
  return hits;
}

const ASCII_LETTER = /^[a-z]$/;

/** One marker regex: word-bounded where the marker starts/ends with a letter. */
function markerPattern(marker) {
  const lower = marker.toLowerCase();
  const escaped = lower.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const head = ASCII_LETTER.test(lower[0]) ? "(?<![a-z])" : "";
  const tail = ASCII_LETTER.test(lower[lower.length - 1]) ? "(?![a-z])" : "";
  return new RegExp(`${head}${escaped}${tail}`, "u");
}

const MATCHWIRE_PATTERNS = MATCHWIRE_SUBJECT_MARKERS.map((marker) => [
  marker,
  markerPattern(marker),
]);
const PARTY_PATTERNS = PARTY_SUBJECT_MARKERS.map((marker) => [marker, markerPattern(marker)]);

/**
 * `{ subject: "matchwire" | "party" | "unreadable", marker }` for a sentence.
 * matchwire-side wins over party-side in the same sentence (R3-1 before R3-2).
 * CJK markers are matched on the stripped form so `代理人 AI` (AI agent) still reads.
 */
export function readSubject(sentence) {
  // Three forms: the collapsed one keeps the spaces English markers need, the
  // stripped one closes a wrap inside a CJK marker, the folded one keeps a
  // marker's boundary when an invisible character follows it; letter
  // boundaries keep the stripped form from reading a marker out of two joined
  // English words.
  const forms = [
    collapseWhitespace(sentence),
    stripWhitespace(sentence),
    foldFormatCharacters(sentence),
  ];
  const found = (pattern) => forms.some((form) => pattern.test(form));
  for (const [marker, pattern] of MATCHWIRE_PATTERNS) {
    if (found(pattern)) return { subject: "matchwire", marker };
  }
  for (const [marker, pattern] of PARTY_PATTERNS) {
    if (found(pattern)) return { subject: "party", marker };
  }
  return { subject: "unreadable", marker: null };
}

// --- sentence cut (R2) --------------------------------------------------------

const DIGIT = /[0-9]/;
const TERMINATORS = new Set(["。", "．", ".", "!", "?", "！", "？", "|", ";", "；"]);
/** A line break followed by a blank line, or by a line that opens a block. Sticky: set lastIndex. */
const BLOCK_OPENER = /[ \t]*(?:\n|[#\->|`]|\d+[.)][ \t])/y;

/** `{ text, offset }` per sentence, in carrier order; blank pieces are dropped. */
export function splitSentences(text) {
  const sentences = [];
  let start = 0;
  const cut = (end) => {
    const raw = text.slice(start, end);
    const trimmed = raw.trim();
    if (trimmed !== "") sentences.push({ text: trimmed, offset: start + raw.indexOf(trimmed) });
    start = end + 1;
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (TERMINATORS.has(ch)) {
      // `1.5` and `v1.2` are one token; the dot cuts only outside a digit pair.
      if (ch === "." && DIGIT.test(text[i - 1] ?? "") && DIGIT.test(text[i + 1] ?? "")) continue;
      cut(i);
      continue;
    }
    if (ch !== "\n") continue;
    if (i + 1 >= text.length) {
      cut(i);
      continue;
    }
    BLOCK_OPENER.lastIndex = i + 1;
    const opensBlock = BLOCK_OPENER.test(text);
    const current = text.slice(start, i).trimStart();
    const closesHeading = current.startsWith("#");
    if (opensBlock || closesHeading) cut(i);
  }
  cut(text.length);
  return sentences;
}

function lineAt(text, offset) {
  let line = 1;
  for (let i = 0; i < offset; i++) if (text[i] === "\n") line++;
  return line;
}

// --- carriers -----------------------------------------------------------------

/** Every string leaf of a parsed JSON document, with its dotted key path (arrays by index). */
function stringLeaves(node, prefix = "") {
  const leaves = [];
  if (typeof node === "string") {
    leaves.push([prefix, node]);
  } else if (Array.isArray(node)) {
    node.forEach((child, index) => {
      leaves.push(...stringLeaves(child, prefix === "" ? String(index) : `${prefix}.${index}`));
    });
  } else if (node !== null && typeof node === "object") {
    for (const [key, value] of Object.entries(node)) {
      leaves.push(...stringLeaves(value, prefix === "" ? key : `${prefix}.${key}`));
    }
  }
  return leaves;
}

function scanSetViolation(message) {
  return {
    file: "scripts/check-subject-rule.mjs",
    line: 1,
    rule: "subject-rule-scan-set",
    message,
  };
}

/**
 * Reads the whole scan set under `root` into units — `{ carrier, key, line,
 * text, group }` — and pins that every group really produced content. A unit
 * is one catalog leaf, one contract leaf, or one sentence of a text carrier
 * (whose key is its 1-based ordinal). Returns `{ units, violations, census }`.
 */
export function collectCarriers(root) {
  const units = [];
  const violations = [];
  const census = { catalogLeaves: 0, contracts: 0, docsPages: 0 };

  // Catalogs — the i18n guard's own reader, over a readdirSync walk.
  const catalogs = loadCatalogs(root);
  const locales = [...catalogs.keys()].sort();
  if (locales.join(",") !== [...CATALOG_LOCALES].sort().join(",")) {
    violations.push(
      scanSetViolation(
        `the locale set differs from CATALOG_LOCALES: [${locales.join(", ")}] — the walk of ${LOCALES_DIR} came back empty or short`,
      ),
    );
  }
  const namespaceSets = locales.map((locale) => [...catalogs.get(locale).keys()].sort().join(","));
  if (new Set(namespaceSets).size > 1) {
    violations.push(scanSetViolation("the four locales do not have the same set of namespaces"));
  }
  const namespaceCount = catalogs.get(locales[0])?.size ?? 0;
  if (namespaceCount < CATALOG_NAMESPACE_FLOOR) {
    violations.push(
      scanSetViolation(
        `the walk found ${namespaceCount} namespaces — below the floor of ${CATALOG_NAMESPACE_FLOOR}`,
      ),
    );
  }
  for (const locale of locales) {
    for (const sentinel of CATALOG_SENTINEL_NAMESPACES) {
      if (!catalogs.get(locale).has(sentinel)) {
        violations.push(
          scanSetViolation(
            `sentinel namespace ${locale}/${sentinel}.json is missing from the walk`,
          ),
        );
      }
    }
    for (const [namespace, entries] of catalogs.get(locale)) {
      for (const [key, value] of entries) {
        census.catalogLeaves++;
        units.push({
          carrier: `${LOCALES_DIR}/${locale}/${namespace}.json`,
          key,
          line: 1,
          text: value,
          group: "catalog",
        });
      }
    }
  }
  if (census.catalogLeaves <= CATALOG_LEAF_FLOOR) {
    violations.push(
      scanSetViolation(
        `the walk found ${census.catalogLeaves} catalog leaves — not above the floor of ${CATALOG_LEAF_FLOOR}`,
      ),
    );
  }

  // Text carriers — read whole, cut into sentences.
  const textCarrier = (carrier, group, floor) => {
    const path = join(root, carrier);
    if (!existsSync(path)) {
      violations.push(scanSetViolation(`carrier ${carrier} is missing`));
      return;
    }
    const text = readFileSync(path, "utf8");
    if (text.length <= floor) {
      violations.push(
        scanSetViolation(
          `carrier ${carrier} has ${text.length} characters — not above the floor of ${floor}`,
        ),
      );
    }
    splitSentences(text).forEach((sentence, index) => {
      units.push({
        carrier,
        key: String(index + 1),
        line: lineAt(text, sentence.offset),
        text: sentence.text,
        group,
      });
    });
  };
  for (const carrier of CODE_CARRIERS) textCarrier(carrier, "code", TEXT_CARRIER_FLOOR);
  textCarrier(INSTRUCTIONS_CARRIER, "instructions", INSTRUCTIONS_FLOOR);
  for (const carrier of DOCUMENT_CARRIERS) textCarrier(carrier, "document", TEXT_CARRIER_FLOOR);

  // Tool contracts — every string leaf.
  const contractsDir = join(root, CONTRACTS_DIR);
  const contractFiles = existsSync(contractsDir)
    ? readdirSync(contractsDir)
        .filter((file) => file.endsWith(".json"))
        .sort()
    : [];
  census.contracts = contractFiles.length;
  if (contractFiles.length <= CONTRACT_COUNT_FLOOR) {
    violations.push(
      scanSetViolation(
        `the walk found ${contractFiles.length} contract JSON files — not above the floor of ${CONTRACT_COUNT_FLOOR}`,
      ),
    );
  }
  for (const sentinel of CONTRACT_SENTINELS) {
    if (!contractFiles.includes(sentinel)) {
      violations.push(
        scanSetViolation(`sentinel contract ${CONTRACTS_DIR}/${sentinel} is missing from the walk`),
      );
    }
  }
  for (const file of contractFiles) {
    const carrier = `${CONTRACTS_DIR}/${file}`;
    const parsed = JSON.parse(readFileSync(join(root, carrier), "utf8"));
    for (const [key, value] of stringLeaves(parsed)) {
      units.push({ carrier, key, line: 1, text: value, group: "contract" });
    }
  }

  // Docs pages — recursive walk.
  const docsDir = join(root, DOCS_CONTENT_DIR);
  const pages = existsSync(docsDir)
    ? readdirRecursive(docsDir)
        .map(String)
        .filter((entry) => entry.endsWith(".mdx"))
        .map((entry) => `${DOCS_CONTENT_DIR}/${entry.split("\\").join("/")}`)
        .sort()
    : [];
  census.docsPages = pages.length;
  if (pages.length <= DOCS_PAGE_FLOOR) {
    violations.push(
      scanSetViolation(
        `the walk found ${pages.length} docs pages — not above the floor of ${DOCS_PAGE_FLOOR}`,
      ),
    );
  }
  if (!pages.includes(DOCS_SENTINEL)) {
    violations.push(scanSetViolation(`sentinel page ${DOCS_SENTINEL} is missing from the walk`));
  }
  for (const page of pages) textCarrier(page, "docs", 0);

  return { units, violations, census };
}

// --- ledger (R5) --------------------------------------------------------------

const LEDGER_FIELDS = ["carrier", "key", "token", "sha256", "subject", "reason"];

function ledgerViolation(message) {
  return { file: LEDGER_FILE, line: 1, rule: "subject-rule-ledger", message };
}

/** Reads the ledger under `root`; a missing or malformed file is itself a violation. */
function loadLedger(root) {
  const path = join(root, LEDGER_FILE);
  if (!existsSync(path))
    return { rows: [], violations: [ledgerViolation("the ledger file is missing")] };
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    return {
      rows: [],
      violations: [ledgerViolation(`the ledger is not valid JSON: ${error.message}`)],
    };
  }
  if (!Array.isArray(parsed)) {
    return { rows: [], violations: [ledgerViolation("the ledger must be an array of rows")] };
  }
  return { rows: parsed, violations: [] };
}

function checkEmptyFields(row, violations, where) {
  for (const field of LEDGER_FIELDS) {
    if (typeof row[field] !== "string" || row[field].trim() === "") {
      violations.push(
        ledgerViolation(`${where} (${row.carrier ?? "?"}:${row.key ?? "?"}) has an empty ${field}`),
      );
    }
  }
}

function checkNonMatchwireSubject(row, violations, where) {
  if (typeof row.subject === "string") {
    const { subject, marker } = readSubject(row.subject);
    if (subject === "matchwire") {
      violations.push(
        ledgerViolation(
          `${where} (${row.carrier}:${row.key}) has a subject with the matchwire-side marker "${marker}" — the ledger cannot excuse a matchwire subject; rewrite the sentence`,
        ),
      );
    }
  }
}

/** Direction 4 of the ratchet, plus shape: every row names a non-matchwire subject and a reason. */
export function validateLedgerRows(rows) {
  const violations = [];
  const seen = new Set();
  rows.forEach((row, index) => {
    const where = `row ${index + 1}`;
    if (row === null || typeof row !== "object") {
      violations.push(ledgerViolation(`${where} is not an object`));
      return;
    }
    checkEmptyFields(row, violations, where);
    checkNonMatchwireSubject(row, violations, where);
    const identity = `${row.carrier}\u0000${row.key}\u0000${row.sha256}`;
    if (seen.has(identity))
      violations.push(
        ledgerViolation(`${where} repeats an earlier row (${row.carrier}:${row.key})`),
      );
    seen.add(identity);
  });
  return violations;
}

// --- retired words (R6) -------------------------------------------------------

/** The page cut at its h2 lines outside code fences: the text before the first one, then one part per h2. */
function h2Sections(text) {
  const sections = [{ heading: null, line: 1, text: "" }];
  let fenced = false;
  text.split("\n").forEach((line, index) => {
    if (/^\s*(?:```|~~~)/.test(line)) fenced = !fenced;
    if (!fenced && /^##\s/.test(line)) sections.push({ heading: line, line: index + 1, text: "" });
    sections.at(-1).text += `${line}\n`;
  });
  return sections;
}

const wordsIn = (text, words) => words.filter((word) => stripWhitespace(text).includes(word));

/** The line of `section` that carries `word`, or the section's first line when only a wrap carries it. */
function lineOfWord(section, word) {
  const at = section.text.split("\n").findIndex((line) => stripWhitespace(line).includes(word));
  return section.line + Math.max(at, 0);
}

/**
 * `{ file, line, rule: "retired-word", message }[]` for one docs page: every
 * Room word anywhere, and every outreach word outside the one h2 section whose
 * heading names it on a FAQ page (two such headings exempt neither; no other
 * page has an exemption).
 */
export function retiredWordViolations(carrier, text) {
  const violations = [];
  const sections = h2Sections(text);
  const naming = sections.filter(
    ({ heading }) => heading !== null && wordsIn(heading, RETIRED_DOCS_WORDS.outreach).length > 0,
  );
  const exempt = carrier.endsWith("/faq.mdx") && naming.length === 1 ? naming[0] : null;
  for (const section of sections) {
    const found = [
      ...wordsIn(section.text, RETIRED_DOCS_WORDS.room).map((word) => [word, "the Room metaphor"]),
      ...(section === exempt ? [] : wordsIn(section.text, RETIRED_DOCS_WORDS.outreach)).map(
        (word) => [
          word,
          "an employer-first outreach word (allowed only on a FAQ page, under the one h2 that names it)",
        ],
      ),
    ];
    for (const [word, what] of found) {
      violations.push({
        file: carrier,
        line: lineOfWord(section, word),
        rule: "retired-word",
        message: `retired word "${word}" — ${what} (canon §7 Retired vocabulary)`,
      });
    }
  }
  return violations;
}

// --- the check ----------------------------------------------------------------

const EXCERPT_MAX_CHARS = 80;
/** The sentence as written (case kept), whitespace folded, cut for the failing line. */
export const excerpt = (text) => {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > EXCERPT_MAX_CHARS ? `${one.slice(0, EXCERPT_MAX_CHARS)}…` : one;
};

/**
 * Pure check: `{ file, line, rule, message }[]`, empty when the tree is green.
 * `rule` is `subject-rule` (a sentence the canon forbids, or an unreadable one
 * with no ledger row), `retired-word` (a retired word on a docs page, R6),
 * `subject-rule-ledger` (a row that is dead, stale, or
 * names no honest subject), or `subject-rule-scan-set` (a walk that came back
 * empty or lost a sentinel). Pass `ledger` to bypass the file (self-test seam).
 */
export function checkSubjectRule(root = REPO_ROOT, { ledger } = {}) {
  const violations = [];
  let ledgerRows;
  if (ledger === undefined) {
    const loaded = loadLedger(root);
    ledgerRows = loaded.rows;
    violations.push(...loaded.violations);
  } else {
    ledgerRows = ledger;
  }
  violations.push(...validateLedgerRows(ledgerRows));

  const collected = collectCarriers(root);
  violations.push(...collected.violations);

  const used = new Set();
  const staleRows = new Set();
  const rowsAt = new Map();
  for (const row of ledgerRows) {
    if (row === null || typeof row !== "object") continue;
    const at = `${row.carrier}\u0000${row.key}`;
    if (!rowsAt.has(at)) rowsAt.set(at, []);
    rowsAt.get(at).push(row);
  }

  for (const unit of collected.units) {
    const sentences =
      unit.group === "catalog" || unit.group === "contract"
        ? splitSentences(unit.text).map((s) => s.text)
        : [unit.text];
    const unreadable = [];
    for (const sentence of sentences) {
      const hits = spellingHits(sentence);
      if (hits.length === 0) continue;
      const { subject, marker } = readSubject(sentence);
      if (subject === "matchwire") {
        violations.push({
          file: unit.carrier,
          line: unit.line,
          rule: "subject-rule",
          message: `${unit.key}: "${excerpt(sentence)}" — the matchwire-side subject "${marker}" makes the claim "${hits.join(", ")}" (canon §7 Subject rule: only the person or the representative AI may be the subject)`,
        });
        continue;
      }
      if (subject === "party") continue;
      unreadable.push({ sentence, hits, digest: sentenceDigest(sentence) });
    }
    if (unreadable.length === 0) continue;
    // Every row at this carrier:key that some sentence still matches is live —
    // resolved for the whole unit first, so a second sentence under the same
    // key never reads a sibling's live row as its own stale one.
    const candidates = rowsAt.get(`${unit.carrier}\u0000${unit.key}`) ?? [];
    for (const row of candidates) {
      if (unreadable.some((u) => u.digest === row.sha256 && u.hits.includes(row.token)))
        used.add(row);
    }
    for (const { sentence, hits, digest } of unreadable) {
      if (
        candidates.some((row) => used.has(row) && row.sha256 === digest && hits.includes(row.token))
      )
        continue;
      const stale = candidates.filter((row) => !used.has(row) && hits.includes(row.token));
      if (stale.length > 0) {
        for (const row of stale) staleRows.add(row);
        violations.push({
          file: unit.carrier,
          line: unit.line,
          rule: "subject-rule-ledger",
          message: `${unit.key}: "${excerpt(sentence)}" — the ledger row's sha256 does not match the current sentence (a row cannot move to another sentence; delete the row and read the sentence again). Current sha256 = ${digest}`,
        });
        continue;
      }
      violations.push({
        file: unit.carrier,
        line: unit.line,
        rule: "subject-rule",
        message: `${unit.key}: "${excerpt(sentence)}" — the guard cannot read the subject of this sentence, which makes the claim "${hits.join(", ")}". Rewrite it with the person or the representative AI as the subject, or, if the use is intended, add a ledger row that names the subject (token=${hits[0]}, sha256=${digest})`,
      });
    }
  }

  const pages = new Set(
    collected.units.filter((unit) => unit.group === "docs").map((unit) => unit.carrier),
  );
  for (const page of pages) {
    violations.push(...retiredWordViolations(page, readFileSync(join(root, page), "utf8")));
  }

  for (const row of ledgerRows) {
    if (row === null || typeof row !== "object") continue;
    if (used.has(row) || staleRows.has(row)) continue;
    violations.push(
      ledgerViolation(
        `dead row: ${row.carrier}:${row.key} (${row.token}) — the spelling no longer fires, the carrier is gone, or the key changed. Delete the row to lock in the shrink`,
      ),
    );
  }

  return violations;
}

function main() {
  const violations = checkSubjectRule(REPO_ROOT);
  if (violations.length === 0) {
    console.log(
      "subject-rule:check ok — every negotiation claim has the person or the representative AI as its subject, every unreadable sentence matches the ledger, and docs carry no retired word",
    );
    return;
  }
  for (const v of violations.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line)) {
    console.error(`${v.file}:${v.line} [${v.rule}] ${v.message}`);
  }
  console.error(`subject-rule:check — ${violations.length} violation(s)`);
  process.exitCode = 1;
}

// realpath both sides (the check-int-preconditions.mjs idiom): argv[1] is not
// resolved while import.meta.url is, so a symlinked checkout (macOS's /var →
// /private/var temp root included) would skip main() and exit 0 — the silent
// green this guard exists to refuse. The self-test runs the CLI from exactly
// such a copy.
if (
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  main();
}
