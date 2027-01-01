import { planningDocuments } from "./testing/plan-documents";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { generatedNames } from "./testing/generated-names";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const guardFile = fileURLToPath(import.meta.url);

// Assembled so this guard file never matches itself, and so a naive bulk
// replacement over the retired word cannot rewrite the ban into vacuity.
const s = "sc" + "out";
const S = "Sc" + "out";
const U = "SC" + "OUT";

/**
 * The retired names, of stage 1 and of the later stages alike (ADR-0172).
 * Every entry is a name the retirement has already moved; a source file that
 * carries one again has walked a rename backwards.
 */
const RETIRED_IDENTIFIERS = [
  // Inbox read model, Zod schemas and output types (rows 102, 103, 110)
  `list${S}ThreadsForPerson`,
  `get${S}ThreadForPerson`,
  `${s}TriageState`,
  `${S}TriageState`,
  `${U}_INBOUND_CONTEXT_LIMIT`,
  `${S}ThreadEntry`,
  `${S}ThreadDetail`,
  `${S}ThreadMessage`,
  `${S}ThreadTriage`,
  `${s}ThreadEntrySchema`,
  `${s}ThreadDetailSchema`,
  `${s}ThreadMessageSchema`,
  `${s}ThreadTriageSchema`,
  `${s}TriageStateSchema`,
  // The `*Output` twins need their own entries: the boundary is BOTH-sided, so
  // `${S}ThreadEntry` above does not fire inside `${S}ThreadEntryOutput`.
  `${S}ThreadEntryOutput`,
  `${S}ThreadDetailOutput`,
  `${S}ThreadMessageOutput`,
  `${S}ThreadTriageOutput`,
  `${S}TriageStateOutput`,
  `seed${S}`,
  `seed${S}Thread`,
  `${S}RoomSegment`,
  `${s}RoomEvents`,
  // MCP NotFoundResource and the web refusal reasons (rows 108, 109)
  `person_or_${s}`,
  `${s}_not_found`,
  `${s}_engagement_not_found`,
  // Bare `${s}_engagement` is safe to ban: the trailing `_` of
  // `${s}_engagement_not_found` is a word char, so the two never collide.
  `${s}_engagement`,
  // Evaluation vocabulary (rows 104, 111)
  `${U}_EVALUATION_TAGS`,
  `${U}_EVALUATION_DISPOSITIONS`,
  `${U}_EVALUATION_MIN_EVALUATORS`,
  `POSITIVE_${U}_EVALUATION_TAGS`,
  `NEGATIVE_${U}_EVALUATION_TAGS`,
  `${S}EvaluationTag`,
  `${S}EvaluationDisposition`,
  `${S}EvaluationWindow`,
  `record${S}Evaluation`,
  `Record${S}EvaluationInput`,
  `Record${S}EvaluationResult`,
  `fold${S}Evaluations`,
  `${s}EvaluationTagsSchema`,
  `${s}EvaluationTagSchema`,
  `${s}EvaluationDispositionSchema`,
  `${s}EvaluationWindowSchema`,
  // Interview slots and the engagement errors (row 112)
  `propose${S}InterviewSlot`,
  `${S}EngagementNotFoundError`,
  `${S}SlotCandidacyExistsError`,
  `get${S}InterviewSlotParent`,
  `${s}SlotId`,
  `seed${S}Slot`,
  `${s}SlotArmCore`,
  `${s}ArmSelect`,
  `getCandidate${S}SlotDecisionForPerson`,
  // Prompt and eval (row 115)
  `draft${S}ReplyPrompt`,
  `draft${S}ReplyText`,
  `DRAFT_${U}_REPLY_MAX_LENGTH`,
  `draft_${s}_reply`,
  // Analytics SQL alias and the market constant (rows 113, 114)
  `first_${s}`,
  `MARKET_REPLY_RATE_MIN_ORG_${U}S`,
  `after${S}s`,
  `before${S}s`,
  `${s}Declines`,
  `MAX_${U}_DECLINES_PER_PERSON_PER_RUN`,
  `${s}_nomin${"ations"}`,
  `${s}Nomin${"ations"}`,
  `${S}Nomination`,
  `New${S}Nomination`,
  `${s}_recalls`,
  `${s}Recalls`,
  `${S}Recall`,
  `New${S}Recall`,
  `threadNotRecalledSql`,
  `lockThreadForReadRecall`,
  `${s}-recall`,
  `${s}_evaluation_events`,
  `${s}EvaluationEvents`,
  `${S}EvaluationEvent`,
  `New${S}EvaluationEvent`,
  `${s}_guidance`,
  `${s}Guidance`,
  `${U}_MESSAGE_MATERIAL_REF_PREFIX`,
  `${s}MessageMaterialRef`,
  // Bans the persisted enum member and the ref prefix's first path segment in
  // one stroke — the deleted notification kind below never collides: its
  // trailing `_` is a word character, so `${s}_message` cannot fire inside it
  // and vice versa.
  `${s}_message`,
  `list_${s}_threads`,
  `get_${s}_thread`,
  `reply_to_${s}`,
  `propose_${s}_interview_slot`,
  `${s}_received`,
  `${s}:read`,
  `${s}:write`,
  `${s}Evaluations`,
  `${s}s:`,
  `"${s}s"`,
  `"${s}":`,
  `.${s}s`,
];

/**
 * Whole-identifier match only: a retired name needs a non-word character on
 * BOTH sides. Most of the retired names share the retired word with values and
 * keys that stay in use, so a match on the word alone would fail the gate on
 * those — the anti-vacuity case below names them.
 */
function hasRetiredIdentifier(text: string): boolean {
  const wordChar = /[A-Za-z0-9_$]/;
  for (const name of RETIRED_IDENTIFIERS) {
    for (const match of text.matchAll(new RegExp(name.replace(/[.]/g, "\\."), "g"))) {
      const before = text[match.index - 1];
      const after = text[match.index + name.length];
      // A member-read shape (`.name`) is preceded by the object's own
      // identifier by construction; the dot is its boundary.
      if (
        (!name.startsWith(".") && before !== undefined && wordChar.test(before)) ||
        (after !== undefined && wordChar.test(after))
      )
        continue;
      return true;
    }
  }
  return false;
}

// The walk leaves alone what this task's inputs leave out (docs/decisions/0062).
const GENERATED = generatedNames();

function sourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (GENERATED.directories.has(entry.name)) continue;
      files.push(...sourceFiles(full));
    } else if (
      entry.isFile() &&
      !GENERATED.files.has(entry.name) &&
      (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx"))
    ) {
      files.push(full);
    }
  }
  return files;
}

/**
 * The committed MCP contract JSONs (tools + prompts) — the stage-3 wire
 * surface itself. `packages/schema/contracts/` is deliberately NOT walked:
 * `notification-event.v1.schema.json` is byte-frozen with the retired kind in
 * it forever.
 */
function contractFiles(): string[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith(".json")) files.push(full);
    }
  };
  walk(join(repoRoot, "packages", "mcp", "contracts"));
  return files;
}

// A repo-wide scan costs more than an ordinary test, so this sweep declares a
// budget above the shared floor (docs/decisions/0178). File-local because the
// floor's drift guard resolves an identifier only through a same-file `const`.
const SWEEP_TIMEOUT_MS = 60_000;

// Read during collection so filesystem latency stays outside each test's timeout.
const REAL_SOURCE_TEXT = new Map<string, string>();
for (const root of ["apps", "packages"].map((top) => join(repoRoot, top))) {
  for (const file of sourceFiles(root)) REAL_SOURCE_TEXT.set(file, readFileSync(file, "utf8"));
}

function pinContractScanSet(contracts: string[]) {
  const toolContracts = contracts.filter((file) => file.includes(join("contracts", "tools")));
  const promptContracts = contracts.filter((file) => file.includes(join("contracts", "prompts")));
  expect(toolContracts.length).toBe(143);
  expect(promptContracts.length).toBeGreaterThanOrEqual(1);
  expect(contracts.length).toBe(toolContracts.length + promptContracts.length);
}

function expectDatabaseVocabularyFires() {
  expect(hasRetiredIdentifier(`${s}Guidance: text("${s}_guidance")`)).toBe(true);
  expect(hasRetiredIdentifier(`from(${s}Nomin${"ations"})`)).toBe(true);
  expect(hasRetiredIdentifier(`${s}MessageMaterialRef(id)`)).toBe(true);
  expect(hasRetiredIdentifier(`from(${s}EvaluationEvents)`)).toBe(true);
  expect(hasRetiredIdentifier(`from(${s}Recalls)`)).toBe(true);
  expect(hasRetiredIdentifier(`DROP TABLE "${s}_recalls"`)).toBe(true);
  expect(hasRetiredIdentifier(`pg_advisory_xact_lock(hashtextextended('${s}-recall:x', 42))`)).toBe(
    true,
  );
  expect(hasRetiredIdentifier(`kind: "${s}_message"`)).toBe(true);
}

function expectPublicContractVocabularyFires() {
  expect(hasRetiredIdentifier(`kind: "${s}_received"`)).toBe(true);
  expect(hasRetiredIdentifier(`reply_to_${s}`)).toBe(true);
  expect(hasRetiredIdentifier(`get_${s}_thread`)).toBe(true);
  expect(hasRetiredIdentifier(`list_${s}_threads`)).toBe(true);
  expect(hasRetiredIdentifier(`propose_${s}_interview_slot`)).toBe(true);
  expect(hasRetiredIdentifier(`scopes: ["${s}:read", "${s}:write"]`)).toBe(true);
}

function expectBareWordPermitted() {
  expect(hasRetiredIdentifier(`door: "${s}"`)).toBe(false);
  expect(hasRetiredIdentifier(`${s}: t("fold.door.${s}")`)).toBe(false);
  expect(hasRetiredIdentifier(`bySurface: { search: 1, ${s}: 1 }`)).toBe(false);
  expect(hasRetiredIdentifier(`dedupeKey: "${s}:1"`)).toBe(false);
}

describe("retired scout vocabulary (ADR-0172)", () => {
  it(
    "no app/package source carries a retired name",
    () => {
      const offenders: string[] = [];
      let scanned = 0;
      for (const [file, text] of REAL_SOURCE_TEXT) {
        if (file === guardFile) continue;
        scanned += 1;
        if (hasRetiredIdentifier(text)) {
          offenders.push(relative(repoRoot, file));
        }
      }
      // A broken walk would pass an empty sweep: pin the scope, not just the
      // result. Measured 2,108 files at the time this guard landed.
      expect(scanned).toBeGreaterThan(500);
      expect(offenders).toEqual([]);
    },
    SWEEP_TIMEOUT_MS,
  );

  it(
    "no committed MCP contract JSON carries a retired name (the stage-3 wire surface)",
    () => {
      const contracts = contractFiles();
      // Identity pin on the SCAN SET, not a floor alone (unit.md step 2): the
      // walk must be exactly the committed tool contracts (one per registry
      // tool) plus the prompt contracts — a walk that silently lost a
      // directory would fail the equality, not just shave a count.
      pinContractScanSet(contracts);
      // Anti-vacuity: the walk reads real content — the biggest contract is
      // thousands of bytes, not a stub.
      expect(contracts.some((file) => readFileSync(file, "utf8").length > 1_000)).toBe(true);
      const offenders: string[] = [];
      for (const file of contracts) {
        if (hasRetiredIdentifier(readFileSync(file, "utf8"))) {
          offenders.push(relative(repoRoot, file));
        }
      }
      expect(offenders).toEqual([]);
    },
    SWEEP_TIMEOUT_MS,
  );

  it(
    "no file under prd/ or at the root of specs/ names a retired identifier",
    () => {
      const documents = planningDocuments(repoRoot);
      expect(documents.some((file) => file.includes(join("specs", "archive")))).toBe(false);
      const offenders: string[] = [];
      for (const file of documents) {
        if (hasRetiredIdentifier(readFileSync(file, "utf8"))) {
          offenders.push(relative(repoRoot, file));
        }
      }
      expect(offenders).toEqual([]);
    },
    SWEEP_TIMEOUT_MS,
  );

  it("the matcher catches stage-1 names and spares what stages 2 and 3 still own", () => {
    expect(hasRetiredIdentifier(`await list${S}ThreadsForPerson(db)`)).toBe(true);
    expect(hasRetiredIdentifier(`import { ${s}TriageState } from "./x"`)).toBe(true);
    expect(hasRetiredIdentifier(`record${S}Evaluation(db, input)`)).toBe(true);
    expect(hasRetiredIdentifier(`propose${S}InterviewSlot(db, input)`)).toBe(true);
    expect(hasRetiredIdentifier(`reason: "${s}_not_found"`)).toBe(true);
    expect(hasRetiredIdentifier(`MARKET_REPLY_RATE_MIN_ORG_${U}S`)).toBe(true);
    expectDatabaseVocabularyFires();
    expect(hasRetiredIdentifier(`${s}Evaluations: x`)).toBe(true);
    // The `*Output` twins and the bare NotFoundResource are covered too.
    expect(hasRetiredIdentifier(`type X = ${S}ThreadEntryOutput`)).toBe(true);
    expect(hasRetiredIdentifier(`resource: "${s}_engagement"`)).toBe(true);
    expect(hasRetiredIdentifier(`await seed${S}(person)`)).toBe(true);
    expect(hasRetiredIdentifier(`${S}RoomSegment<M>`)).toBe(true);
    expectPublicContractVocabularyFires();
    // …while the successor vocabulary and the surviving related kinds never
    // fire: the ban is by exact retired name, not by fragment.
    // Stage 4: the retired output keys in the wire-key shapes (SPELLING),
    // and the successor keys — the words the wire format now compels —
    // spared in the same shapes (ANCHOR).
    expect(hasRetiredIdentifier(`return { ${s}s: page.items }`)).toBe(true);
    expect(hasRetiredIdentifier(`"${s}s": [`)).toBe(true);
    expect(hasRetiredIdentifier(`"${s}": {`)).toBe(true);
    expect(hasRetiredIdentifier(`output.${s}s.map((x) => x)`)).toBe(true);
    expect(hasRetiredIdentifier("return { conversations: page.items }")).toBe(false);
    expect(hasRetiredIdentifier('"conversations": [')).toBe(false);
    expect(hasRetiredIdentifier('"conversation": {')).toBe(false);
    expect(hasRetiredIdentifier("output.conversations.map((x) => x)")).toBe(false);
    // The bare word as a VALUE and as a locale key segment stays permitted:
    // door kinds, undo verbs, analytics surfaces and the fold's door labels
    // own it.
    expectBareWordPermitted();
    expect(hasRetiredIdentifier("reply_to_conversation opens")).toBe(false);
    expect(hasRetiredIdentifier(`kind: "counter_request_received"`)).toBe(false);
    expect(hasRetiredIdentifier(`scopes: ["conversation:read", "thread:write"]`)).toBe(false);
    // …and the word boundaries themselves, on either side: a stage-1 name
    // embedded in a longer identifier is a different symbol.
    expect(hasRetiredIdentifier(`xlist${S}ThreadsForPerson`)).toBe(false);
    expect(hasRetiredIdentifier(`list${S}ThreadsForPersonY`)).toBe(false);
    // The fragments are assembled, so pin that they are the real word.
    expect(`${s}${S}${U}`).toBe(
      String.fromCharCode(115, 99, 111, 117, 116, 83, 99, 111, 117, 116, 83, 67, 79, 85, 84),
    );
  });
});
