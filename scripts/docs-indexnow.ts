// Tell IndexNow which docs pages changed (docs/decisions/0252). The truth is
// the deployed host, not a release ref: the host serves the version of every
// page (`/api/page-versions`) and, under the key's own name, its key file.
// The key is a secret this run is handed in MW_DOCS_INDEXNOW_KEY (none = a
// notify sends nothing); before anything is sent, one GET of `/<key>.txt`
// shows the host serves that same key. The versions IndexNow last accepted
// live in `<host>.json` on the repository's `indexnow-receipts` branch
// (docs-indexnow-receipts.ts). A run sends the difference — each URL only
// after one anonymous GET showed it in the state it announces — and moves the
// record for what was accepted.
//
//   node scripts/docs-indexnow.ts <plan|notify> --origin <https origin>
//
// `plan` reads and prints what a `notify` would send; it posts and writes
// nothing, and runs without a key (it then says the key file was not checked).
// Both read the record through GitHub's API, so both need
// GITHUB_REPOSITORY (`owner/repo`); `notify` also needs GITHUB_TOKEN to write
// it, and `plan` takes one only where the repository is private. Exit 0
// accepted, or nothing to do — no key, or a host that does not serve the key
// yet; 1 a misconfiguration, an unconfirmed page, a lost write or a
// notification unaccepted for over a day; 2 unusable input — an origin that
// is not a bare https origin, or a record that cannot be reached for want of
// those variables. The key, the token and response bodies are never printed:
// the key appears in the key file's URL and in the submission's body, and
// nowhere else.
// Node built-ins only: the release job runs this without an install.
import process from "node:process";
import { pathToFileURL } from "node:url";
import {
  INDEXNOW_ENDPOINT,
  INDEXNOW_MAX_URLS,
  classifyIndexNowStatus,
  indexNowKeyFilePath,
  indexNowSubmission,
  isIndexNowHostKey,
} from "../packages/schema/src/boundary/indexnow.ts";
import {
  type ReceiptStore,
  type Receipts,
  type Stored,
  type Submitted,
  advanceReceipts,
  baselineReceipts,
  githubReceiptStore,
  isOverdue,
  isPaused,
  readReceipts,
} from "./docs-indexnow-receipts.ts";
import {
  SERVER_ERROR_WAITS_MS,
  bareHttpsOrigin,
  confirms,
  diffPages,
  isAccepted,
  isMisconfigured,
  isRetried,
  readPageList,
} from "./docs-indexnow-rules.ts";

export const READ_TIMEOUT_MS = 10_000;
export const SUBMIT_TIMEOUT_MS = 15_000;
export const CONFIRM_CONCURRENCY = 8;
/** The variable a run is handed this host's key in — the one the docs server reads. */
export const DOCS_INDEXNOW_KEY_VARIABLE = "MW_DOCS_INDEXNOW_KEY";

export interface Io {
  fetch: typeof fetch;
  store: ReceiptStore | null;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  log: (line: string) => void;
}
// GitHub answers the same statuses for a concurrent writer and for a rule
// that refuses the write, so the message names both.
const NOT_WRITTEN =
  "the record was not written: another writer got there first, or a rule on its branch refused it";
type Seen = { status: number; robots: string | null; text: string };

/** One anonymous GET that follows no redirect; a failure is tried once more, then `null`. */
async function read(io: Io, url: string, withBody: boolean): Promise<Seen | null> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await io.fetch(url, {
        redirect: "manual",
        signal: AbortSignal.timeout(READ_TIMEOUT_MS),
      });
      const text = withBody ? await response.text() : "";
      if (!withBody) await response.body?.cancel();
      return { status: response.status, robots: response.headers.get("x-robots-tag"), text };
    } catch {}
  }
  return null;
}

function json(seen: Seen | null): unknown {
  if (seen?.status !== 200) return undefined;
  try {
    return JSON.parse(seen.text);
  } catch {
    return undefined;
  }
}

/** The commit the host says it serves: a SHA, `null` when withheld, `undefined` when unreadable. */
async function deployedCommit(io: Io, origin: string): Promise<string | null | undefined> {
  const body = json(await read(io, `${origin}/api/health`, true));
  if (typeof body !== "object" || body === null || !("commit" in body)) return undefined;
  const { commit } = body;
  if (commit === null) return null;
  return typeof commit === "string" && /^[0-9a-f]{40}$/.test(commit) ? commit : undefined;
}

async function confirmAll(io: Io, change: "updated" | "removed", urls: readonly string[]) {
  const confirmed = new Set<string>();
  const queue = [...urls];
  const worker = async () => {
    for (let url = queue.shift(); url !== undefined; url = queue.shift()) {
      const seen = await read(io, url, false);
      const ok = confirms(change, { status: seen?.status ?? null, robots: seen?.robots ?? null });
      if (ok) confirmed.add(url);
      else io.log(`unconfirmed ${change}: ${url} (HTTP ${seen?.status ?? "none"})`);
    }
  };
  await Promise.all(Array.from({ length: CONFIRM_CONCURRENCY }, worker));
  return confirmed;
}

/** POST one submission; the response body is never read. */
async function submit(io: Io, body: string) {
  for (let attempt = 0; ; attempt += 1) {
    let status: number | null = null;
    let retryAfter: string | null = null;
    try {
      const response = await io.fetch(INDEXNOW_ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(SUBMIT_TIMEOUT_MS),
      });
      status = response.status;
      retryAfter = response.headers.get("retry-after");
      await response.body?.cancel();
    } catch {}
    const answer = status === null ? "server_error" : classifyIndexNowStatus(status);
    io.log(`IndexNow answered ${answer} (HTTP ${status ?? "none"})`);
    const wait = SERVER_ERROR_WAITS_MS[attempt];
    if (!isRetried(answer) || wait === undefined) return { httpStatus: status, answer, retryAfter };
    await io.sleep(wait);
  }
}

/**
 * `keyInput` is the key as the environment states it; it is trimmed the way
 * the docs server trims the same variable, so one value is one key to both.
 */
export async function run(
  mode: "plan" | "notify",
  originInput: string,
  io: Io,
  keyInput: string | undefined,
): Promise<0 | 1 | 2> {
  const origin = bareHttpsOrigin(originInput);
  if (origin === null) return fail(io, 2, "--origin must be a bare https origin");
  const key = keyInput?.trim() ?? "";
  // A notify with no key is off, whatever else it was or was not given.
  if (key === "" && mode === "notify") {
    io.log(`dark: no IndexNow key was given (${DOCS_INDEXNOW_KEY_VARIABLE}); nothing is sent`);
    return 0;
  }
  // A plan that cannot read the record would print the baseline line for a
  // record it never looked for, so it stops where a notify does.
  if (io.store === null)
    return fail(
      io,
      2,
      mode === "notify"
        ? "notify needs GITHUB_REPOSITORY and GITHUB_TOKEN for the record"
        : "plan needs GITHUB_REPOSITORY (owner/repo) to read the record",
    );

  if (key === "") {
    // An operator's machine holds no key; what a notify would send can still be read.
    io.log("key file: not checked (no key was given); this plan only reads");
  } else {
    if (!isIndexNowHostKey(key))
      return fail(io, 1, `${DOCS_INDEXNOW_KEY_VARIABLE} is not an IndexNow key a host may serve`);
    const keyFile = await read(io, `${origin}${indexNowKeyFilePath(key)}`, true);
    if (keyFile?.status === 404) {
      // Every enabling and every replacement passes through here: the secret
      // changes at once, the host is rebuilt minutes later.
      io.log(
        "::warning::docs-indexnow: this host does not serve the key it was given; nothing is sent",
      );
      return 0;
    }
    if (keyFile?.status !== 200)
      return fail(io, 1, `the key file answered HTTP ${keyFile?.status ?? "none"}`);
    if (keyFile.text !== key)
      return fail(io, 1, "the key file is not the key that was given (HTTP 200)");
    io.log("key file: served under the key's own name");
  }

  const commit = await deployedCommit(io, origin);
  if (commit === undefined) return fail(io, 1, "the host's /api/health names no commit");
  const current = readPageList(json(await read(io, `${origin}/api/page-versions`, true)), origin);
  if (current === null) return fail(io, 1, "the host's page list is refused; nothing is sent");
  io.log(`pages served: ${Object.keys(current).length} (commit ${commit ?? "unnamed"})`);

  const stored: Stored = await io.store.read();
  if (!stored.found) {
    if (mode === "plan")
      io.log("baseline: no record yet; a notify would record it and send nothing");
    else {
      const first = baselineReceipts(origin, current, io.now(), commit);
      if (!(await write(io, first, stored, "baseline"))) return fail(io, 1, NOT_WRITTEN);
      io.log("baseline: recorded what is served; nothing is sent");
    }
    return 0;
  }
  const record = readReceipts(stored.text, origin);
  if (record === null) return fail(io, 1, "the record cannot be read; it is left as it is");
  if (isPaused(record, io.now())) {
    io.log(`::warning::docs-indexnow: paused until ${record.pending?.until} (rate_limited)`);
    return isOverdue(record, io.now()) ? fail(io, 1, "unaccepted for over a day") : 0;
  }

  const { updated, removed } = diffPages(record.pages, current);
  const candidates = Object.keys(updated).length + removed.length;
  io.log(`changed: ${Object.keys(updated).length} updated, ${removed.length} removed`);
  if (candidates === 0) {
    // Nothing is left to announce, so an earlier failure has nothing pending.
    if (mode === "notify" && record.pending) {
      const settled = { ...record };
      delete settled.pending;
      if (!(await write(io, settled, stored, "settle"))) return fail(io, 1, NOT_WRITTEN);
    }
    return 0;
  }

  const seenUpdated = await confirmAll(io, "updated", Object.keys(updated));
  const seenRemoved = await confirmAll(io, "removed", removed);
  const unconfirmed = candidates - seenUpdated.size - seenRemoved.size;
  const urls = [...seenUpdated, ...seenRemoved].sort();
  for (const url of urls) io.log(`${seenUpdated.has(url) ? "updated" : "removed"}: ${url}`);
  if (mode === "plan") {
    io.log(`plan: ${urls.length} to send, ${unconfirmed} unconfirmed; nothing was sent`);
    return unconfirmed === 0 ? 0 : 1;
  }
  if ((await deployedCommit(io, origin)) !== commit) {
    io.log("::warning::docs-indexnow: the deployment changed during the run; nothing was sent");
    return 0;
  }

  const submitted: Submitted[] = [];
  for (let start = 0; start < urls.length; start += INDEXNOW_MAX_URLS) {
    const batch = urls.slice(start, start + INDEXNOW_MAX_URLS);
    const submission = indexNowSubmission({ origin, key, urls: batch });
    if (submission === null) return fail(io, 1, "the submission is refused by the wire rules");
    const result = await submit(io, JSON.stringify(submission));
    submitted.push({
      updated: Object.fromEntries(
        batch.filter((url) => seenUpdated.has(url)).map((url) => [url, updated[url] as string]),
      ),
      removed: batch.filter((url) => seenRemoved.has(url)),
      ...result,
    });
    if (!isAccepted(result.answer)) break;
  }
  const next = advanceReceipts(record, submitted, io.now(), commit);
  if (submitted.length > 0 && !(await write(io, next, stored, "receipt")))
    return fail(io, 1, `${NOT_WRITTEN}; the next run sends this difference again`);

  const refused = submitted.find(({ answer }) => !isAccepted(answer));
  if (refused && isMisconfigured(refused.answer))
    return fail(io, 1, `IndexNow refuses this host's submission (${refused.answer})`);
  if (unconfirmed > 0) return fail(io, 1, `${unconfirmed} page(s) were not in the announced state`);
  if (isOverdue(next, io.now())) return fail(io, 1, "unaccepted for over a day");
  if (refused)
    io.log(`::warning::docs-indexnow: not accepted (${refused.answer}); the next run sends it`);
  return 0;
}

function fail<Code extends 1 | 2>(io: Pick<Io, "log">, code: Code, reason: string): Code {
  io.log(`::error::docs-indexnow: ${reason}`);
  return code;
}

function write(io: Io, record: Receipts, basis: Stored, what: string): Promise<boolean> {
  const text = `${JSON.stringify(record, null, 2)}\n`;
  return (io.store as ReceiptStore).write(text, basis, `chore: record docs IndexNow ${what}`);
}

/** The command line: `outside` is what a run reaches the network and the terminal through. */
export async function main(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  outside: Pick<Io, "fetch" | "log"> = {
    fetch,
    log: (line) => void process.stdout.write(`${line}\n`),
  },
): Promise<0 | 1 | 2> {
  const { log } = outside;
  const [mode, flag, origin, ...rest] = argv;
  if ((mode !== "plan" && mode !== "notify") || flag !== "--origin" || !origin || rest.length > 0) {
    log("usage: node scripts/docs-indexnow.ts <plan|notify> --origin <https origin>");
    return 2;
  }
  const repository = env.GITHUB_REPOSITORY ?? "";
  const token = env.GITHUB_TOKEN || undefined;
  const usable = /^[\w.-]+\/[\w.-]+$/.test(repository) && (mode === "plan" || token !== undefined);
  const host = bareHttpsOrigin(origin) === null ? "" : new URL(origin).host;
  const store = usable
    ? githubReceiptStore({ fetch: outside.fetch, repository, token, file: `${host}.json` })
    : null;
  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  try {
    const io = { ...outside, store, now: () => new Date(), sleep };
    return await run(mode, origin, io, env[DOCS_INDEXNOW_KEY_VARIABLE]);
  } catch (error) {
    // Only this file's own messages (a status, never a body) are printed.
    const own = error instanceof Error && error.message.startsWith("receipts: ");
    return fail({ log }, 1, own ? (error as Error).message : "the run failed unexpectedly");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exit(await main(process.argv.slice(2), process.env));
