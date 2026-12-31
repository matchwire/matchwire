import { createSoftRateLimit, rateLimitAllows } from "./rate-limit-fail-open.server";
import { errorLogMessage } from "./error-log.server";
import { randomUUID } from "node:crypto";
import {
  ConnectorApiError,
  type ConnectorDeps,
  connectorTokenStore,
  freshConnectorAccessToken,
  importConnectors,
  isConnectorAuthError,
  isConnectorConfigured,
} from "@matchwire/connectors";
import {
  createOrgImportSources,
  deleteOrgImportSource,
  CompanyProfileRefusedError,
  getCompanyProfile,
  getCompanyProfileRecord,
  getDb,
  getJobPosting,
  getOrgSourceConnection,
  JobBriefProhibitedError,
  JobBriefRefusedError,
  listOrgImportSources,
  listOrgSourceConnections,
  markOrgSourceConnectionInvalid,
  type NewOrgImportSourceSpec,
  OrgImportSourceRefusedError,
  type OrganizationImportSource,
  type OrganizationSourceConnection,
  resolveOrgImportDraftEntries,
  retryOrgImportSource,
  saveCompanyProfile,
  saveJobBrief,
  updateOrgSourceConnectionTokens,
  withTransaction,
} from "@matchwire/db";
import {
  applyCompanyImportReview,
  type CompanyImportFragment,
  type CompanyImportReview,
  type CompanyImportReviewSourceInput,
  type CompanyImportSelection,
  companyImportFragmentSchema,
  computeCompanyImportReview,
  computeJobImportReview,
  CONNECTOR_SOURCE_KINDS,
  type DisclosureContext,
  type ImportConnectorProvider,
  type ImportDraftResolution,
  importConnectorProviderSchema,
  JOB_BRIEF_IMPORT_ENTRY_KEYS,
  type JobBrief,
  type JobBriefImportField,
  type JobBriefLintViolation,
  type JobImportReview,
  type JobImportReviewCurrent,
  type JobImportSourceInput,
  type JobPosting,
  IMPORT_PASTE_MAX_CHARS,
  jobImportFragmentSchema,
  jobImportQuestionEntryKey,
  pastedTextLabel,
} from "@matchwire/schema";
import { deleteFile, isStorageConfigured, StorageError, uploadFile } from "@matchwire/storage";
import { assertFetchableUrl } from "@matchwire/vc";
import type { TFunction } from "i18next";
import { z } from "zod";
import type {
  ConnectorLaneView,
  ConnectorPick,
  ImportRailSourceView,
} from "./components/import-rail";
import {
  IMPORT_DOCUMENT_MAX_BYTES,
  IMPORT_SOURCES_MAX_PER_REQUEST,
  type ImportSeat,
  importDocumentContentType,
  importDocumentExtension,
  importSeatFormats,
  type StagedImportFile,
} from "./lib/import-documents";

/**
 * The employer import tray's server tier handles URL/document
 * (.pdf/.docx/.txt/.md)/pasted-text registration for
 * both faces, the tray and review loader projections, and
 * the company face's apply/dismiss verbs. Every tray write goes through the
 * `organization-import-sources.ts` choke; the company-face apply is ONE
 * read-modify-write through the choke pair (`getCompanyProfile` →
 * the pure `applyCompanyImportReview` fold → `saveCompanyProfile`) — the
 * client sends entry keys and conflict choices ONLY, values are recomputed
 * from stored drafts, so a forged submission cannot
 * smuggle content no drafted source contains).
 *
 * The job face splits by document: POSTING material lands in the workspace's
 * client form state and persists only through the existing save button (the
 * tray is a ledger, never a second posting save path), while PRIVATE-BRIEF
 * material and open questions apply server-side through the ONE
 * `saveJobBrief` choke (`applyBriefImportEntry`), as an edit of the brief the
 * choke read under the job's row lock, consumed in the same transaction —
 * the brief page has no form of its own, and the version row records when the
 * brief changed.
 */

/** Maximum number of sources registered by one request — the staging face reads the same number. */
export const ORG_IMPORT_SOURCES_MAX_PER_REQUEST = IMPORT_SOURCES_MAX_PER_REQUEST;
/** Document size cap — the one the staging face refuses at. */
export const ORG_IMPORT_DOCUMENT_MAX_BYTES = IMPORT_DOCUMENT_MAX_BYTES;

/** Same window as the candidate tray, its own prefix; soft-skip without Redis. */
const checkOrgImportRateLimit = createSoftRateLimit({
  requests: 20,
  window: "5 m",
  prefix: "mw:rl:org-import",
});

/** Picker search budget — roomier than registration (typing is iterative). */
const checkConnectorSearchRateLimit = createSoftRateLimit({
  requests: 30,
  window: "5 m",
  prefix: "mw:rl:connector-search",
});

// --- Loader projections ------------------------------------------------------

function draftEntryCount(row: OrganizationImportSource): number {
  if (row.draft === null) return 0;
  const fragment = row.draft.fragment;
  const isCompanyFragment = "intro" in fragment || "facts" in fragment || "links" in fragment;
  if (isCompanyFragment) {
    const company = fragment as CompanyImportFragment;
    const introCount = company.intro === undefined ? 0 : 1;
    return introCount + (company.facts?.length ?? 0) + (company.links?.length ?? 0);
  }
  const job = jobImportFragmentSchema.safeParse(fragment);
  if (!job.success) return 0;
  // Whole-field drafts count one each; open questions count per item (the
  // facts/links stance on the company face).
  const fields = [
    job.data.description,
    job.data.skillsRequired,
    job.data.skillsPreferred,
    job.data.meetCriteria,
    job.data.declineCriteria,
    job.data.salaryLatitude,
    job.data.talkingPoints,
  ];
  return (
    fields.filter((field) => field !== undefined).length + (job.data.openQuestions?.length ?? 0)
  );
}

function toTraySourceView(row: OrganizationImportSource): ImportRailSourceView {
  return {
    id: row.id,
    label: row.label,
    status: row.status,
    stage: row.stage,
    error: row.error,
    draftCount: draftEntryCount(row),
    resolvedCount: row.draft === null ? 0 : Object.keys(row.draft.resolved).length,
  };
}

export interface CompanyImportTrayView {
  sources: ImportRailSourceView[];
  /** Present only when at least one unresolved draft entry stands. */
  review: CompanyImportReview | null;
  /** `queued|processing` rows exist — the client polls while true. */
  hasPending: boolean;
  storageConfigured: boolean;
}

/** Drafted company-face rows → the pure review's source inputs. */
function companyReviewInputs(
  rows: readonly OrganizationImportSource[],
): CompanyImportReviewSourceInput[] {
  const inputs: CompanyImportReviewSourceInput[] = [];
  for (const row of rows) {
    if (row.draft === null) continue;
    const fragment = companyImportFragmentSchema.safeParse(row.draft.fragment);
    if (!fragment.success) continue; // face mismatch — structurally impossible, skip defensively
    inputs.push({
      sourceId: row.id,
      label: row.label,
      fragment: fragment.data,
      resolved: row.draft.resolved,
    });
  }
  return inputs;
}

export async function loadCompanyImportTray(
  context: DisclosureContext,
): Promise<CompanyImportTrayView> {
  const rows = await listOrgImportSources(getDb(), context, { jobId: null });
  const profile = await getCompanyProfile(getDb(), context);
  const review = computeCompanyImportReview(profile, companyReviewInputs(rows));
  const hasReview = review.news.length > 0 || review.conflicts.length > 0;
  return {
    sources: rows.map(toTraySourceView),
    review: hasReview ? review : null,
    hasPending: rows.some((row) => row.status === "queued" || row.status === "processing"),
    storageConfigured: isStorageConfigured(),
  };
}

// --- Job-face tray ----------------------------------------------------------

export interface JobImportTrayView {
  sources: ImportRailSourceView[];
  /** The four-quadrant review computed against the stored posting + brief. */
  review: JobImportReview;
  hasPending: boolean;
  storageConfigured: boolean;
}

/** Drafted job-face rows → the pure review's source inputs. */
function jobReviewInputs(rows: readonly OrganizationImportSource[]): JobImportSourceInput[] {
  const inputs: JobImportSourceInput[] = [];
  for (const row of rows) {
    if (row.draft === null) continue;
    const fragment = jobImportFragmentSchema.safeParse(row.draft.fragment);
    if (!fragment.success) continue; // face mismatch — structurally impossible, skip defensively
    inputs.push({
      sourceId: row.id,
      label: row.label,
      fragment: fragment.data,
      resolved: row.draft.resolved,
    });
  }
  return inputs;
}

/**
 * The stored documents the review judges against. The posting's skill lanes
 * use the editor's own projection (`skillRequirements` split by necessity;
 * legacy flat `skills` flow into required), so "empty lane" here matches what
 * the human sees in the form.
 */
export function jobImportReviewCurrent(
  posting: JobPosting,
  brief: JobBrief | null,
): JobImportReviewCurrent {
  const lane = (necessity: "required" | "preferred") =>
    posting.skillRequirements
      ?.filter((requirement) => requirement.necessity === necessity)
      .map((requirement) => requirement.name) ?? [];
  const flatSkills = [...new Set((posting.skills ?? []).map((name) => name.trim()))].filter(
    (name) => name !== "",
  );
  return {
    posting: {
      description: posting.description,
      skillsRequired: posting.skillRequirements !== undefined ? lane("required") : flatSkills,
      skillsPreferred: lane("preferred"),
    },
    brief:
      brief === null
        ? null
        : {
            meetCriteria: brief.meetCriteria,
            declineCriteria: brief.declineCriteria,
            salaryLatitude: brief.salaryLatitude,
            talkingPoints: brief.talkingPoints,
          },
  };
}

export async function loadJobImportTray(
  context: DisclosureContext,
  jobId: string,
  current: JobImportReviewCurrent,
): Promise<JobImportTrayView> {
  const rows = await listOrgImportSources(getDb(), context, { jobId });
  return {
    sources: rows.map(toTraySourceView),
    review: computeJobImportReview(current, jobReviewInputs(rows)),
    hasPending: rows.some((row) => row.status === "queued" || row.status === "processing"),
    storageConfigured: isStorageConfigured(),
  };
}

/** The brief's consumption-verb payload (apply / exclude, one entry at a time). */
export const jobImportResolveSchema = z.strictObject({
  sourceId: z.uuid(),
  entryKey: z.string().min(1),
  resolution: z.enum(["applied", "dismissed"]),
});

/** The server-apply payload: keys ONLY — values recompute from stored drafts. */
export const jobBriefImportApplySchema = z.strictObject({
  sourceId: z.uuid(),
  entryKey: z.string().min(1),
});

export type JobBriefImportApplyOutcome =
  | { ok: true }
  | { invalid: true }
  | { closed: true }
  | { prohibited: readonly JobBriefLintViolation[] };

/** The contract's reject mapped, never re-validated here (the job-tell stance). */
function isZodError(error: unknown): boolean {
  return error !== null && typeof error === "object" && (error as Error).name === "ZodError";
}

/** Thrown out of the save's `edit` to leave the transaction with nothing written. */
class BriefImportApplyStop extends Error {
  constructor(readonly outcome: { ok: true } | { invalid: true }) {
    super("brief import apply stopped before writing");
  }
}

/** Whether `entryKey` names decision material or an open question this drafted source carries. */
function isBriefEntryOfSource(source: JobImportSourceInput, entryKey: string): boolean {
  const fields = Object.keys(JOB_BRIEF_IMPORT_ENTRY_KEYS) as JobBriefImportField[];
  return (
    fields.some(
      (field) =>
        JOB_BRIEF_IMPORT_ENTRY_KEYS[field] === entryKey && source.fragment[field] !== undefined,
    ) ||
    (source.fragment.openQuestions ?? []).some(
      (text) => jobImportQuestionEntryKey(text) === entryKey,
    )
  );
}

/**
 * Server-side apply for decision material and unresolved entries, in ONE transaction: the
 * `saveJobBrief` choke takes the job's row lock and hands over the brief it
 * read under it; under that lock the review is recomputed from the STORED
 * drafts and their consumption ledger (a forged submission cannot smuggle
 * content no drafted source contains), the entry fills an empty field or is
 * appended after a blank line to what the lock showed, the choke saves (the
 * version advances with a new version row, and its prohibited-criteria gate judges
 * the merged document, ADR-0146), and the entry is consumed before the
 * transaction commits. Nothing read before the lock is written, so an apply
 * or a save that committed a moment earlier is kept; the save and the
 * consumption commit together or not at all. An open question lands on
 * `meetCriteria` prefixed as an interview confirmation.
 *
 * An entry another apply already consumed answers ok and writes nothing —
 * the text the person asked for is in the brief. Refusals write nothing and
 * consume nothing.
 */
export async function applyBriefImportEntry(
  context: DisclosureContext,
  viewerPersonId: string,
  jobId: string,
  input: { sourceId: string; entryKey: string },
  questionPrefix: string,
): Promise<JobBriefImportApplyOutcome> {
  const record = await getJobPosting(
    getDb(),
    context,
    { side: "staff", personId: viewerPersonId },
    jobId,
  );
  if (record === null) return { invalid: true }; // invisible = missing, no existence oracle

  try {
    await withTransaction(getDb(), async (tx) => {
      await saveJobBrief(tx, context, {
        jobId,
        edit: async (brief) => {
          const sources = jobReviewInputs(await listOrgImportSources(tx, context, { jobId }));
          const source = sources.find((entry) => entry.sourceId === input.sourceId);
          if (
            source?.resolved?.[input.entryKey] === "applied" &&
            isBriefEntryOfSource(source, input.entryKey)
          ) {
            throw new BriefImportApplyStop({ ok: true });
          }
          const review = computeJobImportReview(
            jobImportReviewCurrent(record.posting, brief),
            sources,
          );
          const material = review.briefMaterials.find(
            (entry) => entry.entryKey === input.entryKey && entry.sourceId === input.sourceId,
          );
          const question = review.openQuestions.find(
            (entry) => entry.entryKey === input.entryKey && entry.sourceId === input.sourceId,
          );
          if (material === undefined && question === undefined) {
            throw new BriefImportApplyStop({ invalid: true });
          }
          const field = material?.field ?? "meetCriteria";
          const entryValue =
            material?.value ?? `${questionPrefix}${(question as { text: string }).text}`;
          const currentValue = brief[field];
          const nextValue =
            currentValue === null || currentValue.trim() === ""
              ? entryValue
              : `${currentValue}\n\n${entryValue}`;
          return { ...brief, [field]: nextValue };
        },
      });
      // Job row first, source row second — the order every apply takes; the
      // verbs that lock a source row alone never wait on a job row.
      await resolveOrgImportDraftEntries(tx, context, {
        jobId,
        sourceId: input.sourceId,
        entries: { [input.entryKey]: "applied" },
      });
    });
  } catch (error) {
    if (error instanceof BriefImportApplyStop) return error.outcome;
    // The save-time legal gate (ADR-0146) on the MERGED document (the value
    // under the lock + candidate): zero writes, and the entry is NOT
    // consumed — it stays in the tray so the human excludes it deliberately.
    if (error instanceof JobBriefProhibitedError) {
      return { prohibited: error.violations };
    }
    if (error instanceof JobBriefRefusedError) {
      return error.reason === "job_closed" ? { closed: true } : { invalid: true };
    }
    // The contract's reject (e.g. an append past the field ceiling) — zero writes.
    if (isZodError(error)) return { invalid: true };
    // The source row left between the read and its consumption: nothing committed.
    if (error instanceof OrgImportSourceRefusedError) return { invalid: true };
    throw error;
  }
  return { ok: true };
}

/**
 * Consume one job-face draft entry in the tray ledger, independently of the
 * posting save. A row deleted mid-review loses only its bookkeeping.
 */
export async function resolveJobImportEntry(
  context: DisclosureContext,
  jobId: string,
  input: { sourceId: string; entryKey: string; resolution: ImportDraftResolution },
): Promise<void> {
  try {
    await resolveOrgImportDraftEntries(getDb(), context, {
      jobId,
      sourceId: input.sourceId,
      entries: { [input.entryKey]: input.resolution },
    });
  } catch (error) {
    if (!(error instanceof OrgImportSourceRefusedError)) throw error;
  }
}

// --- Registration (both faces) ------------------------------------------------

// --- Connector lane (ADR-0148) ----------------------------------------------

/**
 * The rail's connector lanes: configured providers only (env-unset providers
 * simply do not exist to this surface), each carrying its token-free
 * connected/invalid state.
 */
export async function loadConnectorLanes(context: DisclosureContext): Promise<ConnectorLaneView[]> {
  const providers = importConnectorProviderSchema.options.filter(isConnectorConfigured);
  if (providers.length === 0) return [];
  const connections = await listOrgSourceConnections(getDb(), context);
  return providers.map((provider) => {
    const connection = connections.find((entry) => entry.provider === provider);
    return {
      provider,
      connected: connection !== undefined && !connection.invalid,
      invalid: connection?.invalid ?? false,
    };
  });
}

/** One staged pick as the rail submits it (a JSON-encoded `connector` field). */
const connectorPickSchema = z.strictObject({
  provider: importConnectorProviderSchema,
  ref: z.string().min(1),
  label: z.string().min(1),
});

/** Parse the rail's `connector` form entries; null = a forged/garbled submission (400). */
export function parseConnectorPickEntries(values: FormDataEntryValue[]): ConnectorPick[] | null {
  const picks: ConnectorPick[] = [];
  for (const value of values) {
    if (typeof value !== "string") return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      return null;
    }
    const pick = connectorPickSchema.safeParse(parsed);
    if (!pick.success) return null;
    picks.push(pick.data);
  }
  return picks;
}

export type SearchConnectorSourcesResult =
  | { ok: true; results: Array<{ ref: string; label: string }> }
  | { ok: false; error: "not_connected" | "unauthorized" | "rate_limited" | "search_failed" };

export interface ConnectorSearchDeps extends ConnectorDeps {
  /** The limiter seam tests inject; production uses the module's Upstash-backed limiter. */
  rateLimiter?: { limit(key: string): Promise<{ success: boolean }> };
}

/**
 * The picker's search: connection required (the server is the true gate),
 * its own rate budget, provider search API, `{ref, label}` only — results
 * are NEVER persisted (no uncapped list read grows out of a type-ahead).
 */
export async function searchConnectorSources(
  context: DisclosureContext,
  personId: string,
  input: { provider: ImportConnectorProvider; query: string },
  deps: ConnectorSearchDeps = {},
): Promise<SearchConnectorSourcesResult> {
  if (!isConnectorConfigured(input.provider)) return { ok: false, error: "not_connected" };
  const connection = await getOrgSourceConnection(getDb(), context, input.provider);
  const hasNoLiveConnection = connection === null || connection.invalidAt !== null;
  if (hasNoLiveConnection) {
    return { ok: false, error: "not_connected" };
  }
  const searchKey = `${context.organizationId}:${personId}`;
  const allowed =
    deps.rateLimiter === undefined
      ? await checkConnectorSearchRateLimit(searchKey)
      : await rateLimitAllows(deps.rateLimiter, searchKey);
  if (!allowed) return { ok: false, error: "rate_limited" };
  const store = connectorTokenStore({
    persist: (grant, tokens) =>
      updateOrgSourceConnectionTokens(getDb(), context, input.provider, grant, tokens),
    mark: (grant) => markOrgSourceConnectionInvalid(getDb(), context, input.provider, grant),
  });
  let accessToken: string | null;
  try {
    accessToken = await freshConnectorAccessToken(connection, store, deps);
  } catch (error) {
    warnSearchFailure("refresh", input.provider, error);
    return { ok: false, error: "search_failed" };
  }
  if (accessToken === null) {
    // Dead grant (marked), or disconnected while the refresh was out — the
    // latter answers as a search that started with no connection.
    const stillConnected =
      (await getOrgSourceConnection(getDb(), context, input.provider)) !== null;
    return { ok: false, error: stillConnected ? "unauthorized" : "not_connected" };
  }
  const runSearch = (token: string) =>
    importConnectors[input.provider].search(
      { accessToken: token, query: input.query },
      { fetchImpl: deps.fetchImpl },
    );
  try {
    return { ok: true, results: await runSearch(accessToken) };
  } catch (error) {
    if (!isConnectorAuthError(error)) return { ok: false, error: "search_failed" };
    // One forced refresh: a revoked-but-unexpired token must not leave the
    // card claiming connected forever.
    // The grant the terminal refusal is about: the one the first search ran
    // on, or the re-read one once its own refreshed token was refused too.
    let terminalStatus = error.status;
    let refused: OrganizationSourceConnection = connection;
    const fresh = await getOrgSourceConnection(getDb(), context, input.provider);
    if (fresh !== null && fresh.invalidAt === null) {
      let retried: string | null = null;
      try {
        retried = await freshConnectorAccessToken(
          fresh,
          store,
          { fetchImpl: deps.fetchImpl },
          { force: true },
        );
      } catch (refreshError) {
        warnSearchFailure("forced-refresh", input.provider, refreshError);
        // The token ENDPOINT refused (client misconfig/outage) — an auth
        // failure for this search, but no verdict on the grant: do not mark.
        // Anything else (the refreshed token's save, the network) is a
        // failed search, never a reason to send the person to reconnect.
        return {
          ok: false,
          error: refreshError instanceof ConnectorApiError ? "unauthorized" : "search_failed",
        };
      }
      if (retried !== null) {
        try {
          return { ok: true, results: await runSearch(retried) };
        } catch (secondError) {
          if (!isConnectorAuthError(secondError)) return { ok: false, error: "search_failed" };
          terminalStatus = secondError.status;
          refused = fresh;
        }
      }
    }
    // Mark the connection ONLY on 401 — evidence the grant itself is dead
    // (a 403 is per-resource: permissions, quotas — the grant provably
    // lives, and invalidating it would take every lane down with it).
    if (terminalStatus === 401) await store.markInvalid(refused);
    return { ok: false, error: "unauthorized" };
  }
}

/** One line per caught refresh failure: the stage and the error's closed sentence (ADR-0247). */
function warnSearchFailure(
  stage: "refresh" | "forced-refresh",
  provider: ImportConnectorProvider,
  error: unknown,
): void {
  console.warn(`connector-search: ${stage} failed (${provider})`, errorLogMessage(error));
}

/** The search failure → catalog message + HTTP status (shared by both job routes). */
export function connectorSearchFailure(
  t: TFunction,
  result: Extract<SearchConnectorSourcesResult, { ok: false }>,
): { message: string; status: number } {
  return {
    message: t(`import:connector.searchError.${result.error}`),
    status: result.error === "rate_limited" ? 429 : result.error === "search_failed" ? 400 : 409,
  };
}

/** The route-facing form arm; null = a garbled submission (the routes' 400). */
export async function searchConnectorSourcesFromForm(
  context: DisclosureContext,
  personId: string,
  form: FormData,
  deps: ConnectorSearchDeps = {},
): Promise<SearchConnectorSourcesResult | null> {
  const provider = importConnectorProviderSchema.safeParse(form.get("provider"));
  const query = String(form.get("query") ?? "").trim();
  if (!provider.success || query === "") return null;
  return await searchConnectorSources(context, personId, { provider: provider.data, query }, deps);
}

export type RegisterOrgImportsResult =
  | { ok: true; registered: number }
  | { ok: false; error: "empty" | "too_many" | "rate_limited" | "blank_paste" | "paste_too_long" }
  | { ok: false; error: "invalid_url"; url: string }
  | { ok: false; error: "connector_not_connected"; provider: ImportConnectorProvider }
  | { ok: false; error: "empty_file" | "file_too_large" | "unsupported_file"; name: string };

export interface RegisterOrgImportsInput {
  /**
   * null = the company face; a job id = that job's face. A factory defers
   * the job's creation until every validation has passed — /jobs/new
   * creates its placeholder draft only for a submission that will actually
   * register, so a validation failure leaves zero orphan drafts. Deferring
   * inside the choke point rather than exporting the
   * validation half for callers to run first) keeps validation single-shot:
   * a pre-validate + re-validate split would consume two rate-limit tokens
   * and could still strand a draft at the limit boundary.
   */
  jobId: string | null | (() => Promise<string>);
  urls: string[];
  /** Staged documents (.pdf/.docx/.txt/.md), the only employer file kind. */
  files: StagedImportFile[];
  /**
   * Files the submission carried past the batch count: the body reader keeps
   * none of them, only their number, and they count toward the batch.
   */
  filesBeyondBatch?: number;
  /** Staged pasted texts — always registrable, storage or not. */
  pastes?: string[];
  /** Staged connector picks — the server re-validates the live connection (ADR-0148). */
  connectors?: ConnectorPick[];
}

/** The key prefix of every document that this organization's staff upload. */
const orgImportFolder = (organizationId: string): string => `imports/org/${organizationId}/`;

export interface RegisterOrgImportsDeps {
  upload?: typeof uploadFile;
  storageConfigured?: () => boolean;
}

/**
 * Validate everything first, THEN write: one bad URL / file / paste fails the
 * whole submission with zero rows — and, when `jobId` is a deferred factory,
 * zero created drafts. URLs pass the same SSRF guard the worker
 * re-applies at fetch time; documents require storage (without it the org
 * faces draw no file seat — this answers a page that did not ask) and upload
 * under the org key space `imports/org/<organization>/…`, disjoint from person
 * keys. Pastes need neither network nor storage — blank-only and over-ceiling
 * texts refuse instead of silently trimming to nothing or truncating.
 */
export async function registerOrgImports(
  context: DisclosureContext,
  personId: string,
  input: RegisterOrgImportsInput,
  deps: RegisterOrgImportsDeps = {},
): Promise<RegisterOrgImportsResult> {
  const storageConfigured = deps.storageConfigured ?? isStorageConfigured;
  const pastes = input.pastes ?? [];
  const connectors = input.connectors ?? [];
  const total =
    input.urls.length +
    input.files.length +
    (input.filesBeyondBatch ?? 0) +
    pastes.length +
    connectors.length;
  if (total === 0) return { ok: false, error: "empty" };
  if (total > ORG_IMPORT_SOURCES_MAX_PER_REQUEST) return { ok: false, error: "too_many" };
  if (!(await checkOrgImportRateLimit(`${context.organizationId}:${personId}`))) {
    return { ok: false, error: "rate_limited" };
  }

  const specs: NewOrgImportSourceSpec[] = [];
  for (const url of input.urls) {
    try {
      assertFetchableUrl(url);
    } catch {
      return { ok: false, error: "invalid_url", url };
    }
    specs.push({ kind: "url", ref: url, label: url });
  }

  for (const paste of pastes) {
    // The multipart transport CRLF-normalizes textarea values; store the
    // canonical form so the row never carries a transport artifact.
    const content = paste.replace(/\r\n/g, "\n").trim();
    if (content === "") return { ok: false, error: "blank_paste" };
    if (content.length > IMPORT_PASTE_MAX_CHARS) return { ok: false, error: "paste_too_long" };
    specs.push({ kind: "pasted_text", ref: "", label: pastedTextLabel(content), content });
  }

  // Connector picks: the SERVER re-validates the live connection per provider
  // (a stale rail or forged POST never registers an unfetchable row) and maps
  // provider → row kind; the pick's label rides as the source attribution.
  const pickedProviders = [...new Set(connectors.map((pick) => pick.provider))];
  for (const provider of pickedProviders) {
    if (!isConnectorConfigured(provider)) {
      return { ok: false, error: "connector_not_connected", provider };
    }
    const connection = await getOrgSourceConnection(getDb(), context, provider);
    const hasNoLiveConnection = connection === null || connection.invalidAt !== null;
    if (hasNoLiveConnection) {
      return { ok: false, error: "connector_not_connected", provider };
    }
  }
  for (const pick of connectors) {
    specs.push({ kind: CONNECTOR_SOURCE_KINDS[pick.provider], ref: pick.ref, label: pick.label });
  }

  const useStorage = storageConfigured();
  for (const file of input.files) {
    // Format, then a file that counts no bytes, then storage, then the
    // ceiling — the order the candidate's registration judges in, so an empty
    // file is refused as empty with object storage or without.
    if (importDocumentExtension(file.name) === null) {
      return { ok: false, error: "unsupported_file", name: file.name };
    }
    if (file.size === 0) {
      return { ok: false, error: "empty_file", name: file.name };
    }
    if (!useStorage) {
      return { ok: false, error: "unsupported_file", name: file.name };
    }
    if (file.size > ORG_IMPORT_DOCUMENT_MAX_BYTES) {
      return { ok: false, error: "file_too_large", name: file.name };
    }
  }

  // All inputs validated, on names and counted sizes alone — no file has
  // been read. Now the only remaining side effects. The deferred job draft
  // comes first: a failed upload then leaves a draft whose tray can
  // re-register, never an upload keyed to a job that was never created. Each
  // file is read, stored and let go before the next is read.
  const jobId = typeof input.jobId === "function" ? await input.jobId() : input.jobId;
  for (const file of input.files) {
    const bytes = await file.read();
    // A reader that hands over nothing, or more than it counted, stores nothing.
    if (bytes.byteLength === 0) {
      throw new Error("register-imports: a staged file is empty against its counted size");
    }
    if (bytes.byteLength > ORG_IMPORT_DOCUMENT_MAX_BYTES) {
      throw new Error("register-imports: a staged file is larger than its counted size");
    }
    // Key hygiene: the display name is user-controlled — only its basename
    // (path separators stripped) enters the organization-scoped key; the UUID
    // prefix keeps same-named uploads from clobbering each other. The
    // fallback keeps the real extension: the worker dispatches extraction on it.
    const safeName =
      file.name
        .split(/[/\\]/)
        .pop()
        ?.replace(/[^\w.-]/g, "_") || `document${importDocumentExtension(file.name) ?? ".pdf"}`;
    const key = `${orgImportFolder(context.organizationId)}${randomUUID()}-${safeName}`;
    const uploaded = await (deps.upload ?? uploadFile)(
      key,
      bytes,
      importDocumentContentType(file.name),
      "organization_import_sources.ref",
    );
    specs.push({ kind: "file_document", ref: uploaded.key, label: file.name });
  }

  const rows = await createOrgImportSources(getDb(), context, {
    jobId,
    sources: specs,
  });
  return { ok: true, registered: rows.length };
}

/** What an org registration takes as a file: documents, never JSON Resume. */
const ORG_IMPORT_SEAT: ImportSeat = { acceptJson: false, storageConfigured: true };

/** The registration failure → catalog message (shared employer copy, `import` ns). */
export function registerOrgImportErrorLabel(
  t: TFunction,
  result: RegisterOrgImportsResult,
): string {
  if (result.ok) return "";
  if (result.error === "invalid_url") {
    return t("import:formError.invalid_url", { url: result.url });
  }
  if (result.error === "unsupported_file") {
    return t("import:formError.unsupported_file", {
      formats: importSeatFormats(ORG_IMPORT_SEAT),
      name: result.name,
    });
  }
  if (result.error === "empty_file" || result.error === "file_too_large") {
    return t(`import:formError.${result.error}`, { name: result.name });
  }
  return t(`import:formError.${result.error}`);
}

export interface RemoveOrgImportSourceDeps {
  deleteObject?: (key: string) => Promise<void>;
  storageConfigured?: () => boolean;
}

/**
 * Row-delete control — idempotent and face-scoped. The row goes first, then the
 * stored file of the row that was deleted: the database decides which row this
 * request may remove before any file goes, and no row is left that names a
 * missing file. The removal is done once the row is gone. A file whose delete
 * fails stays unnamed, and the worker's nightly `storage:sweep_unnamed_files`
 * deletes it.
 *
 * No other row can name the same file, because each upload gets a key of its
 * own and nothing copies a tray row. A feature that copies one must give the
 * copy a file of its own.
 */
export async function removeOrgImportSource(
  context: DisclosureContext,
  input: { jobId: string | null; sourceId: string },
  deps: RemoveOrgImportSourceDeps = {},
): Promise<void> {
  const deleted = await deleteOrgImportSource(getDb(), context, input);
  // Only an uploaded document's `ref` is a key that the server wrote. A Drive or
  // Notion row holds an id from the browser, which can be spelled like any key.
  const namesOwnStoredFile =
    deleted?.kind === "file_document" &&
    deleted.ref.startsWith(orgImportFolder(context.organizationId));
  if (!namesOwnStoredFile) return;
  if (!(deps.storageConfigured ?? isStorageConfigured)()) return;
  try {
    await (deps.deleteObject ?? deleteFile)(deleted.ref);
  } catch (error) {
    // The closed word alone: a key holds the organization's id and a file name.
    const word = error instanceof StorageError ? error.word : "unknown";
    console.warn(`org-import: stored file delete failed (${word}); the nightly run deletes it`);
  }
}

/**
 * Row-retry control — re-queues one failed row of this face. False when the
 * choke refused (not failed, another face, another organization, or
 * missing): the route answers the same 400 for every refusal, so a forged id
 * learns nothing (the candidate `/profile` posture).
 */
export async function retryFailedOrgImportSource(
  context: DisclosureContext,
  input: { jobId: string | null; sourceId: string },
): Promise<boolean> {
  return (await retryOrgImportSource(getDb(), context, input)) !== null;
}

// --- Company-face review apply / dismiss ------------------------------------

/** Forged shapes return 400 at the route: keys and choices only, never values. */
export const companyImportSelectionsSchema = z
  .array(
    z.strictObject({
      entryKey: z.string().min(1),
      take: z.enum(["current", "draft"]).optional(),
    }),
  )
  .min(1)
  .max(100);

export const orgImportDismissItemsSchema = z
  .array(
    z.strictObject({
      sourceId: z.uuid(),
      entryKeys: z.array(z.string().min(1)).min(1).max(100),
    }),
  )
  .min(1)
  .max(50);

export type CompanyImportApplyOutcome =
  | { ok: true; applied: number }
  | { invalid: true }
  /** The document's version moved since the page read it — nothing applied, nothing consumed. */
  | { conflict: true };

/** entryKey → owning sourceId over one review (news + conflicts). */
function sourceOfEntry(review: CompanyImportReview): Map<string, string> {
  const map = new Map<string, string>();
  for (const entry of review.news) map.set(entry.entryKey, entry.sourceId);
  for (const entry of review.conflicts) map.set(entry.entryKey, entry.sourceId);
  return map;
}

async function resolveEntries(
  context: DisclosureContext,
  bySource: Map<string, Record<string, ImportDraftResolution>>,
): Promise<void> {
  for (const [sourceId, entries] of bySource) {
    try {
      await resolveOrgImportDraftEntries(getDb(), context, { jobId: null, sourceId, entries });
    } catch (error) {
      // A row deleted mid-review loses only its bookkeeping, never the save.
      if (!(error instanceof OrgImportSourceRefusedError)) throw error;
    }
  }
}

function firstSelectionPerEntryKey(rawSelections: readonly CompanyImportSelection[]) {
  const byKey = new Map<string, CompanyImportSelection>();
  for (const selection of rawSelections) {
    if (!byKey.has(selection.entryKey)) byKey.set(selection.entryKey, selection);
  }
  const selections = [...byKey.values()];
  return selections;
}

/**
 * Apply review outcomes: recompute the review from STORED drafts, fold the selections through the pure
 * `applyCompanyImportReview` (conflicts default to the current value — a no-choice apply writes the identical
 * document), save once through `saveCompanyProfile` under the version the page read (a moved version is
 * `conflict`: nothing applied, nothing consumed — the review the person judged was computed against a
 * document that no longer exists), then consume every touched entry.
 */
export async function applyCompanyImportEntries(
  context: DisclosureContext,
  rawSelections: readonly CompanyImportSelection[],
  expectedVersion: number,
): Promise<CompanyImportApplyOutcome> {
  // One selection per entry key (first wins) — a duplicated key in the
  // submission must not append the same fact/link twice.
  const selections = firstSelectionPerEntryKey(rawSelections);
  if (selections.length === 0) return { invalid: true };
  const rows = await listOrgImportSources(getDb(), context, { jobId: null });
  const record = await getCompanyProfileRecord(getDb(), context);
  if ((record?.version ?? 0) !== expectedVersion) return { conflict: true };
  const profile = record?.profile ?? null;
  const review = computeCompanyImportReview(profile, companyReviewInputs(rows));
  const owners = sourceOfEntry(review);
  if (!selections.every((selection) => owners.has(selection.entryKey))) {
    return { invalid: true };
  }

  const next = applyCompanyImportReview(profile, review, selections);
  try {
    await saveCompanyProfile(getDb(), context, { profile: next, expectedVersion });
  } catch (error) {
    if (error instanceof CompanyProfileRefusedError) return { conflict: true };
    throw error;
  }

  const bySource = new Map<string, Record<string, ImportDraftResolution>>();
  for (const selection of selections) {
    const sourceId = owners.get(selection.entryKey) as string;
    const entries = bySource.get(sourceId) ?? {};
    entries[selection.entryKey] = "applied";
    bySource.set(sourceId, entries);
  }
  await resolveEntries(context, bySource);
  return { ok: true, applied: selections.length };
}

/** Exclude entries — consumption only; the document is untouched by construction. */
export async function dismissCompanyImportEntries(
  context: DisclosureContext,
  items: ReadonlyArray<{ sourceId: string; entryKeys: string[] }>,
): Promise<void> {
  const bySource = new Map<string, Record<string, ImportDraftResolution>>(
    items
      .filter((item) => item.entryKeys.length !== 0)
      .map((item) => [
        item.sourceId,
        Object.fromEntries(item.entryKeys.map((key) => [key, "dismissed" as const])),
      ]),
  );
  await resolveEntries(context, bySource);
}

/** An edited-and-applied entry arrived through a normal form — record consumption only. */
export async function resolveAppliedCompanyImportEntry(
  context: DisclosureContext,
  sourceId: string,
  entryKey: string,
): Promise<void> {
  await resolveEntries(context, new Map([[sourceId, { [entryKey]: "applied" as const }]]));
}
