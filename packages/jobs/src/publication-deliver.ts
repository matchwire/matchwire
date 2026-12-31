import {
  type AnyDb,
  type DueJobPublicationDelivery,
  getPublicJobFace,
  isJobPublicationDestinationRateLimited,
  listDueJobPublicationDeliveries,
  recordJobPublicationDelivery,
} from "@matchwire/db";
import { JOB_PRIORITY, type JobPublicationDeliveryNotification } from "@matchwire/schema";
import { observeServedPage, type PublicationFetch } from "./publication-delivery-page";
import {
  decidePublicationNotice,
  type PublicationDeliveryAttempt,
  publicationDeliveryGate,
  publicJobNoticeUrl,
  type ServedPage,
  servedPageShows,
  settlePublicationDelivery,
} from "./publication-delivery-rules";
import { googleIndexingDestination } from "./publication-destination-google";
import { indexNowDestination } from "./publication-destination-indexnow";
import type {
  PublicationDestination,
  PublicationNotice,
  ReadyPublicationDestination,
} from "./publication-destination";

/**
 * `publication:deliver` — the one consumer of the publication outbox
 * (ADR-0251). Every fire is stateless: what each destination is owed comes
 * from the receipts, what to say comes from the job's public face read NOW,
 * and a notice leaves only after the served page showed that state.
 *
 * The destinations are independent. Each one's work is wrapped on its own, so
 * a destination that is not configured, is misconfigured, is refused, is rate
 * limited or throws leaves the other's fire exactly as it would have been.
 *
 * The product does not depend on any of this. The task reads the public face
 * and the receipts and writes only receipts: a fire that never runs, or whose
 * every notice fails, changes no page, no sitemap and no write.
 */

/** The Graphile task identifier (crontab + task list). */
export const PUBLICATION_DELIVER_TASK = "publication:deliver";

/** Cron cadence in minutes — the expiry sweep's, so a reached deadline's notice follows its event. */
export const PUBLICATION_DELIVER_CRON_MINUTES = 5;

/**
 * The fires' own queue: Graphile runs one job of a named queue at a time, so
 * two fires never work the same candidates side by side.
 */
export const PUBLICATION_DELIVER_QUEUE = "publication_deliver";

/**
 * One attempt per fire (`max=1`): a fire that fails is not retried — the next
 * fire is the retry, and it re-derives everything from the receipts.
 */
export const PUBLICATION_DELIVER_CRON = `*/${PUBLICATION_DELIVER_CRON_MINUTES} * * * * ${PUBLICATION_DELIVER_TASK} ?priority=${JOB_PRIORITY.sweep}&max=1&queue=${PUBLICATION_DELIVER_QUEUE}`;

/** One fire takes at most this many candidates per destination. */
export const PUBLICATION_DELIVER_MAX_CANDIDATES = 100;

/** A fire starts no new candidate after this long; what it already confirmed is still sent. */
export const PUBLICATION_DELIVER_BUDGET_MS = 4 * 60_000;

/** The registered destinations, in the order a fire works them. */
export const PUBLICATION_DESTINATIONS: readonly PublicationDestination[] = [
  indexNowDestination,
  googleIndexingDestination,
];

/** What one destination's fire did, as counts by word — no URL, id or value. */
export type PublicationDeliverTally = Record<string, number>;

export interface PublicationDeliverResult {
  /** One entry per destination that did anything; a dark destination has none. */
  tallies: Record<string, PublicationDeliverTally>;
  /** The class name of what a destination's fire threw — a name, never its message. */
  thrown: Record<string, string>;
}

/** The tally words that fail the fire: a human has something to look at. */
const ATTENTION_WORDS = ["unauthorized", "misconfigured", "failed", "error"] as const;

function tallyLine(name: string, tally: PublicationDeliverTally): string {
  const words = Object.keys(tally)
    .sort()
    .map((word) => `${word}=${tally[word]}`);
  return `${name} ${words.join(" ")}`;
}

/**
 * Thrown AFTER every receipt of the fire was written, when a destination was
 * unauthorized or misconfigured, gave up on a notice, or threw. The message is
 * destination names, vocabulary words and counts — never a URL, a key, a
 * token or a response body — so it is safe wherever job errors are reported.
 */
export class PublicationDeliveryAttentionError extends Error {
  override name = "PublicationDeliveryAttentionError";
  constructor(readonly result: PublicationDeliverResult) {
    const lines = Object.entries(result.tallies)
      .filter(([, tally]) => ATTENTION_WORDS.some((word) => (tally[word] ?? 0) > 0))
      .map(([name, tally]) => {
        const thrown = result.thrown[name];
        return tallyLine(name, tally) + (thrown === undefined ? "" : ` (${thrown})`);
      });
    super(`${PUBLICATION_DELIVER_TASK} needs attention: ${lines.join("; ")}`);
  }
}

export interface PublicationDeliverDeps {
  env?: Record<string, string | undefined>;
  destinations?: readonly PublicationDestination[];
  fetch?: PublicationFetch;
  /** Milliseconds clock for the time budget. */
  now?: () => number;
  /** Jitter source, 0 ≤ value < 1. */
  random?: () => number;
  /** Receives one line per destination that did anything. */
  log?: (line: string) => void;
  maxCandidates?: number;
}

// nosemgrep: rules_lgpl_javascript_ssrf_rule-node-ssrf -- URLs are this deployment's own job pages, refused otherwise (2026-12-14)
const globalFetch: PublicationFetch = (url, init) => fetch(url, init);

interface Fire {
  db: AnyDb;
  origin: string;
  fetch: PublicationFetch;
  random: () => number;
  isOutOfTime: () => boolean;
  maxCandidates: number;
  /** One GET per job per fire, whichever destination asks first. */
  pages: Map<string, ServedPage | null>;
}

/** Settle one candidate's receipt; `attempt` is `null` when the destination needs no notice. */
type WriteReceipt = (
  candidate: DueJobPublicationDelivery,
  notification: JobPublicationDeliveryNotification,
  attempt: PublicationDeliveryAttempt | null,
) => Promise<void>;

interface Confirmed {
  candidate: DueJobPublicationDelivery;
  notice: PublicationNotice;
}

async function deliverTo(
  fire: Fire,
  destination: PublicationDestination,
  context: Parameters<PublicationDestination["setup"]>[0],
  count: (word: string) => void,
): Promise<void> {
  const setup = await destination.setup(context);
  if (setup.state === "dark") return;
  if (setup.state === "misconfigured") return count("misconfigured");
  // The wait a destination asked for is the destination's: no call until it passes.
  if (await isJobPublicationDestinationRateLimited(fire.db, destination.name)) return;

  const write: WriteReceipt = async (candidate, notification, attempt) => {
    const settled =
      attempt === null
        ? { status: "unneeded" as const, attempts: candidate.attempts }
        : settlePublicationDelivery(candidate.attempts, attempt, fire.random());
    const stored = await recordJobPublicationDelivery(fire.db, {
      destination: destination.name,
      jobId: candidate.jobId,
      organizationId: candidate.organizationId,
      publicVersion: candidate.publicVersion,
      notification,
      outcome: attempt?.outcome ?? null,
      ...settled,
    });
    count(attempt?.outcome ?? "unneeded");
    if (stored === "failed") count("failed");
  };

  const due = await listDueJobPublicationDeliveries(fire.db, {
    destination: destination.name,
    limit: fire.maxCandidates,
  });
  const ready = setup.destination;
  let batch: Confirmed[] = [];
  /** Send what is confirmed so far; `false` when the destination said to stop asking. */
  const flush = async (): Promise<boolean> => {
    if (batch.length === 0) return true;
    const sent = batch;
    batch = [];
    const answer = await ready.send(sent.map(({ notice }) => notice));
    for (const { candidate, notice } of sent) {
      await write(candidate, notice.notification, answer);
    }
    // Either answer is about the destination, not the URL.
    return answer.outcome !== "rate_limited" && answer.outcome !== "unauthorized";
  };
  for (const candidate of due) {
    // Out of time: nothing new is started; what is already confirmed still leaves.
    if (fire.isOutOfTime()) break;
    const confirmed = await confirmCandidate(fire, ready, candidate, write);
    if (confirmed === null) continue;
    batch.push(confirmed);
    if (batch.length >= ready.batchSize && !(await flush())) return;
  }
  await flush();
}

/**
 * Decide one candidate: the face is read now; a notice this destination does
 * not need is settled `unneeded`; a URL that is not this deployment's public
 * job page is refused; a page that does not show the state leaves the job
 * owed. Returns the notice to send, or `null` after writing why there is none
 * (`later` writes nothing at all).
 */
async function confirmCandidate(
  fire: Fire,
  destination: ReadyPublicationDestination,
  candidate: DueJobPublicationDelivery,
  write: WriteReceipt,
): Promise<Confirmed | null> {
  const face = await getPublicJobFace(fire.db, candidate.jobId);
  const { notification, needed } = decidePublicationNotice(face.kind, candidate.lastAccepted);
  const verdict = needed ? (destination.admit?.({ notification, face }) ?? "send") : "unneeded";
  if (verdict === "later") return null;
  if (verdict === "unneeded") {
    await write(candidate, notification, null);
    return null;
  }
  const url = publicJobNoticeUrl(fire.origin, candidate.jobId);
  if (url === null) {
    await write(candidate, notification, { outcome: "url_refused" });
    return null;
  }
  if (!fire.pages.has(candidate.jobId)) {
    fire.pages.set(candidate.jobId, await observeServedPage(fire.fetch, url));
  }
  if (!servedPageShows(notification, fire.pages.get(candidate.jobId) ?? null)) {
    await write(candidate, notification, { outcome: "page_unconfirmed" });
    return null;
  }
  return { candidate, notice: { url, notification } };
}

/**
 * Run one fire. Resolves with what each destination did; rejects with
 * {@link PublicationDeliveryAttentionError} — after every receipt is written —
 * when a destination needs a human. A deployment whose gate is closed, and a
 * destination that is not configured, do nothing and say nothing.
 */
export async function runPublicationDeliver(
  db: AnyDb,
  deps: PublicationDeliverDeps = {},
): Promise<PublicationDeliverResult> {
  const env = deps.env ?? process.env;
  const result: PublicationDeliverResult = { tallies: {}, thrown: {} };
  const gate = publicationDeliveryGate(env);
  if (!gate.open) return result;
  const now = deps.now ?? Date.now;
  const startedAt = now();
  const fire: Fire = {
    db,
    origin: gate.origin,
    fetch: deps.fetch ?? globalFetch,
    random: deps.random ?? Math.random,
    isOutOfTime: () => now() - startedAt >= PUBLICATION_DELIVER_BUDGET_MS,
    maxCandidates: deps.maxCandidates ?? PUBLICATION_DELIVER_MAX_CANDIDATES,
    pages: new Map(),
  };
  for (const destination of deps.destinations ?? PUBLICATION_DESTINATIONS) {
    const tally: PublicationDeliverTally = {};
    const count = (word: string) => {
      tally[word] = (tally[word] ?? 0) + 1;
    };
    try {
      const context = { env, origin: fire.origin, fetch: fire.fetch, db, now: new Date(now()) };
      await deliverTo(fire, destination, context, count);
    } catch (error) {
      // The thrown value may quote a URL or a credential: only its class name is kept.
      count("error");
      result.thrown[destination.name] = error instanceof Error ? error.name : typeof error;
    }
    if (Object.keys(tally).length === 0) continue;
    result.tallies[destination.name] = tally;
    deps.log?.(`${PUBLICATION_DELIVER_TASK} ${tallyLine(destination.name, tally)}`);
  }
  const needsAttention = Object.values(result.tallies).some((tally) =>
    ATTENTION_WORDS.some((word) => (tally[word] ?? 0) > 0),
  );
  if (needsAttention) throw new PublicationDeliveryAttentionError(result);
  return result;
}
