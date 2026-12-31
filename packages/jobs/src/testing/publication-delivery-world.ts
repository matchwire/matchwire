import { randomUUID } from "node:crypto";
import { appendJobPublicationEvent, getPublicJobFace, withTransaction } from "@matchwire/db";
import type { TestDatabase } from "@matchwire/db/testing";
import { JOB_POSTING_VERSION } from "@matchwire/schema";
import { sql } from "drizzle-orm";
import type { PublicationFetch } from "../publication-delivery-page";
import type {
  PublicationDestination,
  PublicationDestinationAnswer,
  PublicationDestinationSetup,
  PublicationNotice,
  ReadyPublicationDestination,
} from "../publication-destination";

/**
 * The publication delivery suites' shared world: real jobs whose public face
 * is the real judgement, the real outbox writer, a web that answers a job's
 * public page the way the app does, and destinations that record what they
 * were sent. Nothing here reaches the network.
 */

export const ORIGIN = "https://jobs.example.com";

/** A production deployment that states its public origin: the gate is open. */
export const OPEN_ENV = { NODE_ENV: "production", MW_PUBLIC_WEB_URL: ORIGIN };

export const jobUrl = (jobId: string) => `${ORIGIN}/public/jobs/${jobId}`;

const READY = {
  schemaVersion: JOB_POSTING_VERSION,
  title: "Platform Engineer",
  description: "Design and operate search and matching infrastructure.",
  hiringOrganization: {
    name: "Delivery Test Ltd.",
    address: "5F Test Building, 1-1-1 Roppongi, Minato, Tokyo",
  },
  contact: { email: "careers@delivery.example" },
  employmentType: "FULL_TIME",
  jobLocations: ["JP-13"],
  remote: "hybrid",
  baseSalary: { currency: "JPY", min: 6_000_000, max: 10_000_000, unit: "YEAR" },
  laborConditions: { placeOfWork: "5F Test Building, 1-1-1 Roppongi, Minato, Tokyo" },
};

export async function seedOrganization(db: TestDatabase): Promise<string> {
  const id = randomUUID();
  await db.execute(sql`INSERT INTO organizations (id, name) VALUES (${id}, 'owner')`);
  return id;
}

/** Append the job's current public fact through the ONE outbox writer, as a choke would. */
export async function announce(db: TestDatabase, organizationId: string, jobId: string) {
  return await withTransaction(db, (tx) =>
    appendJobPublicationEvent(tx, { jobId, organizationId }),
  );
}

/** A published, permitted, complete job with an open seat, announced once: its face is `public`. */
export async function seedPublicJob(db: TestDatabase, organizationId: string): Promise<string> {
  const jobId = randomUUID();
  const posting = JSON.stringify(READY);
  await db.execute(sql`INSERT INTO jobs (id, organization_id, title, posting, published_at)
    VALUES (${jobId}, ${organizationId}, 'job', ${posting}::jsonb,
      statement_timestamp() - interval '7 days')`);
  await db.execute(sql`INSERT INTO job_versions (organization_id, job_id, version, posting)
    VALUES (${organizationId}, ${jobId}, 1, ${posting}::jsonb)`);
  await db.execute(sql`INSERT INTO requisitions (organization_id, job_id, state)
    VALUES (${organizationId}, ${jobId}, 'open')`);
  await db.execute(sql`INSERT INTO job_external_publications
    (job_id, organization_id, mode, version, policy_version, original_published_at, valid_through)
    VALUES (${jobId}, ${organizationId}, 'indexable', 1, 1,
      statement_timestamp() - interval '7 days', statement_timestamp() + interval '30 days')`);
  await announce(db, organizationId, jobId);
  return jobId;
}

/** The facts a job's public face is judged from, as the tests move them. */
export type JobChange =
  | "close" // the seat closes — 410
  | "hold" // the seat goes on hold — 200 noindex
  | "open" // the seat reopens
  | "unpublish" // taken off the market — 200 noindex
  | "publish"
  | "expire" // the listing deadline passes — 410
  | "extend"
  | "withdraw" // the external permission is withdrawn — 404
  | "regrant";

/** Move one fact WITHOUT announcing it; pair with {@link announce} to act as a choke does. */
export async function changeJob(db: TestDatabase, jobId: string, change: JobChange) {
  const seat = { close: "closed", hold: "on_hold", open: "open" } as const;
  if (change === "close" || change === "hold" || change === "open") {
    await db.execute(sql`UPDATE requisitions SET state = ${seat[change]} WHERE job_id = ${jobId}`);
  } else if (change === "unpublish" || change === "publish") {
    await db.execute(sql`UPDATE jobs SET published_at =
      CASE WHEN ${change} = 'publish' THEN statement_timestamp() END WHERE id = ${jobId}`);
  } else if (change === "expire" || change === "extend") {
    await db.execute(sql`UPDATE job_external_publications SET valid_through =
      statement_timestamp() + CASE WHEN ${change} = 'extend' THEN interval '30 days'
        ELSE interval '-1 second' END WHERE job_id = ${jobId}`);
  } else {
    const withdrawn = change === "withdraw";
    await db.execute(sql`UPDATE job_external_publications SET version = version + 1,
      mode = ${withdrawn ? "market-only" : "indexable"},
      stop_reason = ${withdrawn ? "withdrawn" : null} WHERE job_id = ${jobId}`);
  }
}

/** One receipt as the suites read it back. */
export interface ReceiptRow {
  destination: string;
  v: number;
  notification: string;
  status: string;
  outcome: string | null;
  attempts: number;
}

export async function receiptsOf(db: TestDatabase, jobId?: string): Promise<ReceiptRow[]> {
  const rows = await db.execute<ReceiptRow & Record<string, unknown>>(sql`
    SELECT destination, public_version AS v, notification, status, last_outcome AS outcome,
      attempts
    FROM job_publication_deliveries
    WHERE ${jobId ?? null}::uuid IS NULL OR job_id = ${jobId ?? null}::uuid
    ORDER BY destination, job_id, public_version`);
  return rows.rows.map((row) => ({ ...row }));
}

/** What the served page answers with, when a test overrides the app's own answer. */
export type ServedOverride = { status: number; robots?: string } | "unreachable";

/** One POST a destination's endpoint received. */
export interface OutboundPost {
  url: string;
  headers: Record<string, string>;
  body: string;
}

/**
 * The deployment's web, as the delivery sees it: a GET of a job's public page
 * answers what the app answers for the job's face NOW — 200 for `public`, 200
 * with `noindex` for `paused`, 410 and 404 (both `noindex`) for `closed` and
 * `absent` — unless a test overrides that job. An outside endpoint answers only
 * when a test stands in for it. Every request is recorded; any other request
 * fails the test that made it.
 */
function page(status: number, robots?: string): Response {
  const headers = new Headers();
  if (robots !== undefined) headers.set("X-Robots-Tag", robots);
  return new Response(null, { status, headers });
}

export function fakeWeb(db: TestDatabase) {
  const requests: string[] = [];
  const posts: OutboundPost[] = [];
  const overrides = new Map<string, ServedOverride>();
  const endpoints = new Map<string, (post: OutboundPost) => Response>();
  const hooks: (() => Promise<void>)[] = [];
  const fetchPage: PublicationFetch = async (url, init) => {
    requests.push(`${init.method} ${url}`);
    const endpoint = init.method === "POST" ? endpoints.get(url) : undefined;
    if (endpoint !== undefined) {
      const post = { url, headers: init.headers ?? {}, body: init.body ?? "" };
      posts.push(post);
      return endpoint(post);
    }
    const jobId = url.startsWith(`${ORIGIN}/public/jobs/`)
      ? url.slice(`${ORIGIN}/public/jobs/`.length)
      : null;
    if (jobId === null || init.method !== "GET") throw new Error(`unexpected request ${url}`);
    await hooks.shift()?.();
    const override = overrides.get(jobId);
    if (override === "unreachable") throw new TypeError("fetch failed");
    if (override !== undefined) return page(override.status, override.robots);
    const face = (await getPublicJobFace(db, jobId)).kind;
    const status = face === "absent" ? 404 : face === "closed" ? 410 : 200;
    return page(status, face === "public" ? undefined : "noindex");
  };
  return {
    fetch: fetchPage,
    requests,
    /** Every POST an {@link answer}ed endpoint received. */
    posts,
    /** Stand in for an outside endpoint: POSTs to exactly `url` get `respond`'s answer. */
    answer: (url: string, respond: (post: OutboundPost) => Response) => endpoints.set(url, respond),
    /** Serve something else for one job's page. */
    serve: (jobId: string, override: ServedOverride) => overrides.set(jobId, override),
    /** Run `hook` inside the next page request, before it is answered. */
    duringNextRequest: (hook: () => Promise<void>) => hooks.push(hook),
  };
}

export interface RecordingDestination {
  destination: PublicationDestination;
  /** Every `send`, as the notices it carried. */
  sends: PublicationNotice[][];
}

/**
 * A destination that records what it is sent. `answer` decides each send
 * (default: accepted); `setup` replaces the whole configuration read.
 */
export function recordingDestination(
  name: PublicationDestination["name"],
  options: {
    answer?: (notices: readonly PublicationNotice[]) => PublicationDestinationAnswer;
    setup?: () => PublicationDestinationSetup | Promise<PublicationDestinationSetup>;
    batchSize?: number;
    admit?: ReadyPublicationDestination["admit"];
  } = {},
): RecordingDestination {
  const sends: PublicationNotice[][] = [];
  const ready: ReadyPublicationDestination = {
    batchSize: options.batchSize ?? 100,
    ...(options.admit && { admit: options.admit }),
    send: async (notices) => {
      sends.push([...notices]);
      return options.answer?.(notices) ?? { outcome: "accepted" };
    },
  };
  return {
    sends,
    destination: {
      name,
      setup: options.setup ?? (() => ({ state: "ready", destination: ready })),
    },
  };
}
