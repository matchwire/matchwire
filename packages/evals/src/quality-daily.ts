import { readRunRange } from "./quality-run-reader";
import { randomUUID, createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { artifactReceiptSchema } from "./quality-outcomes";
import {
  DAILY_JOB,
  DAILY_UI_JOB,
  DAILY_START_JOB,
  isDailyProducer,
  COLLECTION_JOB,
  RECOVERY_JOB,
  jobSchema,
  runSchema,
  type Get,
} from "./quality-snapshot";
import {
  listArtifacts,
  type ArtifactReceipt,
  type Download,
  type Source,
} from "./quality-artifacts";
import { selectPurpose, type PurposeHistory } from "./quality-purposes";

/** The paired reservation's own reason; each trial row carries why its purpose was named. */
export const CATALOG_REASON = "one catalog purpose per producer";

export {
  DAILY_JOB,
  DAILY_UI_JOB,
  DAILY_START_JOB,
  DAILY_PRODUCERS,
  isDailyProducer,
  expectedDailyProducers,
  dailyProducerCensus,
  COLLECTION_JOB,
  RECOVERY_JOB,
} from "./quality-snapshot";
export const DIAGNOSIS_START_JOB = "Quality diagnosis start";
export const DIAGNOSIS_JOB = "Quality diagnosis";
export const WRITER_JOB = "Quality writer";
export const PUBLICATION_JOBS = [
  DAILY_JOB,
  DAILY_UI_JOB,
  DAILY_START_JOB,
  COLLECTION_JOB,
  RECOVERY_JOB,
  DIAGNOSIS_START_JOB,
  DIAGNOSIS_JOB,
  WRITER_JOB,
];
const DAILY_WORKFLOW = "harness-tests.yml";
export const RECEIPT_STEP = "Record daily receipt";
const JST_OFFSET_MS = 9 * 3600_000;
const RECEIPT_LOG_MAX_BYTES = 8 * 1024 * 1024;
const RECEIPT_LOG_REQUEST_TIMEOUT_MS = 10_000;
// The daily scope is the default branch; any other branch is refused.
export const dailyBranch = z.enum(["main"]);
export function dailyJobs(get: Get, runId: number, attempt: number) {
  const rows: z.infer<typeof jobSchema>[] = [];
  let total: number | undefined;
  for (let page = 1; page <= 100; page++) {
    const result = z
      .object({ total_count: z.number().int().nonnegative(), jobs: z.array(jobSchema).max(100) })
      .parse(
        get(
          `repos/matchwire/matchwire/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100&page=${page}`,
        ),
      );
    if (total !== undefined && total !== result.total_count) {
      throw new Error("jobs-changed");
    }
    total = result.total_count;
    for (const job of result.jobs) {
      if (
        job.run_id !== runId ||
        job.run_attempt !== attempt ||
        rows.some((r) => r.id === job.id)
      ) {
        throw new Error("jobs-mismatch");
      }
      rows.push(job);
    }
    if (rows.length === total) return rows;
    if (!result.jobs.length || rows.length > total) break;
  }
  throw new Error("jobs-incomplete");
}

/** Only a completely enumerated attempt enters this invocation's observation. */
export function dailyObservation(fresh: Get, shareArtifacts = false) {
  let repository: { id: number } | undefined;
  const artifacts = new Map<number, ReturnType<typeof listArtifacts>>();
  const jobs = new Map<string, ReturnType<typeof dailyJobs>>();
  const receipts = new Map<number, ArtifactReceipt>();
  const enrichedJobs = new Map<string, unknown>();
  const snapshots = new Map<string, z.infer<typeof runSchema>>();
  const get: Get = (path) => {
    const url = new URL(path, "https://api.github.com/");
    if (shareArtifacts && path === "repos/matchwire/matchwire") {
      repository ??= z.object({ id: z.number().int().positive().safe() }).parse(fresh(path));
      return structuredClone(repository);
    }
    const artifactRun =
      shareArtifacts &&
      url.pathname.match(/^\/repos\/matchwire\/matchwire\/actions\/runs\/(\d+)\/artifacts$/);
    if (artifactRun && url.searchParams.get("per_page") === "100") {
      const run = Number(artifactRun[1]),
        page = Number(url.searchParams.get("page"));
      if (!Number.isSafeInteger(page) || page < 1) throw new Error("artifact-page");
      let rows = artifacts.get(run);
      if (!rows) {
        rows = listArtifacts(fresh, "matchwire/matchwire", run);
        artifacts.set(run, rows);
      }
      return {
        total_count: rows.length,
        artifacts: structuredClone(rows.slice((page - 1) * 100, page * 100)),
      };
    }
    const match = url.pathname.match(
      /^\/repos\/matchwire\/matchwire\/actions\/runs\/(\d+)\/attempts\/(\d+)\/jobs$/,
    );
    if (!match || url.searchParams.get("per_page") !== "100") {
      if (/\/actions\/runs\/\d+\/attempts\/\d+$/.test(url.pathname)) {
        if (!snapshots.has(path)) snapshots.set(path, runSchema.parse(fresh(path)));
        return structuredClone(snapshots.get(path));
      }
      return fresh(path);
    }
    const page = Number(url.searchParams.get("page"));
    if (!Number.isSafeInteger(page) || page < 1) throw new Error("jobs-page");
    const key = `${match[1]}:${match[2]}`;
    let rows = jobs.get(key);
    if (!rows) {
      rows = dailyJobs(fresh, Number(match[1]), Number(match[2]));
      jobs.set(key, rows);
    }
    return {
      total_count: rows.length,
      jobs: structuredClone(rows.slice((page - 1) * 100, page * 100)),
    };
  };
  return { get, fresh, receipts, enrichedJobs };
}
const isDaily = (jobs: z.infer<typeof jobSchema>[]) =>
  jobs.some(
    (j) => (isDailyProducer(j.name) || j.name === DAILY_START_JOB) && j.conclusion !== "skipped",
  );
const isRecovery = (jobs: z.infer<typeof jobSchema>[]) =>
  jobs.some((j) => j.name === RECOVERY_JOB && j.conclusion !== "skipped");
class DailyHistoryIncomplete extends Error {
  constructor(
    readonly phase: "listing" | "classification",
    readonly partial: number,
  ) {
    super(phase === "listing" ? "runs-incomplete" : "unknown-daily-mode");
  }
}
export function dailyRuns(
  get: Get,
  branch: string,
  includeRecovery = false,
  skipUnstarted = false,
  now = Date.now(),
  strictAdmission = false,
) {
  return classifyDailyRuns(
    get,
    dailyListing(get, branch, now),
    includeRecovery,
    skipUnstarted,
    strictAdmission,
  );
}
/** Complete fresh carrier census; classification belongs to each authenticated use. */
function dailyListing(get: Get, branch: string, now = Date.now()) {
  dailyBranch.parse(branch);
  const runs: z.infer<typeof runSchema>[] = [];
  for (const event of branch === "main"
    ? ["workflow_dispatch", "schedule"]
    : ["workflow_dispatch"]) {
    const result = readRunRange(
      get,
      {
        repo: "matchwire/matchwire",
        branch,
        workflow: DAILY_WORKFLOW,
        event,
      },
      0,
      Math.floor(now / 1000),
    );
    if (result.runs.some((run) => runs.some((prior) => prior.id === run.id)))
      throw new DailyHistoryIncomplete("listing", runs.length);
    runs.push(...result.runs);
    if (!result.complete) throw new DailyHistoryIncomplete("listing", runs.length);
  }
  return runs;
}
function classifyDailyRuns(
  get: Get,
  runs: z.infer<typeof runSchema>[],
  includeRecovery: boolean,
  skipUnstarted: boolean,
  strictAdmission: boolean,
) {
  const selected: z.infer<typeof runSchema>[] = [];
  for (const run of runs) {
    try {
      const jobs = dailyJobs(get, run.id, 1);
      if (!jobs.length) {
        // Publication consumers need no receipt from an attempt that has never started.
        if (
          skipUnstarted &&
          run.run_attempt === 1 &&
          ["queued", "requested", "waiting", "pending"].includes(run.status)
        )
          continue;
        throw new Error("unknown-daily-mode");
      }
      if (strictAdmission) dailyMode(run, jobs);
      if (
        isDaily(jobs) ||
        (includeRecovery &&
          (isRecovery(jobs) ||
            jobs.some((j) => j.name === DIAGNOSIS_START_JOB && j.conclusion !== "skipped")))
      )
        selected.push(run);
    } catch {
      throw new DailyHistoryIncomplete("classification", selected.length);
    }
  }
  return selected;
}
/** Classification is recomputed from complete attempt-one job evidence. */
export function dailyMode(run: z.infer<typeof runSchema>, jobs: z.infer<typeof jobSchema>[]) {
  const start = jobs.filter((j) => j.name === DAILY_START_JOB);
  const daily = start.length ? start : jobs.filter((j) => isDailyProducer(j.name));
  const modeJobs = daily.length
    ? daily
    : jobs.filter((j) => [RECOVERY_JOB, DIAGNOSIS_START_JOB].includes(j.name));
  if (
    modeJobs.some(
      (j) =>
        !["in_progress", "completed"].includes(j.status) ||
        (j.status === "completed" && j.conclusion === null),
    ) ||
    (!modeJobs.length &&
      (jobs.some((j) => j.status !== "completed") ||
        (run.run_attempt === 1 && run.status !== "completed")))
  )
    throw new Error("unknown-daily-mode");

  return isDaily(jobs) ? ("daily" as const) : ("other" as const);
}
/**
 * `history` lets a paired reservation that starts choose each producer's purpose from the
 * last reservations, a weekly row on the producer's weekly turn; without it, and on a
 * rerun or a second run of the day, the day count rotates the daily purposes.
 */
export function dailyReservation(
  current: z.infer<typeof runSchema>,
  runs: z.infer<typeof runSchema>[],
  paired = false,
  history?: PurposeHistory,
) {
  const day = (s: string) => new Date(Date.parse(s) + JST_OFFSET_MS).toISOString().slice(0, 10);
  const previous = runs.filter((r) => r.id !== current.id);
  const reservation = {
    start:
      current.run_attempt === 1 &&
      !previous.some((r) => day(r.created_at) === day(current.created_at)),
    day: day(current.created_at),
    selection:
      new Set(previous.map((r) => day(r.created_at))).size % 2 === 0
        ? ("recently-changed" as const)
        : ("least-recently-explored" as const),
    purpose: "proposal",
    reason: "single eligible purpose",
    trialId: randomUUID(),
    limits: { responses: 30, toolCalls: 100, milliseconds: 1800000 },
  };
  if (!paired) return reservation;
  const earlier = new Set(
    previous
      .filter((r) => Date.parse(r.created_at) < Date.parse(current.created_at))
      .map((r) => day(r.created_at)),
  ).size;
  const known = reservation.start && history ? { ...history, day: reservation.day } : undefined;
  const mcp = selectPurpose("mcp", reservation.selection, earlier, known),
    ui = selectPurpose("ui", reservation.selection, earlier, known);
  const trialId = (producer: string) => {
    const hex = createHash("sha256")
      .update(JSON.stringify([current.id, current.head_sha, producer]))
      .digest("hex");
    return (
      hex.slice(0, 8) +
      "-" +
      hex.slice(8, 12) +
      "-5" +
      hex.slice(13, 16) +
      "-a" +
      hex.slice(17, 20) +
      "-" +
      hex.slice(20, 32)
    );
  };
  return {
    ...reservation,
    version: 3 as const,
    purpose: mcp.purpose,
    reason: CATALOG_REASON,
    trialId: trialId("mcp"),
    trials: [
      { producer: "mcp" as const, trialId: trialId("mcp"), ...mcp },
      { producer: "ui" as const, trialId: trialId("ui"), ...ui },
    ],
  };
}
const document = z.strictObject({ dailyReceipt: z.literal(1), receipt: artifactReceiptSchema });
export type ReceiptProbe = {
  phase: "metadata" | "download" | "receipt";
  jobId?: number;
  bytes?: number;
  receipts?: number;
  matches?: boolean;
};
export type OwnedLogResponse = {
  status: number;
  headers: Headers;
  body: Buffer;
  release: () => void;
};
export type ReceiptRequest = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response | OwnedLogResponse>;
/**
 * The exception behind a failed read, outermost first along its `cause` chain, kept as
 * identity only: `name` and `code` are single tokens, and `message` survives only in a
 * charset with no `.`, `/`, `:`, `=`, `?`, `@` or `%` and no word of 24+ characters, so a
 * URL, a dotted host, an address, a signed query or a token can never pass (a bare
 * single-label host such as `localhost` is the one host shape the charset admits). The
 * function is self-contained on purpose: the collection worker serializes it by
 * `toString()`, and a throwing accessor ends the walk instead of the guard.
 */
export type TransportError = { name: string; code?: string; message?: string };
export function transportError(error: unknown): TransportError[] {
  const chain: TransportError[] = [];
  let link: unknown = error;
  for (let depth = 0; depth < 4 && typeof link === "object" && link !== null; depth++) {
    let fields: Record<string, unknown>;
    try {
      const { name, code, message, cause } = link as Record<string, unknown>;
      fields = { name, code, message, cause };
    } catch {
      return chain;
    }
    const { name, code, message, cause } = fields;
    link = cause;
    if (typeof name !== "string" || !/^[A-Za-z0-9_]{1,64}$/.test(name)) continue;
    const entry: TransportError = { name };
    if (typeof code === "string" && /^[A-Za-z0-9_]{1,64}$/.test(code)) entry.code = code;
    if (
      typeof message === "string" &&
      /^[A-Za-z0-9 _()-]{1,120}$/.test(message) &&
      !/[A-Za-z0-9_]{24}/.test(message) &&
      !/bearer/i.test(message)
    )
      entry.message = message;
    chain.push(entry);
  }
  return chain;
}
/** A failed read's verdict: the bounded transport's own word when it threw one, else the exception's class. */
export type ReceiptLogFailure =
  | "timeout"
  | "network"
  | "invalid-redirect"
  | "oversized"
  | "deadline"
  | "request-budget";
/** Read one fixed job log; only a complete bounded successful body reaches the parser. */
export async function downloadReceiptLog(
  jobId: number,
  token: string,
  request: ReceiptRequest = fetch,
) {
  z.number().int().positive().safe().parse(jobId);
  const http: {
    phase: "api" | "redirect";
    apiStatus?: number;
    redirectStatus?: number;
    bytes?: number;
    complete?: boolean;
    failure?: ReceiptLogFailure;
    error?: TransportError[];
  } = { phase: "api" };
  const chunks: Buffer[] = [];
  let owned: OwnedLogResponse | undefined;
  const consume = async (response: Response | OwnedLogResponse, retain = false) => {
    http.bytes = 0;
    http.complete = false;
    if (Buffer.isBuffer(response.body)) {
      const value = response as OwnedLogResponse;
      http.bytes = value.body.length;
      http.complete = true;
      if (value.body.length > RECEIPT_LOG_MAX_BYTES) {
        http.failure = "oversized";
        value.release();
      } else if (retain) owned = value;
      else value.release();
      return;
    }
    const reader = response.body?.getReader();
    if (reader)
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        http.bytes += chunk.value.byteLength;
        if (http.bytes > RECEIPT_LOG_MAX_BYTES) {
          http.failure = "oversized";
          await reader.cancel();
          return;
        }
        if (retain) chunks.push(Buffer.from(chunk.value));
      }
    http.complete = true;
  };
  try {
    const response = await request(
      `https://api.github.com/repos/matchwire/matchwire/actions/jobs/${jobId}/logs`,
      {
        redirect: "manual",
        signal: AbortSignal.timeout(RECEIPT_LOG_REQUEST_TIMEOUT_MS),
        headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" },
      },
    );
    http.apiStatus = response.status;
    if (response.status !== 302) {
      await consume(response);
      return { http: http };
    }
    if (Buffer.isBuffer(response.body)) (response as OwnedLogResponse).release();
    else await response.body?.cancel();
    const location = response.headers.get("location");
    const url = location && URL.canParse(location) ? new URL(location) : undefined;
    const isInvalidRedirect = url?.protocol !== "https:" || url.username || url.password;
    if (isInvalidRedirect) {
      http.failure = "invalid-redirect";
      return { http: http };
    }
    http.phase = "redirect";
    const redirected = await request(url, {
      redirect: "manual",
      signal: AbortSignal.timeout(RECEIPT_LOG_REQUEST_TIMEOUT_MS),
    });
    http.redirectStatus = redirected.status;
    await consume(redirected, redirected.status === 200);
  } catch (error) {
    // A bounded transport's wrapper carries its verdict and the projection it already took.
    const { reason, error: carried } = (
      typeof error === "object" && error !== null ? error : {}
    ) as { reason?: unknown; error?: unknown };
    http.failure =
      error instanceof Error && ["AbortError", "TimeoutError"].includes(error.name)
        ? "timeout"
        : reason === "timeout" || reason === "deadline" || reason === "request-budget"
          ? reason
          : "network";
    const chain = (
      Array.isArray(carried)
        ? carried.slice(0, 4).flatMap((link) => transportError(link))
        : transportError(error)
    ).slice(0, 4);
    if (chain.length) http.error = chain;
  }
  return {
    http: http,
    body:
      http.redirectStatus === 200 && http.complete && !http.failure
        ? (owned?.body ?? Buffer.concat(chunks))
        : undefined,
    release: owned?.release,
  };
}
export class ReceiptLogUnavailable extends Error {
  constructor(readonly http: Awaited<ReturnType<typeof downloadReceiptLog>>["http"]) {
    super("receipt-log-unavailable");
  }
}
/**
 * Why a reader refused a step-less publisher, so the record names the job: `empty-steps`
 * when no proof accepted it, `job-binding` when the native record disagreed with the listed
 * row or its interval, and `job-read` when the native record could not be read or parsed
 * (the default every other thrower keeps).
 */
export type ReceiptRefusal = "empty-steps" | "job-binding" | "job-read";
export class ReceiptMetadataUnavailable extends Error {
  constructor(
    readonly jobId: number,
    readonly conclusion: z.infer<typeof jobSchema>["conclusion"] = null,
    readonly reason: ReceiptRefusal = "job-read",
  ) {
    super("receipt-metadata-unavailable");
  }
  get job() {
    return { id: this.jobId, conclusion: this.conclusion, reason: this.reason };
  }
}
type UnacquiredPublicationProof = (
  get: Get,
  run: z.infer<typeof runSchema>,
  job: z.infer<typeof jobSchema>,
) => boolean;

/** The enumerated job can copy an older publication; its receipt remains immutable. */
export type DailyPublication = { job: z.infer<typeof jobSchema>; receipt: ArtifactReceipt };
type PublicationObservation = Pick<ReturnType<typeof dailyObservation>, "fresh" | "receipts"> & {
  enrichedJobs?: ReturnType<typeof dailyObservation>["enrichedJobs"];
  only?: readonly string[];
  snapshot?: (run: z.infer<typeof runSchema>, jobs: ReturnType<typeof dailyJobs>) => void;
  accepted?: (publication: DailyPublication) => void;
};
function parseReceipt(
  bytes: Buffer,
  job: z.infer<typeof jobSchema>,
  expected: Source,
  observe?: (p: ReceiptProbe) => void,
  release?: () => void,
) {
  if (bytes.length > RECEIPT_LOG_MAX_BYTES) throw new Error("receipt-size");
  const text = bytes.toString("utf8");
  release?.();
  const found = text.split("\n").flatMap((line) => {
    try {
      const parsed = document.safeParse(JSON.parse(line.slice(line.indexOf("{"))));
      return parsed.success ? [parsed.data.receipt] : [];
    } catch {
      return [];
    }
  });
  const receipt = found[0];
  observe?.({
    phase: "receipt",
    jobId: job.id,
    bytes: bytes.length,
    receipts: found.length,
    matches:
      found.length === 1 &&
      !!receipt &&
      JSON.stringify(receipt.source) === JSON.stringify(expected) &&
      receipt.kind === (isDailyProducer(job.name) ? "quality-evidence" : "quality-checkpoint"),
  });
  if (
    found.length !== 1 ||
    !receipt ||
    receipt.kind !== (isDailyProducer(job.name) ? "quality-evidence" : "quality-checkpoint")
  )
    throw new Error("receipt-source");
  return receipt;
}
function* publicationReads(
  get: Get,
  runId: number,
  attempt: number,
  branch: string,
  current?: ArtifactReceipt,
  observe?: (p: ReceiptProbe) => void,
  proveUnacquired?: UnacquiredPublicationProof,
  observation?: PublicationObservation,
  release?: () => void,
): Generator<number, DailyPublication[], Buffer> {
  const enrichedJobs = observation?.enrichedJobs ?? new Map<string, unknown>();
  observe?.({ phase: "metadata" });
  const fresh = observation?.fresh ?? get;
  const { run, jobs, allJobs } = receiptJobs(
    get,
    runId,
    attempt,
    branch,
    proveUnacquired,
    fresh,
    current,
    observation?.only,
    enrichedJobs,
  );
  observation?.snapshot?.(run, allJobs);
  if (
    current &&
    (current.kind !== "quality-evidence" ||
      current.source.runId !== runId ||
      current.source.attempt !== attempt ||
      !allJobs.some((j) => j.id === current.source.jobId && isDailyProducer(j.name)))
  )
    throw new Error("receipt-source");
  const publications: DailyPublication[] = [];
  for (const job of jobs) {
    observe?.({ phase: "download", jobId: job.id });
    const direct = current && current.source.jobId === job.id && isDailyProducer(job.name);
    const expected: Source = {
      repo: "matchwire/matchwire",
      branch,
      workflow: DAILY_WORKFLOW,
      runId,
      attempt,
      jobId: job.id,
      sha: run.head_sha,
    };
    const stored = observation?.receipts.get(job.id);
    const receipt = parseReceipt(
      direct || stored
        ? Buffer.from(
            JSON.stringify({
              dailyReceipt: 1,
              receipt: direct ? current : stored,
            }),
          )
        : yield job.id,
      job,
      expected,
      observe,
      release,
    );
    if (JSON.stringify(receipt.source) !== JSON.stringify(expected)) {
      const source = receipt.source;
      if (
        direct ||
        source.attempt >= attempt ||
        JSON.stringify(source) !==
          JSON.stringify({ ...expected, attempt: source.attempt, jobId: source.jobId })
      )
        throw new Error("receipt-source");
      const original = receiptJobs(
        get,
        runId,
        source.attempt,
        branch,
        proveUnacquired,
        fresh,
        current,
        observation?.only,
        enrichedJobs,
      );
      const owner = original.jobs.find((j) => j.id === source.jobId);
      if (
        original.run.head_sha !== run.head_sha ||
        original.run.event !== run.event ||
        !owner ||
        owner.name !== job.name ||
        !job.started_at ||
        !job.completed_at ||
        job.started_at !== owner.started_at ||
        job.completed_at !== owner.completed_at ||
        Date.parse(job.completed_at) < Date.parse(job.started_at) ||
        job.status !== "completed" ||
        owner.status !== "completed" ||
        job.conclusion !== owner.conclusion ||
        !job.conclusion
      )
        throw new Error("receipt-source");
      const cached = observation?.receipts.get(owner.id);
      const originalReceipt = parseReceipt(
        cached ? Buffer.from(JSON.stringify({ dailyReceipt: 1, receipt: cached })) : yield owner.id,
        owner,
        receipt.source,
        observe,
        release,
      );
      if (JSON.stringify(originalReceipt) !== JSON.stringify(receipt))
        throw new Error("receipt-source");
      observation?.receipts.set(owner.id, originalReceipt);
    }
    const cached = stored;
    if (cached && !isDeepStrictEqual(cached, receipt)) throw new Error("receipt-conflict");
    observation?.receipts.set(job.id, receipt);
    publications.push({ job, receipt });
    observation?.accepted?.({ job, receipt });
  }
  return publications;
}
export function dailyPublications(
  get: Get,
  download: Download,
  runId: number,
  attempt: number,
  branch: string,
  current?: ArtifactReceipt,
  observe?: (p: ReceiptProbe) => void,
  proveUnacquired?: UnacquiredPublicationProof,
) {
  const reads = publicationReads(get, runId, attempt, branch, current, observe, proveUnacquired);
  let next = reads.next();
  while (!next.done)
    next = reads.next(download(`repos/matchwire/matchwire/actions/jobs/${next.value}/logs`));
  return next.value;
}
export function dailyReceipts(...args: Parameters<typeof dailyPublications>) {
  return dailyPublications(...args).map((p) => p.receipt);
}

function receiptJobs(
  get: Get,
  runId: number,
  attempt: number,
  branch: string,
  proveUnacquired?: UnacquiredPublicationProof,
  fresh: Get = get,
  current?: ArtifactReceipt,
  only?: readonly string[],
  enrichedJobs = new Map<string, unknown>(),
) {
  dailyBranch.parse(branch);
  const run = runSchema.parse(
    get(`repos/matchwire/matchwire/actions/runs/${runId}/attempts/${attempt}`),
  );
  const isReceiptRunMismatch =
    run.id !== runId ||
    run.run_attempt !== attempt ||
    run.head_branch !== branch ||
    run.path !== `.github/workflows/${DAILY_WORKFLOW}` ||
    !(run.event === "workflow_dispatch" || (branch === "main" && run.event === "schedule"));
  if (isReceiptRunMismatch) throw new Error("receipt-run");
  const jobs = dailyJobs(get, runId, attempt);
  // One fresh proof per job and invocation: a diagnosis that never ran contradicts no start.
  const proofs = new Map<number, boolean>();
  const proven = (job: z.infer<typeof jobSchema>) => {
    const prior = proofs.get(job.id);
    if (prior !== undefined) return prior;
    const result =
      job.status === "completed" &&
      !job.steps.length &&
      (job.conclusion === "failure" || job.conclusion === "cancelled") &&
      (proveUnacquired?.(fresh, run, job) ?? false);
    proofs.set(job.id, result);
    return result;
  };
  const selected =
    !isDaily(jobs) &&
    !isRecovery(jobs) &&
    !jobs.some((j) => [DIAGNOSIS_START_JOB, DIAGNOSIS_JOB].includes(j.name))
      ? []
      : jobs.flatMap((listed) => {
          if (only && !only.includes(listed.name)) return [];
          let job = listed;
          const publisher = PUBLICATION_JOBS.includes(job.name);
          if (
            publisher &&
            job.status === "completed" &&
            job.conclusion !== "skipped" &&
            !job.steps.length
          ) {
            try {
              const base = "repos/matchwire/matchwire";
              const path = `${base}/actions/jobs/${job.id}`;
              const native = jobSchema
                .extend({
                  head_sha: z.literal(run.head_sha),
                  head_branch: z.literal(branch),
                  url: z.literal(`https://api.github.com/${base}/actions/jobs/${job.id}`),
                  run_url: z.literal(`https://api.github.com/${base}/actions/runs/${runId}`),
                  html_url: z.literal(
                    `https://github.com/matchwire/matchwire/actions/runs/${runId}/job/${job.id}`,
                  ),
                  started_at: z.iso.datetime(),
                  completed_at: z.iso.datetime(),
                })
                .parse(enrichedJobs.get(path) ?? get(path));
              if (
                !job.conclusion ||
                !isDeepStrictEqual({ ...jobSchema.parse(native), steps: [] }, job)
              )
                throw new Error("job-binding");
              // A job cancelled with its run can carry inverted stamps; only the proof,
              // which binds both to the attempt's lifetime, may accept that order.
              const inverted = Date.parse(native.completed_at) < Date.parse(native.started_at);
              job = jobSchema.parse(native);
              if (!job.steps.length) {
                if (
                  current?.source.jobId !== job.id &&
                  (job.conclusion === "failure" || job.conclusion === "cancelled") &&
                  (job.name !== DIAGNOSIS_START_JOB ||
                    !jobs.some(
                      (j) =>
                        j.name === DIAGNOSIS_JOB &&
                        (j.steps.some(
                          (s) => s.name === RECEIPT_STEP && s.conclusion === "success",
                        ) ||
                          (j.conclusion !== "skipped" && !proven(j))),
                    )) &&
                  proven(job)
                )
                  return [];
                throw new Error(inverted ? "job-binding" : "empty-steps");
              }
              if (inverted) throw new Error("job-binding");
              // Store only bound, complete terminal metadata; every borrower revalidates it.
              enrichedJobs.set(path, native);
            } catch (error) {
              const message = error instanceof Error ? error.message : "";
              throw new ReceiptMetadataUnavailable(
                listed.id,
                listed.conclusion,
                message === "job-binding" || message === "empty-steps" ? message : "job-read",
              );
            }
          }
          return publisher &&
            job.steps.some((s) => s.name === RECEIPT_STEP && s.conclusion === "success")
            ? [job]
            : [];
        });
  if (
    selected.length > PUBLICATION_JOBS.length - 1 ||
    (selected.some((j) => j.name === COLLECTION_JOB) &&
      selected.some((j) => j.name === RECOVERY_JOB)) ||
    new Set(selected.map((j) => j.name)).size !== selected.length
  )
    throw new Error("receipt-jobs");
  return { run, jobs: selected, allJobs: jobs };
}

export async function httpDailyPublications(
  get: Get,
  token: string,
  runId: number,
  attempt: number,
  branch: string,
  current?: ArtifactReceipt,
  observe?: (probe: ReceiptProbe) => void,
  request: ReceiptRequest = fetch,
  proveUnacquired?: UnacquiredPublicationProof,
  observation?: { complete: () => void } & Partial<PublicationObservation>,
) {
  let release: (() => void) | undefined;
  const releaseCurrent = () => {
    const owned = release;
    release = undefined;
    owned?.();
  };
  const reads = publicationReads(
    get,
    runId,
    attempt,
    branch,
    current,
    observe,
    proveUnacquired,
    observation?.fresh && observation.receipts
      ? {
          ...observation,
          fresh: observation.fresh,
          receipts: observation.receipts,
        }
      : undefined,
    releaseCurrent,
  );
  let next = reads.next();
  while (!next.done) {
    const acquired = await downloadReceiptLog(next.value, token, request);
    release = acquired.release;
    try {
      // The failed read speaks first: a deadline that fired inside it is its verdict, and the
      // observation's own check would otherwise hide the record behind a bare exhaustion.
      if (!acquired.body) throw new ReceiptLogUnavailable(acquired.http);
      observation?.complete();
      next = reads.next(acquired.body);
    } finally {
      releaseCurrent();
    }
  }
  return next.value;
}
export async function httpDailyReceipts(...args: Parameters<typeof httpDailyPublications>) {
  return (await httpDailyPublications(...args)).map((p) => p.receipt);
}
