import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const LOCALES_DIR = join(dirname(fileURLToPath(import.meta.url)), "locales");

function collectValues(node: unknown, path: string, out: [string, string][]): void {
  if (typeof node === "string") {
    out.push([path, node]);
    return;
  }
  if (node === null || typeof node !== "object") return;
  for (const [key, value] of Object.entries(node)) {
    collectValues(value, `${path}.${key}`, out);
  }
}

// Read during collection so filesystem latency stays outside each test's timeout.
const SHIPPED_CATALOG_TEXT = new Map<string, string>();
for (const locale of readdirSync(LOCALES_DIR)) {
  for (const file of readdirSync(join(LOCALES_DIR, locale))) {
    const path = join(LOCALES_DIR, locale, file);
    SHIPPED_CATALOG_TEXT.set(path, readFileSync(path, "utf-8"));
  }
}

/** A shipped catalog comes from the read above; a copy a self-test planted in a temp dir is read where it was planted. */
function catalogText(dir: string, locale: string, file: string): string {
  const path = join(dir, locale, file);
  if (dir !== LOCALES_DIR) return readFileSync(path, "utf-8");
  const text = SHIPPED_CATALOG_TEXT.get(path);
  if (text === undefined) throw new Error(`${path} was not read at module scope`);
  return text;
}

function catalogValues(locale: string, file: string, dir = LOCALES_DIR): [string, string][] {
  const values: [string, string][] = [];
  collectValues(JSON.parse(catalogText(dir, locale, file)), `${locale}/${file}`, values);
  return values;
}

describe("locale catalogs carry no internal ticket numbers", () => {
  for (const locale of readdirSync(LOCALES_DIR)) {
    it(`${locale}: no internal ticket token in any catalog value`, () => {
      for (const file of readdirSync(join(LOCALES_DIR, locale))) {
        for (const [path, value] of catalogValues(locale, file)) {
          expect(value, path).not.toMatch(/MW-\d+/);
        }
      }
    });
  }
});

/**
 * Retired product vocabulary (docs/product-canon.md §7 "Retired vocabulary and
 * structures"), per locale. A catalog value containing one of these tokens is
 * red — the screen must say chat / candidate detail page / screening detail /
 * history / mutual interest / interest instead. English tokens are matched
 * case-folded with every apostrophe-like mark (' ‘ ’ ‛ ʼ ＇ ` ′ ´) read as ', so
 * "Candidate’s Room" is the same spelling as "candidate's room"; every locale is
 * NFKC-normalized and the CJK locales also drop whitespace before matching.
 * The Chinese lists also hold the spellings docs/i18n-glossary.md rules out
 * that have no other meaning in that locale: words carried over from Japanese
 * or from the other script, and the wave dash in a range.
 */
const RETIRED_VOCAB: Record<string, readonly string[]> = {
  ja: [
    "部屋",
    "スカウト",
    "オファー",
    "マッチが立",
    "決めた記録",
    "相互気になる",
    "承諾済み",
    "マッチング成立",
    "語彙に未対応",
    "条件の相談",
  ],
  en: [
    "conversation room",
    "candidate's room",
    "candidate room",
    "selection room",
    "job's room",
    "job room",
    "candidacy room",
    "job rooms",
    "scout",
    "decided record",
    "decision log",
    "mutual save",
    "once matched",
    "after a match",
    "match is established",
    "not in the vocabulary",
    "terms request",
  ],
  "zh-Hans": [
    "房间",
    "猎头",
    "决定记录",
    "匹配成立",
    "已承诺",
    "尚未收录到词汇表",
    "选考",
    "适性",
    "电子邮件地址",
    "代理AI",
    "代理人AI",
    "〜",
  ],
  "zh-Hant": [
    "房間",
    "獵頭",
    "決定紀錄",
    "決定記錄",
    "配對成立",
    "已承諾",
    "尚未收錄在詞彙",
    "選考",
    "選拔",
    "電郵",
    "（可選）",
    "代理AI",
    "代理人AI",
    "〜",
  ],
};

/**
 * Frozen genuine uses of a retired token (a "smoking room" is a room). Each row
 * names the catalog path in `collectValues` spelling (`<locale>/<file>.<key path>`)
 * and the token it excuses; a row whose path or token no longer exists in the
 * catalog is red so the ledger cannot outlive the copy it excuses. Empty today:
 * the sweep found no genuine use of any token in the table above.
 */
const RETIRED_VOCAB_ALLOWLIST: readonly { path: string; token: string; reason: string }[] = [];

// Ignore differences in apostrophes, spacing and character width.
function foldCase(locale: string, text: string): string {
  return locale === "en"
    ? text
        .normalize("NFKC")
        .toLowerCase()
        .replace(/[‘’‛ʼ＇`′´]/g, "'")
    : text.normalize("NFKC").replace(/\s+/g, "");
}

describe("locale catalogs carry no retired product vocabulary", () => {
  const locales = readdirSync(LOCALES_DIR);

  it("the retired-vocabulary table names exactly the locales on disk", () => {
    expect(Object.keys(RETIRED_VOCAB).sort()).toEqual([...locales].sort());
  });

  it("every allowlist row points at a live catalog value that contains its token", () => {
    for (const row of RETIRED_VOCAB_ALLOWLIST) {
      const [locale = "", rest = ""] = row.path.split("/", 2);
      const file = rest.split(".json.")[0] ?? "";
      expect(locale && file, row.path).toBeTruthy();
      const hit = catalogValues(locale, `${file}.json`).find(([path]) => path === row.path);
      expect(hit, `${row.path} is not a catalog value`).toBeDefined();
      expect(foldCase(locale, hit?.[1] ?? ""), row.path).toContain(foldCase(locale, row.token));
      expect(RETIRED_VOCAB[locale], row.path).toContain(row.token);
    }
  });

  for (const locale of locales) {
    const tokens = RETIRED_VOCAB[locale] ?? [];
    for (const file of readdirSync(join(LOCALES_DIR, locale))) {
      it(`${locale}/${file}: no retired vocabulary in any catalog value`, () => {
        const excused = new Set(RETIRED_VOCAB_ALLOWLIST.map((row) => `${row.path} ${row.token}`));
        for (const [path, value] of catalogValues(locale, file)) {
          const folded = foldCase(locale, value);
          // A person can still approve a connection or a proposed edit. Neither is a status.
          expect(folded, path).not.toMatch(/承認(?:待ち|の決定)|approval\s+(?:pending|decided)/i);
          for (const token of tokens) {
            if (excused.has(`${path} ${token}`)) continue;
            expect(folded, `${path} contains retired token "${token}"`).not.toContain(
              foldCase(locale, token),
            );
          }
        }
      });
    }
  }
});

/** The replacement table's representative keys, pinned in all four locales. */
describe("representative screen nouns say the canon vocabulary in every locale", () => {
  const leaf = (locale: string, file: string, keyPath: string): string | undefined =>
    catalogValues(locale, file).find(([path]) => path === `${locale}/${file}.${keyPath}`)?.[1];

  const PINS: Record<string, Record<string, string>> = {
    "decisions.json.tab.log": { ja: "履歴", en: "History", "zh-Hans": "历史", "zh-Hant": "歷史" },
    "decisions.json.fold.door.scout": {
      ja: "チャットを開く",
      en: "Open the chat",
      "zh-Hans": "打开聊天",
      "zh-Hant": "開啟聊天",
    },
    "interestRoom.json.thread.mutual": {
      ja: "両想い",
      en: "Mutual interest",
      "zh-Hans": "双方均表示感兴趣",
      "zh-Hant": "雙方都有興趣",
    },
    "interestRoom.json.triage.accepted": {
      ja: "興味あり",
      en: "Interested",
      "zh-Hans": "感兴趣",
      "zh-Hant": "有興趣",
    },
  };

  for (const [key, byLocale] of Object.entries(PINS)) {
    const [file = "", ...rest] = key.split(".json.");
    it(`${key} in all locales`, () => {
      for (const [locale, expected] of Object.entries(byLocale)) {
        expect(leaf(locale, `${file}.json`, rest.join(".json.")), `${locale}/${key}`).toBe(
          expected,
        );
      }
    });
  }
});

// The same label can identify a person's connected agent. It cannot name a product feature.
const AGENT_TOKENS: Record<string, readonly string[]> = {
  ja: ["代理人AI", "エージェント", "代理AI", "AI代理"],
  en: ["agent", "representative ai", "delegate ai"],
  "zh-Hans": ["AI代理", "代理AI", "代理人AI"],
  "zh-Hant": ["AI代理", "代理AI", "代理人AI"],
};

/**
 * Spellings that, standing directly before a token, name a party other than the
 * reader. Nothing that can also read as the reader's own AI belongs here (自身か・
 * 自己的・their own); those keys live in the ledger instead. Residue:
 * the company possessives ("company's ", 「公司的」, zh-Hant 「公司」 without 的,
 * kept for the byte-frozen candidate-facing conditions copy 「公司AI代理人會看到」)
 * apply in every namespace, so on a staff-facing face they would also excuse the
 * reader's own company's AI ("Your company's agent") — recorded, not closed.
 */
const OTHER_PARTY_POSSESSORS: Record<string, readonly string[]> = {
  ja: ["先方の", "候補者の", "相手企業の", "さんの"],
  en: ["company's ", "candidate's "],
  "zh-Hans": ["对方的", "候选人的", "公司的"],
  "zh-Hant": ["對方的", "候選人的", "公司的", "公司"],
};

type AgentLedgerKind = "own-ai" | "held" | "reserved";

// Some translations omit the possessive even when the copy refers to someone's own agent.
const AGENT_KEY_LEDGER: readonly { key: string; kind: AgentLedgerKind; reason: string }[] = [
  { key: "messages.json.thread.senderAgent", kind: "own-ai", reason: "chat sender label" },
  {
    key: "messages.json.thread.senderCandidateAgent",
    kind: "own-ai",
    reason: "chat sender label (en has no possessor)",
  },
  {
    key: "messages.json.thread.senderCounterpartAgent",
    kind: "own-ai",
    reason: 'chat sender label (en "their")',
  },
  {
    key: "messages.json.thread.senderSelfAgent",
    kind: "own-ai",
    reason: "chat sender label — the reader's own",
  },
  {
    key: "messages.json.thread.agentRunSummary",
    kind: "held",
    reason: "The end-to-end test checks the number of messages between agents.",
  },
  {
    key: "engagements.json.nextActor.their_agent",
    kind: "own-ai",
    reason: 'deriveNextActor — counterpart (en "their")',
  },
  {
    key: "engagements.json.nextActor.your_agent",
    kind: "reserved",
    reason: "deriveNextActor reserved seat (engagement.ts)",
  },
  {
    key: "engagements.json.nextWhat.awaiting.your_agent",
    kind: "reserved",
    reason: "deriveNextActor reserved seat",
  },
  {
    key: "engagements.json.nextWhat.meeting.your_agent",
    kind: "reserved",
    reason: "deriveNextActor reserved seat",
  },
  {
    key: "engagements.json.nextWhat.scheduling.your_agent",
    kind: "reserved",
    reason: "deriveNextActor reserved seat",
  },
  {
    key: "engagements.json.nextWhat.screening.your_agent",
    kind: "reserved",
    reason: "deriveNextActor reserved seat",
  },
  {
    key: "conditions.json.workstyle.capNote",
    kind: "own-ai",
    reason: "the reader, or their own AI, confirms in chat (zh 你的／您的)",
  },
  {
    key: "profile.json.delete.close.consequence.settings",
    kind: "own-ai",
    reason: "account deletion — agent delegations",
  },
  {
    key: "profile.json.delete.close.consequence.signIn",
    kind: "own-ai",
    reason: "account deletion — connected AI agents",
  },
  {
    key: "settings.json.tabs.ai",
    kind: "own-ai",
    reason: "settings tab for the reader's connected AI",
  },
  {
    key: "auth.json.orgOauthConsent.evaluator.trust.revoke",
    kind: "own-ai",
    reason: "Evaluators use the AI agents tab in Settings to revoke their connection.",
  },
  {
    key: "common.json.og.description",
    kind: "own-ai",
    reason: "each party's own AI; entrance pin (honest-landing-copy) — Q3",
  },
  {
    key: "common.json.og.title",
    kind: "held",
    reason:
      "The translated social preview headlines describe the agent that represents the reader.",
  },
  {
    key: "home.json.landing.lead",
    kind: "held",
    reason: "entrance pin (honest-landing-copy.test.ts) — Q3",
  },
  {
    key: "home.json.landing.createAgent",
    kind: "held",
    reason: "The landing page invites readers to create an agent for free.",
  },
  {
    key: "auth.json.action.signUp",
    kind: "held",
    reason: "The sign-up button invites readers to create their own agent.",
  },
  {
    key: "auth.json.link.toSignUp",
    kind: "held",
    reason: "The sign-in page invites new readers to create an agent for free.",
  },
  {
    key: "auth.json.signup.metaTitle",
    kind: "held",
    reason: "The browser title calls sign-up the creation of the reader's own agent.",
  },
  {
    key: "auth.json.signup.title",
    kind: "held",
    reason: "The sign-up heading invites readers to create their own agent.",
  },
  {
    key: "auth.json.oauthConsent.trust.revoke",
    kind: "own-ai",
    reason: "names the settings tab where the reader revokes their AI's connection",
  },
  {
    key: "auth.json.orgOauthConsent.trust.revoke",
    kind: "own-ai",
    reason: "names the settings tab where the reader revokes their AI's connection",
  },
  {
    key: "jobs.json.public.rail.lead",
    kind: "own-ai",
    reason:
      "The public job page explains how the reader's own AI can handle negotiations and interview arrangements. The English text has no matching token.",
  },
];

/** Every occurrence of `token` in the case-folded `text`, as start offsets. */
function agentTokenOffsets(locale: string, text: string, token: string): number[] {
  const needle = foldCase(locale, token)
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .replace(/ /g, "[\\s\\-–—]+");
  const pattern =
    locale === "en" ? new RegExp(`(?<![a-z])${needle}s?(?![a-z])`, "g") : new RegExp(needle, "g");
  return [...text.matchAll(pattern)].map((match) => match.index);
}

/** The tokens in `value` that no other-party possessor stands directly before. */
function agentSubjectHits(locale: string, value: string): string[] {
  const folded = foldCase(locale, value);
  const possessors = (OTHER_PARTY_POSSESSORS[locale] ?? []).map((p) => foldCase(locale, p));
  const hits: string[] = [];
  for (const token of AGENT_TOKENS[locale] ?? []) {
    for (const offset of agentTokenOffsets(locale, folded, token)) {
      const before = folded.slice(0, offset);
      if (possessors.some((possessor) => before.endsWith(possessor))) continue;
      hits.push(token);
    }
  }
  return hits;
}

/** `<locale>/<file>.json.<key>` → the ledger's locale-free `<file>.json.<key>`. */
function ledgerKeyOf(path: string): string {
  return path.slice(path.indexOf("/") + 1);
}

function catalogLeaf(dir: string, locale: string, ledgerKey: string): string | undefined {
  const [file = "", ...rest] = ledgerKey.split(".json.");
  if (!existsSync(join(dir, locale, `${file}.json`))) return undefined;
  const path = `${locale}/${file}.json.${rest.join(".json.")}`;
  return catalogValues(locale, `${file}.json`, dir).find(([p]) => p === path)?.[1];
}

/** Every catalog value in `dir` that carries a hit and has no ledger row. */
function agentSubjectOffenders(dir: string): { path: string; token: string }[] {
  const frozen = new Set(AGENT_KEY_LEDGER.map((row) => row.key));
  const offenders: { path: string; token: string }[] = [];
  for (const locale of readdirSync(dir)) {
    for (const file of readdirSync(join(dir, locale))) {
      for (const [path, value] of catalogValues(locale, file, dir)) {
        if (frozen.has(ledgerKeyOf(path))) continue;
        for (const token of agentSubjectHits(locale, value)) offenders.push({ path, token });
      }
    }
  }
  return offenders;
}

/** Ledger hygiene: duplicate rows, rows off the catalog, rows whose key carries no token anywhere. */
function agentLedgerFindings(
  dir: string,
  ledger: readonly { key: string; kind: AgentLedgerKind }[] = AGENT_KEY_LEDGER,
): string[] {
  const findings: string[] = [];
  const seen = new Set<string>();
  const locales = readdirSync(dir);
  for (const row of ledger) {
    if (seen.has(row.key)) findings.push(`${row.key}: duplicate ledger row`);
    seen.add(row.key);
    let present = 0;
    let carries = false;
    for (const locale of locales) {
      const value = catalogLeaf(dir, locale, row.key);
      if (value === undefined) continue;
      present += 1;
      const folded = foldCase(locale, value);
      for (const token of AGENT_TOKENS[locale] ?? []) {
        if (agentTokenOffsets(locale, folded, token).length > 0) carries = true;
      }
    }
    if (present < locales.length) findings.push(`${row.key}: not a catalog value in every locale`);
    else if (!carries)
      findings.push(`${row.key}: dead ledger row — no locale carries an agent token`);
  }
  return findings;
}

function offenderMessage({ path, token }: { path: string; token: string }): string {
  return `${path} carries agent token "${token}" outside a possessor — use matchwire or omit the subject. If the AI belongs to a party, add the key to the ledger`;
}

describe("the representative-AI word names only a party's own connected AI", () => {
  const locales = readdirSync(LOCALES_DIR);
  const offenders = agentSubjectOffenders(LOCALES_DIR);

  it("the token and possessor tables name exactly the locales on disk", () => {
    expect(Object.keys(AGENT_TOKENS).sort()).toEqual([...locales].sort());
    expect(Object.keys(OTHER_PARTY_POSSESSORS).sort()).toEqual([...locales].sort());
  });

  it("walks the whole catalog rather than an empty tree", () => {
    let leafCount = 0;
    for (const locale of locales) {
      for (const file of readdirSync(join(LOCALES_DIR, locale))) {
        leafCount += catalogValues(locale, file).length;
      }
    }
    expect(leafCount).toBeGreaterThan(4000);
  });

  it("the english token needs a letter boundary on both sides", () => {
    expect(agentSubjectHits("en", "agentic workflows")).toEqual([]);
    expect(agentSubjectHits("en", "Connected agents")).toEqual(["agent"]);
    expect(agentSubjectHits("en", "the company's agent")).toEqual([]);
  });

  it("the ledger holds exactly the frozen keys, each alive in every locale", () => {
    expect(AGENT_KEY_LEDGER.length).toBe(27);
    expect(AGENT_KEY_LEDGER.map((row) => row.kind).filter((k) => k === "held").length).toBe(8);
    expect(AGENT_KEY_LEDGER.map((row) => row.kind).filter((k) => k === "reserved").length).toBe(5);
    expect(agentLedgerFindings(LOCALES_DIR)).toEqual([]);
  });

  for (const locale of locales) {
    for (const file of readdirSync(join(LOCALES_DIR, locale))) {
      it(`${locale}/${file}: no agent token outside a possessor or the ledger`, () => {
        const prefix = `${locale}/${file}.`;
        expect(offenders.filter((o) => o.path.startsWith(prefix)).map(offenderMessage)).toEqual([]);
      });
    }
  }
});

describe("the representative-AI guard fires on a planted subject use (self-test)", () => {
  const planted: string[] = [];
  afterEach(() => {
    for (const dir of planted.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /** Copy the shipped catalogs into a fresh temp dir and overwrite the named leaves. */
  function plant(
    edits: readonly [locale: string, file: string, keyPath: string, value: string][],
  ): string {
    const dir = mkdtempSync(join(tmpdir(), "representative-ai-locales-"));
    planted.push(dir);
    cpSync(LOCALES_DIR, dir, { recursive: true });
    for (const [locale, file, keyPath, value] of edits) {
      const target = join(dir, locale, file);
      const json = JSON.parse(readFileSync(target, "utf-8")) as Record<string, unknown>;
      const segments = keyPath.split(".");
      let node: Record<string, unknown> = json;
      for (const segment of segments.slice(0, -1)) node = node[segment] as Record<string, unknown>;
      const leaf = segments.at(-1) ?? "";
      if (typeof node[leaf] !== "string")
        throw new Error(`${locale}/${file}.${keyPath} is not a leaf`);
      node[leaf] = value;
      writeFileSync(target, `${JSON.stringify(json, null, 2)}\n`);
    }
    return dir;
  }

  it("flags the prohibited Japanese AI matching claim only on its seeded key", () => {
    const dir = plant([
      ["ja", "interestRoom.json", "thread.sys.frameMatched", "代理人AIが条件を照合しました"],
    ]);
    expect(agentSubjectOffenders(dir)).toEqual([
      { path: "ja/interestRoom.json.thread.sys.frameMatched", token: "代理人AI" },
    ]);
  });

  it('en: "Your agent checked this" is red — a first-person possessive is not green', () => {
    const dir = plant([
      [
        "en",
        "decisions.json",
        "card.frameBrief",
        "Your agent checked this against your preferences — {parts}. Outlook: {reading}.",
      ],
    ]);
    expect(agentSubjectOffenders(dir)).toEqual([
      { path: "en/decisions.json.card.frameBrief", token: "agent" },
    ]);
  });

  it("rejects the simplified Chinese AI matching claim even with a possessive pronoun", () => {
    const dir = plant([
      [
        "zh-Hans",
        "decisions.json",
        "card.frameBrief",
        "你的AI代理人已将其与你的条件进行核对 — {parts}。综合判断:{reading}。",
      ],
    ]);
    expect(agentSubjectOffenders(dir)).toEqual([
      { path: "zh-Hans/decisions.json.card.frameBrief", token: "AI代理" },
    ]);
  });

  it("recognizes alternative agent spellings across languages, widths, spaces and hyphens", () => {
    const dir = plant([
      [
        "en",
        "decisions.json",
        "card.frameBrief",
        "Your representative AI compared your preferences — {parts}. Outlook: {reading}.",
      ],
      [
        "en",
        "staffAvailability.json",
        "note.mine",
        "Your delegate AI matches the slots a candidate has agreed to.",
      ],
      ["en", "interestRoom.json", "thread.sys.considered", "Your representative-AI added this"],
      [
        "ja",
        "decisions.json",
        "card.frameBrief",
        "AIエージェントが希望条件と照合 — {parts}。見立ては{reading}。",
      ],
      ["ja", "interestRoom.json", "thread.sys.considered", "代理AIが検討に入れました"],
      ["ja", "interestRoom.json", "thread.sys.frameMatched", "代理人ＡＩが条件を照合しました"],
      [
        "zh-Hans",
        "decisions.json",
        "card.frameBrief",
        "AI 代理会为你核对 — {parts}。综合判断:{reading}。",
      ],
      ["zh-Hant", "interestRoom.json", "thread.sys.considered", "AI代理人 已將此項目納入評估"],
      ["zh-Hans", "jobs.json", "tell.draft.kicker", "你的代理人AI已核对 — 补写到不再考虑的条件"],
      ["en", "jobs.json", "tell.draft.kicker", "A draft your representative—AI prepared"],
    ]);
    expect(agentSubjectOffenders(dir).sort((a, b) => a.path.localeCompare(b.path))).toEqual([
      { path: "en/decisions.json.card.frameBrief", token: "representative ai" },
      { path: "en/interestRoom.json.thread.sys.considered", token: "representative ai" },
      { path: "en/jobs.json.tell.draft.kicker", token: "representative ai" },
      { path: "en/staffAvailability.json.note.mine", token: "delegate ai" },
      { path: "ja/decisions.json.card.frameBrief", token: "エージェント" },
      { path: "ja/interestRoom.json.thread.sys.considered", token: "代理AI" },
      { path: "ja/interestRoom.json.thread.sys.frameMatched", token: "代理人AI" },
      { path: "zh-Hans/decisions.json.card.frameBrief", token: "AI代理" },
      { path: "zh-Hans/jobs.json.tell.draft.kicker", token: "代理人AI" },
      { path: "zh-Hant/interestRoom.json.thread.sys.considered", token: "AI代理" },
    ]);
  });

  it("an other-party possessor keeps a non-ledger key green in every locale", () => {
    const dir = plant([
      ["ja", "interestRoom.json", "thread.sys.considered", "先方の代理人AIが検討に入れました"],
      [
        "en",
        "interestRoom.json",
        "thread.sys.considered",
        "The company's agent added this to consideration",
      ],
      ["zh-Hans", "interestRoom.json", "thread.sys.considered", "候选人的代理AI已纳入考虑"],
      ["zh-Hant", "interestRoom.json", "thread.sys.considered", "對方的AI代理人已納入評估"],
    ]);
    expect(agentSubjectOffenders(dir)).toEqual([]);
  });

  it("allows the Japanese personal AI phrase only on ledger keys", () => {
    const onLedger = plant([
      ["ja", "engagements.json", "nextActor.your_agent", "自分の代理人AI（予約席）"],
    ]);
    expect(agentSubjectOffenders(onLedger)).toEqual([]);
    const offLedger = plant([
      ["ja", "interestRoom.json", "thread.sys.considered", "自分の代理人AIが検討に入れました"],
    ]);
    expect(agentSubjectOffenders(offLedger)).toEqual([
      { path: "ja/interestRoom.json.thread.sys.considered", token: "代理人AI" },
    ]);
  });

  it("a ledger row whose key lost its token in every locale is a dead row", () => {
    const dir = plant(
      readdirSync(LOCALES_DIR).map((locale): [string, string, string, string] => [
        locale,
        "settings.json",
        "tabs.ai",
        "MCP",
      ]),
    );
    expect(agentLedgerFindings(dir)).toEqual([
      "settings.json.tabs.ai: dead ledger row — no locale carries an agent token",
    ]);
  });

  it("a duplicate row and a row off the catalog are red", () => {
    const rows = [
      { key: "settings.json.tabs.ai", kind: "own-ai" as const },
      { key: "settings.json.tabs.ai", kind: "own-ai" as const },
      { key: "settings.json.tabs.nowhere", kind: "own-ai" as const },
    ];
    expect(agentLedgerFindings(LOCALES_DIR, rows)).toEqual([
      "settings.json.tabs.ai: duplicate ledger row",
      "settings.json.tabs.nowhere: not a catalog value in every locale",
    ]);
  });
});

describe("feature copy names matchwire or no subject, own-AI copy is byte-frozen", () => {
  const leaf = (locale: string, file: string, keyPath: string): string | undefined =>
    catalogValues(locale, file).find(([path]) => path === `${locale}/${file}.${keyPath}`)?.[1];

  const PINS: Record<string, Record<string, string>> = {
    "home.json.candidate.statusStrip": {
      ja: "マッチングの状態",
      en: "Matching status",
      "zh-Hans": "匹配状态",
      "zh-Hant": "配對狀態",
    },
    "jobs.json.brief.tell.label": {
      ja: "伝えること",
      en: "Brief",
      "zh-Hans": "说明",
      "zh-Hant": "說明",
    },
    "messages.json.thread.senderAgent": {
      ja: "代理人AI",
      en: "Agent",
      "zh-Hans": "AI代理人",
      "zh-Hant": "AI代理人",
    },
    "messages.json.thread.senderCandidateAgent": {
      ja: "{name}さんの代理人AI",
      en: "Agent for {name}",
      "zh-Hans": "{name}的AI代理人",
      "zh-Hant": "{name}的AI代理人",
    },
    "messages.json.thread.senderCounterpartAgent": {
      ja: "先方の代理人AI",
      en: "Their agent",
      "zh-Hans": "对方的AI代理人",
      "zh-Hant": "對方的AI代理人",
    },
    "messages.json.thread.senderSelfAgent": {
      ja: "自分の代理人AI",
      en: "Your agent",
      "zh-Hans": "你的AI代理人",
      "zh-Hant": "您的AI代理人",
    },
    "engagements.json.nextActor.their_agent": {
      ja: "先方の代理人AI",
      en: "Their agent",
      "zh-Hans": "对方的AI代理人",
      "zh-Hant": "對方的AI代理人",
    },
    "conditions.json.intent.disclosure": {
      ja: "検討の場面で、転職意欲と働き方の条件が相手企業の代理人AIに表示されます。",
      en: "In active considerations, your mobility and work-style terms are shown to the company's agent.",
      "zh-Hans": "在进行评估时，你的求职意愿和工作方式条件会向对方公司的AI代理人显示。",
      "zh-Hant": "進入實際評估後，公司AI代理人會看到您的轉職意願與工作方式條件。",
    },
    "evaluationRequests.json.panel.requestNote": {
      ja: "リクエストは候補者の代理人AIに届きます。",
      en: "The request goes to the candidate's agent.",
      "zh-Hans": "请求会发送给候选人的AI代理人。",
      "zh-Hant": "請求會送給候選人的AI代理人。",
    },
  };

  for (const [key, byLocale] of Object.entries(PINS)) {
    const [file = "", ...rest] = key.split(".json.");
    it(`${key} in all locales`, () => {
      for (const [locale, expected] of Object.entries(byLocale)) {
        expect(leaf(locale, `${file}.json`, rest.join(".json.")), `${locale}/${key}`).toBe(
          expected,
        );
      }
    });
  }
});

// Saving is private. Expressing interest reaches the employer. Each locale must distinguish the
// two.
const MARK_WORDS: Record<string, readonly string[]> = {
  ja: ["気にな"],
  en: ["save", "your list"],
  "zh-Hans": ["收藏"],
  "zh-Hant": ["收藏"],
};

const INTEREST_WORDS: Record<string, readonly string[]> = {
  ja: ["興味あり"],
  en: ["interest"],
  "zh-Hans": ["兴趣", "興趣"],
  "zh-Hant": ["興趣", "兴趣"],
};

/** Saving a job is private. This includes the star, its toasts and the saved jobs tab. */
const MARK_KEYS: readonly string[] = [
  "search.json.job.save",
  "search.json.job.unsave",
  "search.json.job.savedToast",
  "search.json.job.unsavedToast",
  "search.json.interests.savedToday",
  "search.json.interests.savedRelative",
  "search.json.tabs.interests",
  "search.json.tabs.label",
];

/** Expressing interest notifies the other party. */
const INTEREST_KEYS: readonly string[] = [
  "search.json.job.tellInterested",
  "search.json.job.interestedToast",
  "search.json.job.interestedUndoneToast",
  "search.json.interests.interestedToday",
  "search.json.interests.interestedRelative",
  "intent.json.interestVerb.interested",
];

type MarkFinding = { path: string; problem: string };

function markInterestFindings(dir: string): MarkFinding[] {
  const findings: MarkFinding[] = [];
  for (const locale of readdirSync(dir)) {
    const marks = (MARK_WORDS[locale] ?? []).map((w) => foldCase(locale, w));
    const interests = (INTEREST_WORDS[locale] ?? []).map((w) => foldCase(locale, w));
    const read = (key: string): string | undefined => {
      const value = catalogLeaf(dir, locale, key);
      if (value === undefined) findings.push({ path: `${locale}/${key}`, problem: "missing" });
      return value === undefined ? undefined : foldCase(locale, value);
    };
    for (const key of MARK_KEYS) {
      const folded = read(key);
      if (folded === undefined) continue;
      if (!marks.some((w) => folded.includes(w)))
        findings.push({ path: `${locale}/${key}`, problem: "lacks every mark word" });
      for (const w of interests)
        if (folded.includes(w))
          findings.push({ path: `${locale}/${key}`, problem: `carries interest word "${w}"` });
    }
    for (const key of INTEREST_KEYS) {
      const folded = read(key);
      if (folded === undefined) continue;
      if (!interests.some((w) => folded.includes(w)))
        findings.push({ path: `${locale}/${key}`, problem: "lacks every interest word" });
      for (const w of marks)
        if (folded.includes(w))
          findings.push({ path: `${locale}/${key}`, problem: `carries mark word "${w}"` });
    }
  }
  return findings;
}

describe("the private mark and the sent interest are two words in every locale", () => {
  const locales = readdirSync(LOCALES_DIR);

  it("the mark and interest word tables name exactly the locales on disk", () => {
    expect(Object.keys(MARK_WORDS).sort()).toEqual([...locales].sort());
    expect(Object.keys(INTEREST_WORDS).sort()).toEqual([...locales].sort());
  });

  it("the key lists are disjoint and each key is alive in every locale", () => {
    const all = [...MARK_KEYS, ...INTEREST_KEYS];
    expect(new Set(all).size).toBe(all.length);
    for (const locale of locales) {
      for (const key of all) {
        expect(catalogLeaf(LOCALES_DIR, locale, key), `${locale}/${key}`).toBeDefined();
      }
    }
  });

  it("mark keys say the mark word and never the interest word; interest keys the reverse", () => {
    expect(markInterestFindings(LOCALES_DIR)).toEqual([]);
  });

  it("the star's visible word when set is part of its accessible name in every locale (D-153, WCAG 2.5.3)", () => {
    // The button shows `job.unsaveLabel`. A screen reader reads `job.unsave`.
    // In Japanese only the accessible name mentions the saved job. The visible label is
    // checked here for inclusion in the name rather than in the list of terms
    // that identify the private mark.
    for (const locale of locales) {
      const label = catalogLeaf(LOCALES_DIR, locale, "search.json.job.unsaveLabel");
      const name = catalogLeaf(LOCALES_DIR, locale, "search.json.job.unsave");
      expect(label, `${locale}/job.unsaveLabel`).toBeDefined();
      expect(name, `${locale}/job.unsave`).toBeDefined();
      expect(name, `${locale}: ${name} should contain ${label}`).toContain(label ?? "");
    }
  });

  const planted: string[] = [];
  afterEach(() => {
    for (const dir of planted.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /** Copy the shipped catalogs into a fresh temp dir and overwrite (or drop) one leaf. */
  function plant(locale: string, file: string, keyPath: string, value: string | null): string {
    const dir = mkdtempSync(join(tmpdir(), "interest-locales-"));
    planted.push(dir);
    cpSync(LOCALES_DIR, dir, { recursive: true });
    const target = join(dir, locale, file);
    const json = JSON.parse(readFileSync(target, "utf-8")) as Record<string, unknown>;
    const segments = keyPath.split(".");
    let node: Record<string, unknown> = json;
    for (const segment of segments.slice(0, -1)) node = node[segment] as Record<string, unknown>;
    const leaf = segments.at(-1) ?? "";
    if (typeof node[leaf] !== "string")
      throw new Error(`${locale}/${file}.${keyPath} is not a leaf`);
    if (value === null) delete node[leaf];
    else node[leaf] = value;
    writeFileSync(target, `${JSON.stringify(json, null, 2)}\n`);
    return dir;
  }

  it("self-test: flags obsolete simplified Chinese interest wording only in job.save", () => {
    const dir = plant("zh-Hans", "search.json", "job.save", "感兴趣");
    expect(markInterestFindings(dir)).toEqual([
      { path: "zh-Hans/search.json.job.save", problem: "lacks every mark word" },
      { path: "zh-Hans/search.json.job.save", problem: 'carries interest word "兴趣"' },
    ]);
  });

  it("self-test: flags obsolete traditional Chinese interest wording only in tabs.interests", () => {
    const dir = plant("zh-Hant", "search.json", "tabs.interests", "有興趣的職缺");
    expect(markInterestFindings(dir)).toEqual([
      { path: "zh-Hant/search.json.tabs.interests", problem: "lacks every mark word" },
      { path: "zh-Hant/search.json.tabs.interests", problem: 'carries interest word "興趣"' },
    ]);
  });

  it("self-test: the mark word planted in an interest key is red (the reverse half)", () => {
    const dir = plant("ja", "search.json", "job.tellInterested", "気になるを伝える");
    expect(markInterestFindings(dir)).toEqual([
      { path: "ja/search.json.job.tellInterested", problem: "lacks every interest word" },
      { path: "ja/search.json.job.tellInterested", problem: 'carries mark word "気にな"' },
    ]);
  });

  it('self-test: en folds case, so "Interested" in a mark key is red', () => {
    const dir = plant("en", "search.json", "job.unsave", "Not Interested any more (saved)");
    expect(markInterestFindings(dir)).toEqual([
      { path: "en/search.json.job.unsave", problem: 'carries interest word "interest"' },
    ]);
  });

  it("self-test: a key removed from one locale is red as missing", () => {
    const dir = plant("zh-Hant", "intent.json", "interestVerb.interested", null);
    expect(markInterestFindings(dir)).toEqual([
      { path: "zh-Hant/intent.json.interestVerb.interested", problem: "missing" },
    ]);
  });
});

const VERDICT_FAMILY_NAMESPACES = [
  { file: "search.json", prefix: "job.verdict" },
  { file: "decisions.json", prefix: "verdict" },
  { file: "candidates.json", prefix: "room.verdict" },
] as const;
const VERDICT_FAMILY_VALUES = ["inside", "match", "outside"] as const;
/**
 * Namespaces still carrying a pre-family word in one locale. Each row is
 * deleted by the issue that folds it.
 */
const VERDICT_FAMILY_LEDGER: readonly { locale: string; file: string; issue: string }[] = [];
/**
 * Sentence keys that carry a verdict word inside prose: the proposal card's
 * one-line fit. Each must contain its locale's family word for the value
 * (case-folded — en "matches" / "mismatch" carry "Match" / "Mismatch"), and
 * none may carry the retired containment word: the family word test alone is
 * loose (en "mismatch" contains "match"), so the containment words are banned
 * by spelling per locale.
 */
const VERDICT_FAMILY_SENTENCES = [
  { file: "candidates.json", key: "room.propose.fitInside", value: "inside" },
  { file: "candidates.json", key: "room.propose.fitOutside", value: "outside" },
] as const;
const VERDICT_CONTAINMENT_WORDS: Record<string, RegExp> = {
  ja: /内側|外側/,
  en: /\b(?:inside|outside)\b/i,
  "zh-Hans": /范围内|范围外/,
  "zh-Hant": /範圍內|範圍外/,
};

/**
 * Every verdict word in `dir` that leaves the family; empty when the family
 * holds. This checks the family's SHAPE (same value → same word, remote does
 * not start with the inside word, outside ≠ inside, conditionState ≠ verdict);
 * the approved SPELLING is pinned separately by the identity test below, so a
 * retired word re-entering every namespace at once is caught there, not here.
 */
function verdictFamilyFindings(dir: string): { path: string; problem: string }[] {
  const findings: { path: string; problem: string }[] = [];
  const excused = new Set(VERDICT_FAMILY_LEDGER.map((row) => `${row.locale}/${row.file}`));
  const [search, ...others] = VERDICT_FAMILY_NAMESPACES;
  for (const locale of readdirSync(dir)) {
    const leaf = (file: string, key: string): string => {
      const value = catalogLeaf(dir, locale, `${file.replace(/\.json$/, "")}.json.${key}`);
      if (value === undefined) {
        findings.push({ path: `${locale}/${file}.${key}`, problem: "missing" });
        return "";
      }
      return value;
    };
    const family: Record<string, string> = {};
    for (const value of VERDICT_FAMILY_VALUES) {
      family[value] = leaf(search.file, `${search.prefix}.${value}`);
    }
    if (family.inside !== family.match) {
      findings.push({
        path: `${locale}/${search.file}.${search.prefix}.inside`,
        problem: `splits containment from intersection (match is "${family.match}")`,
      });
    }
    if (family.outside && family.outside === family.inside) {
      findings.push({
        path: `${locale}/${search.file}.${search.prefix}.outside`,
        problem: `equals the inside word "${family.inside}"`,
      });
    }
    for (const ns of others) {
      if (excused.has(`${locale}/${ns.file}`)) continue;
      for (const value of VERDICT_FAMILY_VALUES) {
        const word = leaf(ns.file, `${ns.prefix}.${value}`);
        if (word && word !== family[value]) {
          findings.push({
            path: `${locale}/${ns.file}.${ns.prefix}.${value}`,
            problem: `differs from the search word "${family[value]}"`,
          });
        }
      }
    }
    const remote = leaf(search.file, `${search.prefix}.insideRemote`);
    if (family.inside && remote.startsWith(family.inside)) {
      findings.push({
        path: `${locale}/${search.file}.${search.prefix}.insideRemote`,
        problem: `starts with the inside word "${family.inside}"`,
      });
    }
    for (const sentence of VERDICT_FAMILY_SENTENCES) {
      const text = leaf(sentence.file, sentence.key);
      const word = family[sentence.value];
      if (text && word && !text.toLowerCase().includes(word.toLowerCase())) {
        findings.push({
          path: `${locale}/${sentence.file}.${sentence.key}`,
          problem: `does not carry the ${sentence.value} word "${word}"`,
        });
      }
      const containment = VERDICT_CONTAINMENT_WORDS[locale]?.exec(text);
      if (containment) {
        findings.push({
          path: `${locale}/${sentence.file}.${sentence.key}`,
          problem: `carries the containment word "${containment[0]}"`,
        });
      }
    }
    const roomInside = leaf("candidates.json", "room.verdict.inside");
    const roomOutside = leaf("candidates.json", "room.verdict.outside");
    const applies = leaf("candidates.json", "room.conditionState.applies");
    const doesNotApply = leaf("candidates.json", "room.conditionState.doesNotApply");
    if (applies && applies === roomInside) {
      findings.push({
        path: `${locale}/candidates.json.room.conditionState.applies`,
        problem: `equals the inside verdict "${roomInside}"`,
      });
    }
    if (doesNotApply && doesNotApply === roomOutside) {
      findings.push({
        path: `${locale}/candidates.json.room.conditionState.doesNotApply`,
        problem: `equals the outside verdict "${roomOutside}"`,
      });
    }
  }
  return findings;
}

describe("the comparison verdict is one word family per locale across three namespaces", () => {
  it("the containment-word table names exactly the locales on disk", () => {
    expect(Object.keys(VERDICT_CONTAINMENT_WORDS).sort()).toEqual(readdirSync(LOCALES_DIR).sort());
  });

  it("the family holds on disk: same value → same word, remote is not 'inside —', conditionState is another word", () => {
    expect(verdictFamilyFindings(LOCALES_DIR)).toEqual([]);
  });

  it("the shipped words are the approved family in all three namespaces", () => {
    const words = (locale: string, ns: (typeof VERDICT_FAMILY_NAMESPACES)[number]) =>
      VERDICT_FAMILY_VALUES.map((v) =>
        catalogLeaf(LOCALES_DIR, locale, `${ns.file}.${ns.prefix}.${v}`),
      );
    const approved: Record<string, string[]> = {
      ja: ["一致", "一致", "不一致"],
      en: ["Match", "Match", "Mismatch"],
      "zh-Hans": ["符合", "符合", "不符合"],
      "zh-Hant": ["符合", "符合", "不符合"],
    };
    expect(Object.keys(approved).sort()).toEqual(readdirSync(LOCALES_DIR).sort());
    for (const [locale, family] of Object.entries(approved)) {
      for (const ns of VERDICT_FAMILY_NAMESPACES) {
        expect(words(locale, ns), `${locale}/${ns.file}`).toEqual(family);
      }
    }
    expect(catalogLeaf(LOCALES_DIR, "ja", "candidates.json.room.propose.fitInside")).toBe(
      "照合: 希望に一致",
    );
    expect(catalogLeaf(LOCALES_DIR, "ja", "candidates.json.room.propose.fitOutside")).toBe(
      "照合: {axes}は不一致、ほかは一致",
    );
    expect(catalogLeaf(LOCALES_DIR, "ja", "search.json.job.verdict.insideRemote")).toBe(
      "リモートで届く",
    );
    expect(catalogLeaf(LOCALES_DIR, "en", "search.json.job.verdict.insideRemote")).toBe(
      "Reachable remotely",
    );
    expect(catalogLeaf(LOCALES_DIR, "zh-Hans", "search.json.job.verdict.insideRemote")).toBe(
      "可远程办公",
    );
    expect(catalogLeaf(LOCALES_DIR, "zh-Hant", "search.json.job.verdict.insideRemote")).toBe(
      "可透過遠端工作達成",
    );
    expect(
      catalogLeaf(LOCALES_DIR, "zh-Hans", "candidates.json.room.conditionState.doesNotApply"),
    ).toBe("不适用");
    expect(
      catalogLeaf(LOCALES_DIR, "zh-Hant", "candidates.json.room.conditionState.doesNotApply"),
    ).toBe("不適用");
  });

  const planted: string[] = [];
  afterEach(() => {
    for (const dir of planted.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /** Copy the shipped catalogs into a fresh temp dir and overwrite one leaf. */
  function plant(locale: string, file: string, keyPath: string, value: string): string {
    const dir = mkdtempSync(join(tmpdir(), "verdict-locales-"));
    planted.push(dir);
    cpSync(LOCALES_DIR, dir, { recursive: true });
    const target = join(dir, locale, file);
    const json = JSON.parse(readFileSync(target, "utf-8")) as Record<string, unknown>;
    const segments = keyPath.split(".");
    let node: Record<string, unknown> = json;
    for (const segment of segments.slice(0, -1)) node = node[segment] as Record<string, unknown>;
    const leaf = segments.at(-1) ?? "";
    if (typeof node[leaf] !== "string")
      throw new Error(`${locale}/${file}.${keyPath} is not a leaf`);
    node[leaf] = value;
    writeFileSync(target, `${JSON.stringify(json, null, 2)}\n`);
    return dir;
  }

  it("self-test: flags obsolete Japanese inside wording only on the seeded employer room key", () => {
    const dir = plant("ja", "candidates.json", "room.verdict.inside", "内側");
    expect(verdictFamilyFindings(dir)).toEqual([
      {
        path: "ja/candidates.json.room.verdict.inside",
        problem: 'differs from the search word "一致"',
      },
    ]);
  });

  it("self-test: flags the obsolete Japanese matching sentence only in fitInside", () => {
    const dir = plant("ja", "candidates.json", "room.propose.fitInside", "照合: 希望の内側");
    expect(verdictFamilyFindings(dir)).toEqual([
      {
        path: "ja/candidates.json.room.propose.fitInside",
        problem: 'does not carry the inside word "一致"',
      },
      {
        path: "ja/candidates.json.room.propose.fitInside",
        problem: 'carries the containment word "内側"',
      },
    ]);
  });

  it('self-test: en "the rest inside" smuggled back into fitOutside is red although "mismatch" carries the word', () => {
    const dir = plant(
      "en",
      "candidates.json",
      "room.propose.fitOutside",
      "Fit: {axes} mismatch — the rest inside",
    );
    expect(verdictFamilyFindings(dir)).toEqual([
      {
        path: "en/candidates.json.room.propose.fitOutside",
        problem: 'carries the containment word "inside"',
      },
    ]);
  });

  it("self-test: flags simplified Chinese range wording only in fitInside", () => {
    const dir = plant("zh-Hans", "candidates.json", "room.propose.fitInside", "比对：在期望范围内");
    expect(verdictFamilyFindings(dir)).toEqual([
      {
        path: "zh-Hans/candidates.json.room.propose.fitInside",
        problem: 'does not carry the inside word "符合"',
      },
      {
        path: "zh-Hans/candidates.json.room.propose.fitInside",
        problem: 'carries the containment word "范围内"',
      },
    ]);
  });

  it("self-test: flags obsolete simplified Chinese negative wording only in doesNotApply", () => {
    const dir = plant("zh-Hans", "candidates.json", "room.conditionState.doesNotApply", "不符合");
    expect(verdictFamilyFindings(dir)).toEqual([
      {
        path: "zh-Hans/candidates.json.room.conditionState.doesNotApply",
        problem: 'equals the outside verdict "不符合"',
      },
    ]);
  });

  it("self-test: the old en 'Within range' planted in decisions is red for that key alone", () => {
    const dir = plant("en", "decisions.json", "verdict.inside", "Within range");
    expect(verdictFamilyFindings(dir)).toEqual([
      { path: "en/decisions.json.verdict.inside", problem: 'differs from the search word "Match"' },
    ]);
  });

  it("self-test: a remote word that starts with the inside word is red for that key alone", () => {
    const dir = plant("ja", "search.json", "job.verdict.insideRemote", "一致——リモートで届く");
    expect(verdictFamilyFindings(dir)).toEqual([
      {
        path: "ja/search.json.job.verdict.insideRemote",
        problem: 'starts with the inside word "一致"',
      },
    ]);
  });

  it("self-test: an outside word that collapses into the inside word is red on the search key", () => {
    const dir = plant("en", "search.json", "job.verdict.outside", "Match");
    expect(verdictFamilyFindings(dir)).toEqual([
      { path: "en/search.json.job.verdict.outside", problem: 'equals the inside word "Match"' },
      {
        path: "en/decisions.json.verdict.outside",
        problem: 'differs from the search word "Match"',
      },
      {
        path: "en/candidates.json.room.verdict.outside",
        problem: 'differs from the search word "Match"',
      },
    ]);
  });

  it("self-test: distinguishes the obsolete traditional Chinese search range wording from both other namespaces", () => {
    const dir = plant("zh-Hant", "search.json", "job.verdict.inside", "符合範圍");
    expect(verdictFamilyFindings(dir)).toEqual([
      {
        path: "zh-Hant/search.json.job.verdict.inside",
        problem: 'splits containment from intersection (match is "符合")',
      },
      {
        path: "zh-Hant/decisions.json.verdict.inside",
        problem: 'differs from the search word "符合範圍"',
      },
      {
        path: "zh-Hant/candidates.json.room.verdict.inside",
        problem: 'differs from the search word "符合範圍"',
      },
      {
        path: "zh-Hant/candidates.json.room.propose.fitInside",
        problem: 'does not carry the inside word "符合範圍"',
      },
    ]);
  });
});
