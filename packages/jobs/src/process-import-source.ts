import {
  buildDraftProfileSummaryInput,
  type DraftProfileSummaryInput,
  draftProfileSummary,
  modelFor,
} from "@matchwire/agent";
import {
  type AnyDb,
  getImportSourceForProcessing,
  markImportSourceDrafted,
  markImportSourceFailed,
  markImportSourceProcessing,
  markImportSourceStage,
  type ProfileImportSource,
} from "@matchwire/db";
import { telemetrySettings } from "@matchwire/observability";
import { extractImportFragmentPrompt } from "@matchwire/prompts";
import {
  BASICS_SUMMARY_MAX_LENGTH,
  CANDIDATE_EDUCATION_LEVELS,
  CANDIDATE_PROFILE_STRING_LIMITS,
  ENTRY_SECTIONS_ORDER,
  fromJsonResume,
  type ImportFragment,
  importFragmentSchema,
  importFragmentWriteSchema,
  isLanguageCode,
  LANGUAGE_FLUENCY_LEVELS,
  normalizeLanguageEntry,
  normalizeSkillTerm,
  type ProcessImportSourcePayload,
  profileToImportFragment,
  RESUME_ENTRY_TEXT_MAX_LENGTH,
  STRING_MEDIUM_MAX_LENGTH,
  STRING_SHORT_MAX_LENGTH,
  stringLimitViolations,
  type StringLimitViolation,
} from "@matchwire/schema";
import { getFileBytes, getFileText } from "@matchwire/storage";
import { generateText } from "ai";
import {
  EXTRACT_LENGTH_RETRY_SYSTEM,
  extractableText,
  extractStoredDocumentText,
  fetchUrlText,
  IMPORT_EXTRACT_TEXT_MAX,
  IMPORT_STRUCTURING_LANE,
  ImportFailure,
  type ImportFetchFn,
  normalizeUrlFields,
  parseModelAnswerJson,
  storedFileUnavailable,
  toImportFailure,
} from "./import-source-shared";
import { spendLlmAttempt } from "./llm-spend";

/**
 * The `profile_import:process_source` task body grows one tray
 * row's draft fragment. Every read and write of the tray row goes through the
 * `profile-import-sources.ts` choke points; this module owns only
 * read → fetch/extract → structure → store. The kind-agnostic machinery
 * (guarded fetch, HTML strip, PDF extraction, JSON parse, failure classes)
 * lives in `import-source-shared.ts`, shared with the employer
 * worker; some of its names are re-exported below for the tests.
 *
 * Outcome contract (the deliver-person-webhook band):
 * - fragment grown → `drafted` (+ `draft`), done.
 * - transient failure (network, LLM) → THROW so Graphile's backoff retries —
 *   unless this was the last attempt, which converts to `failed`.
 * - permanent failure (guard refusal, unparseable file, oversized body) →
 *   `failed` + a closed-vocabulary code, no throw (no pointless retry).
 * One row's failure never touches its siblings (row-status independence).
 *
 * Kind coverage: `file_json_resume`, `url`, `file_document` (PDF /
 * Word / plain-text via S3 read-back → extension-dispatched text
 * extraction → the shared LLM structuring seam), and `pasted_text` (the
 * in-row body straight to the structuring seam — no fetch, no storage).
 * `lapras` has no processor: the schema keeps the kind so that existing rows
 * stay readable and deletable, and no product code registers a new one.
 */

export {
  extractJsonObject,
  extractTextFromHtml,
  IMPORT_FETCH_MAX_REDIRECTS,
  IMPORT_FETCH_USER_AGENT,
  type ImportFetchFn,
} from "./import-source-shared";

/** Injectable seams + the Graphile attempt counters (helpers.job). */
export interface ProcessImportSourceDeps {
  /** Current attempt number (1-based) — `helpers.job.attempts`. */
  attempt: number;
  /** The job's retry budget — `helpers.job.max_attempts`. */
  maxAttempts: number;
  /** URL fetch seam; omitted, `fetchUrlText` uses `guardedFetch`, which checks the resolved addresses. */
  fetchImpl?: ImportFetchFn;
  /** Storage read seam (defaults to `@matchwire/storage`'s `getFileText`). */
  readFileText?: (key: string) => Promise<string>;
  /** Binary storage read seam for PDFs, defaulting to `getFileBytes`. */
  readFileBytes?: (key: string) => Promise<Uint8Array>;
  /** LLM structuring seam (defaults to `modelFor("fast")` + `generateText`). */
  extractFragment?: (
    text: string,
    source: { label: string },
    options?: ExtractFragmentOptions,
  ) => Promise<ImportFragment>;
  /** Summary-draft seam (defaults to `draftProfileSummary` — `null` = no draft). */
  draftSummary?: (input: DraftProfileSummaryInput) => Promise<string | null>;
  /** The ledger clock, read right before each model call (defaults to the wall clock). */
  now?: () => Date;
}

/** Project a full canonical profile onto the importable fragment slice shared
 * with the web tier's S3-degraded synchronous path. */
export const fragmentFromProfile = profileToImportFragment;

/**
 * The extraction system prompt is the shipped `@matchwire/prompts` template
 * (the Promptfoo lane evaluates the same function — ADR-0019),
 * rendered with the shared write-boundary ceilings (ADR-0153).
 */
export const EXTRACT_SYSTEM = extractImportFragmentPrompt({
  shortMax: STRING_SHORT_MAX_LENGTH,
  mediumMax: STRING_MEDIUM_MAX_LENGTH,
  entryTextMax: RESUME_ENTRY_TEXT_MAX_LENGTH,
  summaryMax: BASICS_SUMMARY_MAX_LENGTH,
});

/** One optional knob on the structuring seam: the single stricter re-run. */
interface ExtractFragmentOptions {
  /** True on the one re-extraction after an over-ceiling first answer (ADR-0153). */
  lengthRetry?: boolean;
}

/** Force `provenance: "provided"` on every extracted entry: the source
 * is the candidate's own URL — the model never gets to claim otherwise. */
function withProvidedProvenance(fragment: ImportFragment): ImportFragment {
  const result: Record<string, unknown> = { ...fragment };
  for (const section of ENTRY_SECTIONS_ORDER) {
    const entries = fragment[section];
    if (entries !== undefined) {
      result[section] = entries.map((entry) => ({ ...entry, provenance: "provided" }));
    }
  }
  return importFragmentSchema.parse(result);
}

/**
 * The identity fields an entry cannot stand without (the canonical entry
 * schemas' required trimmed-non-empty keys). An over-ceiling identity field
 * drops its WHOLE entry; any other over-ceiling field drops alone.
 */
const ENTRY_IDENTITY_KEYS: Readonly<Record<string, readonly string[]>> = {
  "basics.profiles": ["network"],
  work: ["name", "position"],
  education: ["institution"],
  skills: ["name"],
  languages: ["language"],
  certificates: ["name"],
  awards: ["title"],
  publications: ["name"],
  projects: ["name"],
  volunteer: ["organization"],
};

function hasOverCeilingStrings(fragment: ImportFragment): boolean {
  return stringLimitViolations(fragment, CANDIDATE_PROFILE_STRING_LIMITS).length > 0;
}

/**
 * Field-granular drop of over-ceiling strings (ADR-0153 — never truncate):
 * an over-ceiling optional field disappears alone, an over-ceiling entry
 * IDENTITY field (employer name, institution, …) takes its entry with it,
 * and an over-ceiling item in a string list (highlights, courses) drops just
 * that item. `basics.summary` is deliberately left in place — the summary
 * has its own draft-or-drop stage ({@link growSummaryDraft}). The result is
 * what makes the final `importFragmentWriteSchema` parse length-safe.
 */
function dropOverCeilingStrings(fragment: ImportFragment): ImportFragment {
  const violations = stringLimitViolations(fragment, CANDIDATE_PROFILE_STRING_LIMITS).filter(
    (violation) => violation.path.join(".") !== "basics.summary",
  );
  if (violations.length === 0) return fragment;
  const clone = structuredClone(fragment) as Record<string, unknown>;
  // Collected per parent array and removed in one descending-index pass, so
  // earlier removals never shift the indices of later ones.
  const itemRemovals = new Map<string, { parent: unknown[]; indexes: Set<number> }>();
  const queueRemoval = (parentPath: ReadonlyArray<string | number>, index: number) => {
    const parent = resolveAt(clone, parentPath);
    if (!Array.isArray(parent)) return;
    const key = parentPath.join(".");
    const entry = itemRemovals.get(key) ?? { parent, indexes: new Set<number>() };
    entry.indexes.add(index);
    itemRemovals.set(key, entry);
  };
  for (const violation of violations) {
    const leaf = violation.path[violation.path.length - 1];
    if (typeof leaf === "number") {
      // A string-list item (highlights/courses/keywords/roles).
      queueRemoval(violation.path.slice(0, -1), leaf);
      continue;
    }
    const entry = entryLocationOf(violation);
    if (entry !== undefined && ENTRY_IDENTITY_KEYS[entry.container]?.includes(String(leaf))) {
      queueRemoval(entry.parentPath, entry.index);
      continue;
    }
    const holder = resolveAt(clone, violation.path.slice(0, -1));
    const isRecordHolder =
      holder !== undefined && typeof holder === "object" && !Array.isArray(holder);
    if (isRecordHolder) {
      delete (holder as Record<string, unknown>)[String(leaf)];
    }
  }
  for (const { parent, indexes } of itemRemovals.values()) {
    for (const index of [...indexes].sort((a, b) => b - a)) {
      parent.splice(index, 1);
    }
  }
  return importFragmentSchema.parse(clone);
}

/** The entry array position a violation sits in, or undefined for plain basics leaves. */
function entryLocationOf(
  violation: StringLimitViolation,
): { container: string; parentPath: ReadonlyArray<string | number>; index: number } | undefined {
  for (let position = violation.path.length - 1; position >= 0; position--) {
    const segment = violation.path[position];
    if (typeof segment === "number") {
      const parentPath = violation.path.slice(0, position);
      return { container: parentPath.join("."), parentPath, index: segment };
    }
  }
  return undefined;
}

function resolveAt(value: unknown, path: ReadonlyArray<string | number>): unknown {
  let node: unknown = value;
  for (const segment of path) {
    if (node === null || typeof node !== "object") return undefined;
    node = (node as Record<string | number, unknown>)[segment];
  }
  return node;
}

/**
 * Parse one model answer into a provenance-forced fragment: fenced-JSON
 * extraction, URL repair (résumé headers carry scheme-less addresses the
 * model echoes verbatim; unrepairable `url` fields are dropped alone —
 * every fragment url slot is optional, so the rest of the entry survives),
 * then the strict boundary parse.
 */
export function parseExtractedFragment(answer: string): ImportFragment {
  const parsed = withoutAuthEmail(parseModelAnswerJson(answer));
  const repaired = sanitizeExtractedSkills(
    sanitizeExtractedEducation(sanitizeExtractedLanguages(normalizeUrlFields(parsed, "strip-url"))),
  );
  return withProvidedProvenance(importFragmentSchema.parse(repaired));
}

/**
 * Deterministic language sanitizer (ADR-0174): whatever the model
 * answered, only coded entries on the common ladder reach review. Names and
 * aliases normalize onto their code (an entry the vocabulary cannot own is
 * dropped), a retired cefr/jlpt value (a shape the model may still answer)
 * folds into the tier and disappears,
 * and every other key is discarded — the surviving shape is exactly
 * `{language, fluency?}`. Runs BEFORE the boundary parse so a model that
 * strays degrades field-granularly instead of failing the extraction.
 */
function sanitizeExtractedLanguages(value: unknown): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.languages)) return value;
  const languages = record.languages.flatMap((raw: unknown) => {
    const isNonRecordEntry = raw === null || typeof raw !== "object" || Array.isArray(raw);
    if (isNonRecordEntry) return [];
    const normalized = normalizeLanguageEntry(raw as Record<string, unknown>);
    if (normalized === null) return [];
    const { language, fluency } = normalized;
    if (typeof language !== "string" || !isLanguageCode(language)) return [];
    const tier =
      typeof fluency === "string" &&
      (LANGUAGE_FLUENCY_LEVELS as readonly string[]).includes(fluency.toLowerCase())
        ? fluency.toLowerCase()
        : undefined;
    return [tier === undefined ? { language } : { language, fluency: tier }];
  });
  return { ...record, languages };
}

/**
 * Deterministic education sanitizer (ADR-0176): `studyType` stays
 * whatever the model printed (the open-vocabulary raw text is the claim),
 * and only the structured `level` is policed — a valid ladder code is
 * adopted lowercased, and anything else drops the `level` FIELD alone while
 * the entry survives (field-granular degradation: a model that strays on
 * the code never costs the extraction the whole entry). Runs BEFORE the
 * boundary parse, beside the language sanitizer.
 */
function sanitizeExtractedEducation(value: unknown): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.education)) return value;
  const education = record.education.map((raw: unknown) => {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return raw;
    const entry = raw as Record<string, unknown>;
    if (entry.level === undefined) return entry;
    const rung =
      typeof entry.level === "string" &&
      (CANDIDATE_EDUCATION_LEVELS as readonly string[]).includes(entry.level.toLowerCase())
        ? entry.level.toLowerCase()
        : undefined;
    const { level, ...rest } = entry;
    return rung === undefined ? rest : { ...rest, level: rung };
  });
  return { ...record, education };
}

/**
 * Normalize only for comparison and keep the first trimmed spelling. Drop malformed
 * entries before parsing so one invalid skill cannot discard the draft. Leave overlong
 * names to the shared length policy (ADR-0153).
 */
function sanitizeExtractedSkills(value: unknown): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.skills)) return value;
  const seen = new Set<string>();
  const skills = record.skills.flatMap((raw: unknown) => {
    const isNonRecordEntry = raw === null || typeof raw !== "object" || Array.isArray(raw);
    if (isNonRecordEntry) return [];
    const entry = raw as Record<string, unknown>;
    if (typeof entry.name !== "string") return [];
    const name = entry.name.trim();
    if (name === "") return [];
    const key = normalizeSkillTerm(name);
    if (key === "" || seen.has(key)) return [];
    seen.add(key);
    return [{ ...entry, name }];
  });
  return { ...record, skills };
}

/** Candidate identity is auth-owned even when a model echoes an email from a CV header. */
function withoutAuthEmail(value: unknown): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
  const record = value as Record<string, unknown>;
  const basics = record.basics;
  const hasNonRecordBasics = basics === null || typeof basics !== "object" || Array.isArray(basics);
  if (hasNonRecordBasics) return value;
  const { email: _ignored, ...profileBasics } = basics as Record<string, unknown>;
  return { ...record, basics: profileBasics };
}

/**
 * Default LLM structuring arm. Deliberately `generateText` + fenced-JSON
 * parse + the Zod contract, NOT `generateObject`: Anthropic's strict tool
 * grammar rejects `importFragmentSchema` outright ("too many optional
 * parameters (79) … limit: 24"), so schema-mode structured output cannot
 * carry this contract — the boundary parse below is the actual validator
 * either way, and a malformed answer classifies as a retryable
 * extraction failure.
 */
async function defaultExtractFragment(
  text: string,
  source: { label: string },
  options?: ExtractFragmentOptions,
): Promise<ImportFragment> {
  const { text: answer } = await generateText({
    model: modelFor("fast"),
    system:
      options?.lengthRetry === true
        ? `${EXTRACT_SYSTEM} ${EXTRACT_LENGTH_RETRY_SYSTEM}`
        : EXTRACT_SYSTEM,
    prompt: text.slice(0, IMPORT_EXTRACT_TEXT_MAX),
    abortSignal: AbortSignal.timeout(120_000),
    experimental_telemetry: telemetrySettings("import-url", { sourceLabel: source.label }),
  });
  return parseExtractedFragment(answer);
}

/**
 * The retry-once length policy in ONE place (ADR-0153): extract, and when any
 * ruled string exceeds its ceiling, re-extract exactly once with the
 * strengthened instruction. Fields still over after the retry drop
 * field-granularly downstream — never a truncation. Each call is one ledger
 * attempt (ADR-0199), spent OUTSIDE the seam so an injected extractor counts
 * like the real one; the re-run is a second attempt.
 */
async function extractWithLengthRetry(
  db: AnyDb,
  deps: ProcessImportSourceDeps,
  text: string,
  source: { label: string },
): Promise<ImportFragment> {
  const extract = deps.extractFragment ?? defaultExtractFragment;
  const spend = (call: () => Promise<ImportFragment>) =>
    spendLlmAttempt(db, { lane: IMPORT_STRUCTURING_LANE, now: deps.now?.() ?? new Date() }, call);
  const fragment = await spend(() => extract(text, source));
  if (!hasOverCeilingStrings(fragment)) return fragment;
  return await spend(() => extract(text, source, { lengthRetry: true }));
}

async function produceFragment(
  row: ProfileImportSource,
  deps: ProcessImportSourceDeps,
  db: AnyDb,
): Promise<ImportFragment> {
  // The honest stage boundary: written right before the LLM structuring
  // call. `file_json_resume` has no LLM step and stays `reading`.
  const enterExtracting = () => markImportSourceStage(db, row.id, "extracting");

  if (row.kind === "file_json_resume") {
    const readFileText = deps.readFileText ?? getFileText;
    let raw: string;
    try {
      raw = await readFileText(row.ref);
    } catch (error) {
      throw storedFileUnavailable(error);
    }
    try {
      return fragmentFromProfile(fromJsonResume(JSON.parse(raw)));
    } catch {
      throw new ImportFailure("invalid_json_resume", false, "file is not a JSON Resume document");
    }
  }

  if (row.kind === "url") {
    const html = await fetchUrlText(row.ref, deps.fetchImpl);
    const text = extractableText(html);
    await enterExtracting();
    let fragment: ImportFragment;
    try {
      fragment = await extractWithLengthRetry(db, deps, text, { label: row.label });
    } catch (error) {
      throw toImportFailure(error);
    }
    return importFragmentSchema.parse(fragment);
  }

  if (row.kind === "file_document") {
    // S3 read-back → extension-dispatched text extraction (.pdf/.docx/.txt/.md)
    // uses the shared failure discipline:
    // read-back transient, corrupt/empty document permanent), then the shared
    // LLM structuring seam (truncation, forced provenance, boundary parse).
    const text = await extractStoredDocumentText(row.ref, deps.readFileBytes ?? getFileBytes);
    await enterExtracting();
    let fragment: ImportFragment;
    try {
      fragment = await extractWithLengthRetry(db, deps, text, { label: row.label });
    } catch (error) {
      throw toImportFailure(error);
    }
    return importFragmentSchema.parse(fragment);
  }

  if (row.kind === "pasted_text") {
    // The pasted body rides in-row: no fetch, no storage read. Registration
    // guarantees non-blank content, so a missing body is a permanently
    // broken row, never a retryable condition.
    if (row.content === null) {
      throw new ImportFailure("no_extractable_content", false, "pasted_text row has no content");
    }
    await enterExtracting();
    let fragment: ImportFragment;
    try {
      fragment = await extractWithLengthRetry(db, deps, row.content, { label: row.label });
    } catch (error) {
      throw toImportFailure(error);
    }
    return importFragmentSchema.parse(fragment);
  }

  // `lapras` has no processor: no product code registers such a row.
  throw new ImportFailure("unsupported_kind", false, `kind ${row.kind} has no processor yet`);
}

/** Total entries across the fragment's entry sections (`basics` alone counts as zero). */
function fragmentEntryCount(fragment: ImportFragment): number {
  return ENTRY_SECTIONS_ORDER.reduce(
    (total, section) => total + (fragment[section]?.length ?? 0),
    0,
  );
}

/**
 * Does this fragment give the review rail anything to show? Entries OR a self-introduction draft OR a headline draft OR a name draft OR a link draft — a CV that
 * yields only basics prose is reviewable content, not a failed extraction, because the rail carries
 * `basics:summary` / `basics:label` / `basics:name` / `basics:url` cards for exactly that.
 */
function hasDraftableContent(fragment: ImportFragment): boolean {
  return (
    fragmentEntryCount(fragment) > 0 ||
    (fragment.basics?.summary ?? "").trim() !== "" ||
    (fragment.basics?.label ?? "").trim() !== "" ||
    (fragment.basics?.name ?? "").trim() !== "" ||
    (fragment.basics?.url ?? "").trim() !== ""
  );
}

/**
 * Keep a usable original summary if generation fails. Drop an overlong original without
 * truncating it (ADR-0153). The rest of the import must succeed either way.
 */
export async function growSummaryDraft(
  db: AnyDb,
  fragment: ImportFragment,
  deps: Pick<ProcessImportSourceDeps, "draftSummary" | "now">,
  source: { label: string },
): Promise<ImportFragment> {
  const input = buildDraftProfileSummaryInput(fragment);
  if (input === null) return fragment;
  const drafted = await spendLlmAttempt(
    db,
    { lane: IMPORT_STRUCTURING_LANE, now: deps.now?.() ?? new Date() },
    async (): Promise<string | null> => {
      try {
        return deps.draftSummary !== undefined
          ? await deps.draftSummary(input)
          : await draftProfileSummary(input, {
              telemetry: telemetrySettings("import-summary", { sourceLabel: source.label }),
            });
      } catch {
        return null;
      }
    },
  );
  if (drafted !== null) {
    return importFragmentSchema.parse({
      ...fragment,
      basics: { ...fragment.basics, summary: drafted },
    });
  }
  // No generated draft: the raw extracted text stands on its own when it fits
  // the write ceiling; an over-ceiling raw drops — never a silent truncation.
  const raw = fragment.basics?.summary;
  if (raw !== undefined && raw.length > BASICS_SUMMARY_MAX_LENGTH) {
    const { summary: _dropped, ...basicsRest } = fragment.basics ?? {};
    return importFragmentSchema.parse({ ...fragment, basics: basicsRest });
  }
  return fragment;
}

export async function processImportSource(
  db: AnyDb,
  payload: ProcessImportSourcePayload,
  deps: ProcessImportSourceDeps,
): Promise<void> {
  // Row gone (deleted from the tray, person erased) or already settled:
  // idempotent no-op — a stale retry never regresses a finished row.
  const row = await getImportSourceForProcessing(db, payload.sourceId);
  if (row === null) return;
  if (row.status !== "queued" && row.status !== "processing") return;

  const claimed = await markImportSourceProcessing(db, row.id);
  if (claimed === null) return;

  try {
    // Grow the self-introduction draft BEFORE the emptiness gate: a CV whose
    // only yield is a summary must reach the review rail, not fail.
    // Over-ceiling fields (post re-extraction) drop field-granularly first;
    // the summary's own drop decision lives inside the growth stage.
    const fragment = await growSummaryDraft(
      db,
      dropOverCeilingStrings(await produceFragment(claimed, deps, db)),
      deps,
      claimed,
    );
    // A fragment with nothing drafted at all (a valid-but-empty JSON Resume, an
    // extraction that found nothing) must never surface as an empty review —
    // it fails as content the tray could not draw anything from.
    if (!hasDraftableContent(fragment)) {
      throw new ImportFailure(
        "no_extractable_content",
        false,
        "extraction produced zero draft entries",
      );
    }
    await markImportSourceDrafted(db, row.id, {
      // The write-boundary backstop (ADR-0153): drop-normalization above makes
      // this parse length-safe; a violation here is a pipeline bug surfacing
      // as an honest extraction failure.
      fragment: importFragmentWriteSchema.parse(fragment),
      resolved: {},
    });
  } catch (error) {
    const failure = toImportFailure(error);
    if (failure.transient && deps.attempt < deps.maxAttempts) {
      // Record nothing extra: the row stays `processing`, Graphile's
      // exponential backoff owns the retry schedule.
      throw failure;
    }
    await markImportSourceFailed(db, row.id, failure.code);
  }
}
