import { modelFor } from "@matchwire/agent";
import {
  ConnectorApiError,
  type ConnectorDeps,
  ConnectorContentTooLargeError,
  type ConnectorGrant,
  connectorTokenStore,
  fetchGoogleDriveFileContent,
  fetchNotionPageText,
  freshConnectorAccessToken,
  isConnectorAuthError,
} from "@matchwire/connectors";
import {
  type AnyDb,
  ConnectionWriteError,
  getOrgImportSourceForProcessing,
  getOrgSourceConnection,
  markOrgImportSourceDrafted,
  markOrgImportSourceFailed,
  markOrgImportSourceProcessing,
  markOrgImportSourceStage,
  markOrgSourceConnectionInvalid,
  type OrganizationImportSource,
  updateOrgSourceConnectionTokens,
} from "@matchwire/db";
import { telemetrySettings } from "@matchwire/observability";
import { extractCompanyImportPrompt, extractJobImportPrompt } from "@matchwire/prompts";
import {
  type CompanyImportFragment,
  companyImportFragmentSchema,
  type DisclosureContext,
  type EmployerImportFragment,
  type ImportConnectorProvider,
  type JobImportFragment,
  jobImportFragmentSchema,
  type ProcessOrgImportSourcePayload,
} from "@matchwire/schema";
import { getFileBytes } from "@matchwire/storage";
import { generateText } from "ai";
import type { ZodType } from "zod";
import {
  EXTRACT_LENGTH_RETRY_SYSTEM,
  extractableText,
  extractDocumentBytesText,
  extractStoredDocumentText,
  fetchThrew,
  fetchUrlText,
  IMPORT_EXTRACT_TEXT_MAX,
  IMPORT_STRUCTURING_LANE,
  ImportFailure,
  type ImportFetchFn,
  isTransientStatus,
  normalizeUrlFields,
  parseModelAnswerJson,
  toImportFailure,
} from "./import-source-shared";
import { spendLlmAttempt } from "./llm-spend";
import {
  dropOrgOverLimitFields,
  type OrgImportFace,
  orgImportLengthViolations,
  sanitizeOrgImportRecord,
} from "./org-import-sanitizers";

/**
 * The `org_import:process_source` task body grows one employer tray row's draft fragment. Every DB read/write
 * goes through the `organization-import-sources.ts` choke points; this module owns only read → fetch/extract →
 * structure → store. The face is the ROW's (`job_id` null = company, non-null = job) — each face has its own
 * prompt and parses the answer with its own strict schema, so a fragment can never stand on the wrong face.
 *
 * Zero automatic confirmation is structural here: the write targets are the `organization_import_sources`
 * row itself plus the connection row's token/invalid columns (ADR-0148 refresh bookkeeping) —
 * `organization_profiles` and `jobs` have no write path from this module (the choke-write sweep
 * proves it), so a worker run can never change a confirmed value.
 *
 * Outcome contract, retry discipline, and failure vocabulary are shared via `import-source-shared.ts`. The
 * employer vocabulary supports `url`, `file_document` (PDF / Word / plain text), `pasted_text` (body
 * in-row — the one kind with neither fetch nor storage), and the connector kinds `google_drive_file` /
 * `notion_page` (ADR-0148 — fetched straight from the provider with the organization's connection, never
 * staged in object storage; the connection row's token/invalid columns are this module's only OTHER write).
 *
 * Extraction is `generateText` + fenced-JSON parse + the Zod contract, NOT `generateObject` because Anthropic's
 * strict tool grammar caps optional parameters — the boundary parse is the real validator either way).
 */

/** One optional knob on the structuring seams: the single stricter re-run (ADR-0153). */
interface ExtractOrgFragmentOptions {
  /** True on the one re-extraction after an over-ceiling first answer. */
  lengthRetry?: boolean;
}

/** Injectable seams + the Graphile attempt counters (helpers.job). */
export interface ProcessOrgImportSourceDeps {
  /** Current attempt number (1-based) — `helpers.job.attempts`. */
  attempt: number;
  /** The job's retry budget — `helpers.job.max_attempts`. */
  maxAttempts: number;
  /** URL fetch seam; omitted, `fetchUrlText` uses `guardedFetch`, which checks the resolved addresses. */
  fetchImpl?: ImportFetchFn;
  /** Provider HTTP seam for connector rows (`@matchwire/connectors`, pinned hosts). */
  connectorFetchImpl?: ConnectorDeps["fetchImpl"];
  /** Binary storage read seam for PDFs (defaults to `getFileBytes`). */
  readFileBytes?: (key: string) => Promise<Uint8Array>;
  /** Company-face LLM structuring seam (defaults to `modelFor("fast")` + `generateText`). */
  extractCompanyFragment?: (
    text: string,
    source: { label: string },
    options?: ExtractOrgFragmentOptions,
  ) => Promise<CompanyImportFragment>;
  /** Job-face LLM structuring seam (defaults to `modelFor("fast")` + `generateText`). */
  extractJobFragment?: (
    text: string,
    source: { label: string },
    options?: ExtractOrgFragmentOptions,
  ) => Promise<JobImportFragment>;
  /** The ledger clock, read right before each model call (defaults to the wall clock). */
  now?: () => Date;
}

function isNonBlankString(field: unknown) {
  return typeof field === "string" && field.trim() !== "";
}

/** Drop empty strings/arrays and blank entries before the strict boundary
 * parse — a benign "nothing found" answer must not fail the contract. */
function pruneAnswer(raw: unknown): Record<string, unknown> {
  const isNonRecord = raw === null || typeof raw !== "object" || Array.isArray(raw);
  if (isNonRecord) return {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === "string") {
      if (value.trim() !== "") out[key] = value.trim();
      continue;
    }
    if (!Array.isArray(value)) continue;
    const entries = value.filter((entry) => {
      if (typeof entry === "string") return entry.trim() !== "";
      if (entry === null || typeof entry !== "object") return false;
      return Object.values(entry as Record<string, unknown>).every((field) =>
        isNonBlankString(field),
      );
    });
    const cleaned = entries.map((entry) =>
      typeof entry === "string"
        ? entry.trim()
        : Object.fromEntries(
            Object.entries(entry as Record<string, string>).map(([k, v]) => [k, v.trim()]),
          ),
    );
    if (cleaned.length > 0) out[key] = cleaned;
  }
  return out;
}

/**
 * Pre-boundary shaping of one model answer: fenced-JSON extraction,
 * empty-value pruning, then URL repair — company pages print scheme-less
 * addresses ("twitter.com/acme") the model echoes into `links[].url`, which
 * `z.url()` rejects. An unrepairable url drops its whole link entry
 * (`links[].url` is required, `links` is `min(1)`, so the key goes with the
 * last entry) instead of failing the whole fragment. Deliberately NOT the
 * strict parse: the sanitizer pipeline must see the shaped record first —
 * over-ceiling strings arbitrate the one length retry (ADR-0153), and a
 * strict parse here would classify them as `extraction_failed` instead.
 */
function prepareOrgExtractedAnswer(answer: string): unknown {
  const parsed = parseModelAnswerJson(answer);
  return normalizeUrlFields(pruneAnswer(parsed), "strip-entry");
}

/** The full pure parse (shaping + strict boundary parse) — the shape the pure tests pin. */
export function parseOrgExtractedAnswer<T>(schema: ZodType<T>, answer: string): T {
  return schema.parse(prepareOrgExtractedAnswer(answer));
}

function defaultExtractor<T>(
  system: string,
  functionId: string,
): (text: string, source: { label: string }, options?: ExtractOrgFragmentOptions) => Promise<T> {
  return async (text, source, options) => {
    const { text: answer } = await generateText({
      model: modelFor("fast"),
      system: options?.lengthRetry === true ? `${system} ${EXTRACT_LENGTH_RETRY_SYSTEM}` : system,
      prompt: text.slice(0, IMPORT_EXTRACT_TEXT_MAX),
      abortSignal: AbortSignal.timeout(120_000),
      experimental_telemetry: telemetrySettings(functionId, { sourceLabel: source.label }),
    });
    // The strict parse runs in structureOrgFragment, after the sanitizers.
    return prepareOrgExtractedAnswer(answer) as T;
  };
}

/**
 * Sanitize headings, skill lists and array sizes before checking the four brief
 * fields against the legal lexicon. Apply length limits last. Retry once with
 * stricter instructions, then drop only the fields still over the limit. Truncation
 * could alter a condition. Log the field and reason without the text or matched
 * expression. Count each attempt outside the extractor so injected and production
 * extractors share the same checks and accounting (ADR-0146, ADR-0153, ADR-0199).
 */
async function structureOrgFragment<T>(
  db: AnyDb,
  clock: ProcessOrgImportSourceDeps["now"],
  face: OrgImportFace,
  schema: ZodType<T>,
  extract: (
    text: string,
    source: { label: string },
    options?: ExtractOrgFragmentOptions,
  ) => Promise<unknown>,
  text: string,
  source: { label: string },
): Promise<T> {
  const spend = (call: () => Promise<unknown>) =>
    spendLlmAttempt(db, { lane: IMPORT_STRUCTURING_LANE, now: clock?.() ?? new Date() }, call);
  let { record, drops } = sanitizeOrgImportRecord(face, await spend(() => extract(text, source)));
  if (orgImportLengthViolations(face, record).length > 0) {
    ({ record, drops } = sanitizeOrgImportRecord(
      face,
      await spend(() => extract(text, source, { lengthRetry: true })),
    ));
    const remaining = dropOrgOverLimitFields(face, record);
    record = remaining.record;
    drops = [...drops, ...remaining.drops];
  }
  for (const drop of drops) {
    console.info(`org-import: dropped ${drop.field} (${drop.reason})`);
  }
  return schema.parse(record);
}

function orgConnectionTokenStore(
  db: AnyDb,
  context: DisclosureContext,
  provider: ImportConnectorProvider,
) {
  return connectorTokenStore({
    persist: (grant, tokens) =>
      updateOrgSourceConnectionTokens(db, context, provider, grant, tokens),
    mark: (grant) => markOrgSourceConnectionInvalid(db, context, provider, grant),
  });
}

/**
 * A usable access token for the row's provider, or an `ImportFailure` when
 * the organization has no live connection (ADR-0148). The choke's FOR
 * UPDATE puts the token writes in sequence, but two runs can still refresh at
 * the same time; a dead grant marks the connection invalid so the UI offers
 * reconnection instead of failing silently. No live connection and a dead
 * grant are both permanent for this row.
 */
async function connectorAccessToken(
  db: AnyDb,
  context: DisclosureContext,
  provider: ImportConnectorProvider,
  deps: ProcessOrgImportSourceDeps,
): Promise<{ token: string; grant: ConnectorGrant }> {
  const connection = await getOrgSourceConnection(db, context, provider);
  const hasNoLiveConnection = connection === null || connection.invalidAt !== null;
  if (hasNoLiveConnection) {
    throw new ImportFailure(
      "connector_unauthorized",
      false,
      `no live ${provider} connection for this organization`,
    );
  }
  const token = await freshConnectorAccessToken(
    connection,
    orgConnectionTokenStore(db, context, provider),
    {
      fetchImpl: deps.connectorFetchImpl,
    },
  );
  if (token === null) {
    throw new ImportFailure("connector_unauthorized", false, `${provider} authorization revoked`);
  }
  return { token, grant: connection };
}

/**
 * Run one provider fetch: serve a fresh token and retry ONCE with a forced
 * refresh when the provider answers 401/403 (a revoked-but-unexpired token).
 * The terminal refusal fails this row as `connector_unauthorized`, and it
 * marks the CONNECTION invalid only when it is a 401 — evidence the grant
 * itself is dead (the card must offer reconnection). A 403 is per-resource
 * (permissions, export caps, quotas): the grant provably lives, and
 * invalidating it would take every lane down with it. Non-auth failures
 * bubble to {@link connectorFailure}.
 */
async function runWithConnectorAuth<T>(
  db: AnyDb,
  context: DisclosureContext,
  provider: ImportConnectorProvider,
  deps: ProcessOrgImportSourceDeps,
  run: (accessToken: string) => Promise<T>,
): Promise<T> {
  const { token, grant } = await connectorAccessToken(db, context, provider, deps);
  try {
    return await run(token);
  } catch (error) {
    if (!isConnectorAuthError(error)) throw error;
    // The grant the terminal refusal is about: the one the first run was
    // served from, or the re-read one once its refreshed token was refused.
    let terminalStatus = error.status;
    let refused = grant;
    const store = orgConnectionTokenStore(db, context, provider);
    const connection = await getOrgSourceConnection(db, context, provider);
    if (connection !== null && connection.invalidAt === null) {
      let retried: string | null;
      try {
        retried = await freshConnectorAccessToken(
          connection,
          store,
          { fetchImpl: deps.connectorFetchImpl },
          { force: true },
        );
      } catch (refreshError) {
        if (refreshError instanceof ConnectorApiError) {
          // The token ENDPOINT refused (client misconfig/outage) — an auth
          // failure for this row, but no verdict on the grant: do not mark.
          throw new ImportFailure(
            "connector_unauthorized",
            false,
            `${provider} token refresh failed (${String(refreshError.status)})`,
          );
        }
        throw refreshError;
      }
      if (retried !== null) {
        try {
          return await run(retried);
        } catch (secondError) {
          if (!isConnectorAuthError(secondError)) throw secondError;
          terminalStatus = secondError.status;
          refused = connection;
        }
      }
    }
    if (terminalStatus === 401) await store.markInvalid(refused);
    throw new ImportFailure(
      "connector_unauthorized",
      false,
      `${provider} refused the access token (${String(terminalStatus)})`,
    );
  }
}

/** Provider API failures → the shared closed vocabulary (401/403 = reconnect, 5xx = retry). */
function connectorFailure(error: unknown, provider: ImportConnectorProvider): ImportFailure {
  if (error instanceof ImportFailure) return error;
  if (error instanceof ConnectorContentTooLargeError) {
    return new ImportFailure("content_too_large", false, `${provider} document over the cap`);
  }
  if (error instanceof ConnectorApiError) {
    if (error.status === 401 || error.status === 403) {
      return new ImportFailure(
        "connector_unauthorized",
        false,
        `${provider} refused the access token`,
      );
    }
    return new ImportFailure(
      "fetch_failed",
      isTransientStatus(error.status),
      `${provider} answered ${String(error.status)}`,
    );
  }
  // The connection store's failed write is ours, not the provider's: it takes
  // the shared word for an unclassified failure (retryable), and keeps its own
  // closed sentence (table, SQLSTATE, the statement's shape).
  if (error instanceof ConnectionWriteError) return toImportFailure(error);
  // A network throw is worth retrying — the provider may simply be flapping.
  return fetchThrew(provider, error);
}

async function produceFragment(
  row: OrganizationImportSource,
  deps: ProcessOrgImportSourceDeps,
  db: AnyDb,
  context: DisclosureContext,
): Promise<EmployerImportFragment> {
  // 1. Text acquisition — the shared kind-agnostic machinery.
  let text: string;
  if (row.kind === "url") {
    text = extractableText(await fetchUrlText(row.ref, deps.fetchImpl));
  } else if (row.kind === "file_document") {
    text = await extractStoredDocumentText(row.ref, deps.readFileBytes ?? getFileBytes);
  } else if (row.kind === "google_drive_file") {
    // Native Docs export as text; document mimes download and reuse the SAME
    // bytes→text extractor as the stored-file lane (nothing lands in storage —
    // a self-host without S3 still imports from a connector).
    let content: Awaited<ReturnType<typeof fetchGoogleDriveFileContent>>;
    try {
      content = await runWithConnectorAuth(db, context, "google_drive", deps, (accessToken) =>
        fetchGoogleDriveFileContent(
          { accessToken, fileId: row.ref },
          { fetchImpl: deps.connectorFetchImpl },
        ),
      );
    } catch (error) {
      throw connectorFailure(error, "google_drive");
    }
    if (content.kind === "unsupported") {
      throw new ImportFailure(
        "unsupported_content_type",
        false,
        `Drive file is ${content.mimeType}`,
      );
    }
    text =
      content.kind === "text"
        ? content.text
        : await extractDocumentBytesText(content.bytes, content.extension, row.label);
    if (text.trim() === "") {
      throw new ImportFailure(
        "no_extractable_content",
        false,
        "Drive file has no extractable text",
      );
    }
  } else if (row.kind === "notion_page") {
    try {
      text = await runWithConnectorAuth(db, context, "notion", deps, (accessToken) =>
        fetchNotionPageText(
          { accessToken, pageId: row.ref },
          { fetchImpl: deps.connectorFetchImpl },
        ),
      );
    } catch (error) {
      throw connectorFailure(error, "notion");
    }
    if (text.trim() === "") {
      throw new ImportFailure(
        "no_extractable_content",
        false,
        "Notion page has no extractable text",
      );
    }
    // Cut before the model sees it — the URL lane's posture.
    text = text.slice(0, IMPORT_EXTRACT_TEXT_MAX);
  } else if (row.kind === "pasted_text") {
    // The pasted body rides in-row: no fetch, no storage read. Registration
    // guarantees non-blank content, so a missing body is a permanently
    // broken row, never a retryable condition.
    if (row.content === null) {
      throw new ImportFailure("no_extractable_content", false, "pasted_text row has no content");
    }
    text = row.content;
  } else {
    throw new ImportFailure("unsupported_kind", false, `kind ${row.kind} has no processor`);
  }

  // 2. Face-specific structuring: the row's job_id nullness picks the
  //    prompt AND the strict boundary schema — never the payload. The stage
  //    boundary is written here — right before the LLM structuring call
  //    (every employer kind has one; the candidate worker's JSON Resume
  //    exception has no twin on this face).
  await markOrgImportSourceStage(db, context, row.id, "extracting");
  const face = row.jobId === null ? "company" : "job";
  try {
    if (face === "company") {
      const extract =
        deps.extractCompanyFragment ??
        defaultExtractor<CompanyImportFragment>(extractCompanyImportPrompt(), "org-import-company");
      return await structureOrgFragment(
        db,
        deps.now,
        "company",
        companyImportFragmentSchema,
        extract,
        text,
        { label: row.label },
      );
    }
    const extract =
      deps.extractJobFragment ??
      defaultExtractor<JobImportFragment>(extractJobImportPrompt(), "org-import-job");
    return await structureOrgFragment(db, deps.now, "job", jobImportFragmentSchema, extract, text, {
      label: row.label,
    });
  } catch (error) {
    throw toImportFailure(error);
  }
}

/**
 * How many review entries one fragment would draw: company face = intro +
 * facts + links; job face = the seven whole-field drafts (one each) + open
 * questions (one per item). The web tier's `draftEntryCount`
 * (`company-import.server.ts`) counts the stored draft the same way — the
 * worker keeps its own copy so `packages/jobs` never imports a web server
 * module; both are pinned on the same fixtures.
 */
export function orgDraftEntryCount(face: OrgImportFace, fragment: EmployerImportFragment): number {
  if (face === "company") {
    const company = fragment as CompanyImportFragment;
    const introCount = company.intro === undefined ? 0 : 1;
    return introCount + (company.facts?.length ?? 0) + (company.links?.length ?? 0);
  }
  const job = fragment as JobImportFragment;
  const fields = [
    job.description,
    job.skillsRequired,
    job.skillsPreferred,
    job.meetCriteria,
    job.declineCriteria,
    job.salaryLatitude,
    job.talkingPoints,
  ];
  return fields.filter((field) => field !== undefined).length + (job.openQuestions?.length ?? 0);
}

export async function processOrgImportSource(
  db: AnyDb,
  payload: ProcessOrgImportSourcePayload,
  deps: ProcessOrgImportSourceDeps,
): Promise<void> {
  const context = { organizationId: payload.organizationId };

  // Row gone (deleted from the tray) or already settled: idempotent no-op —
  // a stale retry never regresses a finished row.
  const row = await getOrgImportSourceForProcessing(db, context, payload.sourceId);
  if (row === null) return;
  if (row.status !== "queued" && row.status !== "processing") return;

  const claimed = await markOrgImportSourceProcessing(db, context, row.id);
  if (claimed === null) return;

  try {
    const fragment = await produceFragment(claimed, deps, db, context);
    // An answer with nothing to draft from (the model found nothing, or the
    // sanitizers emptied it) must never appear as a successful import of zero items. It fails
    // as content the tray could draw nothing from — the candidate worker's
    // `hasDraftableContent` twin, permanent because the same body yields the
    // same empty answer.
    if (orgDraftEntryCount(claimed.jobId === null ? "company" : "job", fragment) === 0) {
      throw new ImportFailure(
        "no_extractable_content",
        false,
        "extraction produced zero draft entries",
      );
    }
    await markOrgImportSourceDrafted(db, context, row.id, { fragment, resolved: {} });
  } catch (error) {
    const failure = toImportFailure(error);
    if (failure.transient && deps.attempt < deps.maxAttempts) {
      // Row stays `processing`; Graphile's exponential backoff owns the
      // retry schedule.
      throw failure;
    }
    await markOrgImportSourceFailed(db, context, row.id, failure.code);
  }
}
