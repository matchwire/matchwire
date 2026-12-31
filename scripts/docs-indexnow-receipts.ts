// The record of what IndexNow accepted for one host, and its home. The record
// (`<host>.json`) holds the version of each page as last accepted; it moves
// only for what was confirmed and accepted, so whatever was not is found in
// the next run's difference again. Its home is one file on a branch of its
// own in this repository, read and written through GitHub's REST API.
// Node built-ins only.
import {
  type IndexNowAnswer,
  classifyIndexNowStatus,
} from "../packages/schema/src/boundary/indexnow.ts";
import {
  type Pages,
  isAccepted,
  isDocsPageUrl,
  isPageVersion,
  pauseUntil,
} from "./docs-indexnow-rules.ts";

export const RECEIPTS_BRANCH = "indexnow-receipts";
export const STORE_TIMEOUT_MS = 15_000;
/** How long a notification may stay unaccepted before the run reports it. */
export const OVERDUE_MS = 24 * 60 * 60_000;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export interface Receipts {
  schema: 1;
  origin: string;
  pages: Pages;
  baseline: { at: string; commit: string | null };
  receipt?: {
    at: string;
    commit: string | null;
    httpStatus: number;
    answer: IndexNowAnswer;
    updated: number;
    removed: number;
  };
  pending?: { since: string; attempts: number; until?: string; answer: IndexNowAnswer };
}

const isIso = (value: unknown): value is string =>
  typeof value === "string" && !Number.isNaN(Date.parse(value));
const isCommit = (value: unknown) =>
  value === null || (typeof value === "string" && /^[0-9a-f]{40}$/.test(value));
const isCount = (value: unknown) => Number.isInteger(value) && (value as number) >= 0;
const isAnswer = (value: unknown, status?: unknown) =>
  typeof value === "string" &&
  (status === undefined
    ? ["rejected", "unauthorized", "rate_limited", "server_error"].includes(value)
    : typeof status === "number" &&
      isAccepted(value as IndexNowAnswer) &&
      classifyIndexNowStatus(status) === value);

/**
 * Read a stored record, or `null` when it is not one this code wrote for
 * `origin`: the caller stops rather than overwrite what it cannot read.
 */
export function readReceipts(text: string, origin: string): Receipts | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObject(value) || value.schema !== 1 || value.origin !== origin) return null;
  const { pages, baseline, receipt, pending } = value;
  if (!isObject(pages) || !isObject(baseline) || !isIso(baseline.at) || !isCommit(baseline.commit))
    return null;
  // An empty page set is a state the record reaches (every page removed).
  for (const [url, version] of Object.entries(pages))
    if (!isDocsPageUrl(url, origin) || !isPageVersion(version)) return null;
  if (receipt !== undefined) {
    const ok =
      isObject(receipt) &&
      isIso(receipt.at) &&
      isCommit(receipt.commit) &&
      isAnswer(receipt.answer, receipt.httpStatus) &&
      isCount(receipt.updated) &&
      isCount(receipt.removed);
    if (!ok) return null;
  }
  if (pending !== undefined) {
    const ok =
      isObject(pending) &&
      isIso(pending.since) &&
      isCount(pending.attempts) &&
      isAnswer(pending.answer) &&
      (pending.until === undefined || isIso(pending.until));
    if (!ok) return null;
  }
  return value as unknown as Receipts;
}

/** The first record of a host: what is served now, with nothing announced. */
export function baselineReceipts(
  origin: string,
  pages: Pages,
  at: Date,
  commit: string | null,
): Receipts {
  return { schema: 1, origin, pages: { ...pages }, baseline: { at: at.toISOString(), commit } };
}

/** One submission's fate: the confirmed changes it carried and IndexNow's answer. */
export interface Submitted {
  updated: Pages;
  removed: readonly string[];
  httpStatus: number | null;
  answer: IndexNowAnswer;
  /** The `Retry-After` of a `rate_limited` answer. */
  retryAfter?: string | null;
}

/**
 * The record after a run. Only what was confirmed AND accepted moves: an
 * accepted update takes the announced version, an accepted removal leaves the
 * record. Everything else keeps its recorded value, so the next run finds it
 * in the difference again. `pending` exists exactly while a submission stays
 * unaccepted, and keeps the time of the first failure.
 */
export function advanceReceipts(
  record: Receipts,
  submitted: readonly Submitted[],
  at: Date,
  commit: string | null,
): Receipts {
  const pages = { ...record.pages };
  const next: Receipts = { schema: 1, origin: record.origin, pages, baseline: record.baseline };
  if (record.receipt) next.receipt = record.receipt;
  const accepted = submitted.filter(({ answer }) => isAccepted(answer));
  for (const { updated, removed } of accepted) {
    Object.assign(pages, updated);
    for (const url of removed) delete pages[url];
  }
  const last = accepted.at(-1);
  if (last)
    next.receipt = {
      at: at.toISOString(),
      commit,
      httpStatus: last.httpStatus as number,
      answer: last.answer,
      updated: accepted.reduce((sum, { updated }) => sum + Object.keys(updated).length, 0),
      removed: accepted.reduce((sum, { removed }) => sum + removed.length, 0),
    };
  const refused = submitted.find(({ answer }) => !isAccepted(answer));
  if (refused) {
    next.pending = {
      since: record.pending?.since ?? at.toISOString(),
      attempts: (record.pending?.attempts ?? 0) + 1,
      answer: refused.answer,
    };
    if (refused.answer === "rate_limited")
      next.pending.until = pauseUntil(refused.retryAfter ?? null, at).toISOString();
  } else if (submitted.length === 0 && record.pending) next.pending = record.pending;
  return next;
}

/** True while a 429's pause still holds: the run sends nothing. */
export const isPaused = (record: Receipts, now: Date) =>
  record.pending?.until !== undefined && Date.parse(record.pending.until) > now.getTime();

/** True once a notification has stayed unaccepted for more than a day. */
export const isOverdue = (record: Receipts, now: Date) =>
  record.pending !== undefined && now.getTime() - Date.parse(record.pending.since) > OVERDUE_MS;

/** What was read from the record's home: the file, or which part is missing. */
export type Stored = { found: true; text: string; sha: string } | { found: false; branch: boolean };
export interface ReceiptStore {
  read(): Promise<Stored>;
  /**
   * Write over exactly what `basis` saw. `false` when GitHub refused that:
   * another writer got there first, or a rule on the branch does not allow it.
   */
  write(text: string, basis: Stored, message: string): Promise<boolean>;
}

/** The record's home: one file on a branch of its own, through GitHub's REST API. */
export function githubReceiptStore(input: {
  fetch: typeof fetch;
  repository: string;
  token: string | undefined;
  file: string;
}): ReceiptStore {
  const api = `https://api.github.com/repos/${input.repository}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await input.fetch(`${api}/${path}`, {
      method,
      headers: {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "matchwire-docs-indexnow",
        ...(input.token ? { Authorization: `Bearer ${input.token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(STORE_TIMEOUT_MS),
    });
    const text = await response.text();
    let value: Record<string, unknown> = {};
    try {
      value = JSON.parse(text) as Record<string, unknown>;
    } catch {}
    return { status: response.status, value };
  };
  // A status alone: a GitHub error body can echo what it was sent.
  const unexpected = (what: string, status: number) =>
    new Error(`receipts: ${what} answered HTTP ${status}`);
  return {
    async read() {
      const file = await call("GET", `contents/${input.file}?ref=${RECEIPTS_BRANCH}`);
      if (file.status === 200 && typeof file.value.content === "string")
        return {
          found: true,
          text: Buffer.from(file.value.content, "base64").toString("utf8"),
          sha: String(file.value.sha),
        };
      if (file.status !== 404) throw unexpected("the record", file.status);
      const ref = await call("GET", `git/ref/heads/${RECEIPTS_BRANCH}`);
      if (ref.status !== 200 && ref.status !== 404) throw unexpected("the branch", ref.status);
      return { found: false, branch: ref.status === 200 };
    },
    async write(text, basis, message) {
      if (basis.found || basis.branch) {
        const put = await call("PUT", `contents/${input.file}`, {
          message,
          content: Buffer.from(text, "utf8").toString("base64"),
          branch: RECEIPTS_BRANCH,
          ...(basis.found ? { sha: basis.sha } : {}),
        });
        if (put.status === 409 || put.status === 422) return false;
        if (put.status !== 200 && put.status !== 201) throw unexpected("the write", put.status);
        return true;
      }
      // No branch yet: a commit with no parent, so the branch holds only receipts.
      const tree = await call("POST", "git/trees", {
        tree: [{ path: input.file, mode: "100644", type: "blob", content: text }],
      });
      if (tree.status !== 201) throw unexpected("the tree", tree.status);
      const commit = await call("POST", "git/commits", {
        message,
        tree: tree.value.sha,
        parents: [],
      });
      if (commit.status !== 201) throw unexpected("the commit", commit.status);
      const ref = await call("POST", "git/refs", {
        ref: `refs/heads/${RECEIPTS_BRANCH}`,
        sha: commit.value.sha,
      });
      if (ref.status === 422) return false;
      if (ref.status !== 201) throw unexpected("the branch", ref.status);
      return true;
    },
  };
}
