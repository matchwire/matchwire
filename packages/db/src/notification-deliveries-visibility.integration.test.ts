import {
  CANDIDATE_PROFILE_VERSION,
  type CandidateProfile,
  type NotificationChannel,
  NOTIFICATION_EVENT_VERSION,
  type OrgMemberRole,
  POST_MESSAGE_INPUT_VERSION,
} from "@matchwire/schema";
import { desc, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { answerAgreement, recordAgreement } from "./agreements";
import { grantConsent } from "./consent";
import { getEmployerThread, readEmployerThreadRecord, staffInboxViewer } from "./employer-inbox";
import { answerProposal, proposeJobs } from "./interests";
import { setJobAssigneeOnly } from "./job-posting";
import { saveJobPeople } from "./job-staff";
import { setMaterialDisclosurePolicy } from "./material-disclosure";
import { findOpenThreadForPair, postMessage, switchThreadTopic } from "./messaging";
import {
  inAppChannel,
  listNotificationDeliveriesPage,
  type NotificationDeliveryReader,
  notificationDeliveryServedToEveryJobReader,
  publishNotification,
} from "./notifications";
import { removeOrgMember } from "./org";
import { recordPersonWebhookAttemptOutcome } from "./person-webhook-delivery";
import { requestProposal } from "./proposal-requests";
import { createPersonWebhookEndpoint } from "./person-webhook-endpoints";
import {
  notificationDeliveries,
  organizations,
  orgMemberships,
  type Person,
  personWebhookDeliveries,
  persons,
  messages,
  profileImportSources,
  threadTopics,
} from "./schema";
import {
  createTestDb,
  first,
  reachMutualForTest,
  seedConversationInterviewSlotForTest,
  seedEngineExposure,
  seedJob,
  type TestDb,
  truncateAll,
} from "./testing/harness";
import { type Transaction, withTransaction } from "./transaction";
import { WEBHOOK_AUTO_DISABLE_THRESHOLD } from "./webhook-transport";

/**
 * The delivery log's employer-face read answers a staff reader with the rows
 * whose record exists for them (ADR-0149): a row on a job kept to its
 * assignees, on a seat for terms agreed in that job's chat, or written while
 * a chat was on that job is absent for everyone the job is absent for, and
 * every other row is returned to every reader as before. A row that names
 * the organization — a proposal's, a materials opening's — is judged by the
 * one seat its fire point handed over, and so is a row about an endpoint —
 * which, naming no seat, is nobody's. A row about a line of a chat — a
 * message, an answer to agreed terms, a request for another job (ADR-0231) —
 * is returned to the readers whose own page of the chat holds that line, on
 * both channels alike and whatever instant the row itself carries, and a row
 * of those kinds whose key names no such line of the chat is nobody's. A
 * job's endpoint is read by every reader of the job, so the read that asks
 * whether every one of them is served a row answers no for a row any of them
 * is withheld (ADR-0149).
 */

const resume = {
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Test Person" },
  mobility: "open_to_move",
  openToWork: true,
};
/** A resume a job can be proposed against: something to read, and a place the person would work. */
const proposableResume = {
  ...resume,
  work: [{ name: "Acme", position: "Developer" }],
  desiredLocations: ["JP-13"],
  mobility: "open_to_move",
  openToWork: true,
};
const HOUR = 60 * 60 * 1000;

/** What a delivery row is about, as the world below made it. */
const SHAPES = [
  /** The kept job's own pair: mutual interest, a line in its chat, a slot on its seat. */
  "kept_job",
  /** Terms agreed in the kept job's chat: the record, a line on that topic, a slot on their seat. */
  "kept_terms",
  /** A chat on a job everyone sees, before its topic turned to the kept job. */
  "turned_before",
  /** The same chat while the kept job was its topic. */
  "turned_during",
  /** The same chat after its topic turned to another job everyone sees. */
  "turned_after",
  /** A job everyone sees: its pair, a line, a slot. */
  "open_job",
  /** Terms agreed in that job's chat: the record, a line, a slot on their seat. */
  "open_terms",
  /** Proposals whose delivery is keyed on the kept job: it alone, it ahead of a job everyone sees, it with terms. */
  "proposal_kept",
  /** Proposals keyed on a job everyone sees: it alone, it ahead of the kept job. */
  "proposal_open",
  /** A proposal of terms alone, before the pair has a chat. */
  "proposal_terms",
  /** Terms proposed alone and taken up by a person whose chat is on the kept job, beside that pair's own rows. */
  "proposal_terms_kept",
  /** Materials a milestone on the kept job opened, beside that pair's own rows. */
  "materials_kept",
  /** Materials a milestone on a job everyone sees opened, beside that pair's own rows. */
  "materials_open",
  /** A proposal's row and a materials row that name no seat, as they were written before they carried one. */
  "seatless",
  /** A person's own endpoint, stopped while it carried a notice of the kept job: the row names no seat. */
  "endpoint_person",
  /** An endpoint that stopped, naming the kept job as its seat. */
  "endpoint_kept",
  /** An endpoint that stopped, naming a job everyone sees as its seat. */
  "endpoint_open",
  /** An endpoint that stopped and names no seat, addressed to the staff member who made it. */
  "endpoint_seatless",
  /** A row about the organization itself: no job, no chat, no seat. */
  "no_record",
  /** Rows whose job, chat, terms or selection record no longer exists. */
  "record_gone",
] as const;
type Shape = (typeof SHAPES)[number];

const HIDDEN_WITH_THE_JOB: readonly Shape[] = [
  "kept_job",
  "kept_terms",
  "turned_during",
  "proposal_kept",
  "proposal_terms_kept",
  "materials_kept",
  "endpoint_kept",
];
/** Rows the employer face hands to nobody. */
const NOBODYS: readonly Shape[] = [
  "seatless",
  "endpoint_person",
  "endpoint_seatless",
  "record_gone",
];
const without = (...hidden: readonly Shape[]) => SHAPES.filter((shape) => !hidden.includes(shape));

let t: TestDb;
let organizationId: string;
const context = () => ({ organizationId });
let owner: Person;
let outsider: Person;
let admin: Person;
/** The person the rows written before a seat was carried are addressed to. */
const seatlessRecipient = crypto.randomUUID();
/** The person whose own endpoint stopped, and a person who has none. */
let endpointOwner: Person;
let otherPerson: Person;
/** Every delivery row of the organization, by the shape that wrote it. */
const shapeOf = new Map<string, Shape>();

async function seedPerson(name: string, profile: object = resume): Promise<Person> {
  return first(
    await t.db
      .insert(persons)
      .values({ name, resume: profile as CandidateProfile })
      .returning(),
  );
}

async function seedMember(name: string, role: OrgMemberRole = "member"): Promise<Person> {
  const person = await seedPerson(name);
  await t.db.insert(orgMemberships).values({ organizationId, personId: person.id, role });
  return person;
}

/** A later row is later on the clock that orders a chat. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

/** Run `write`, and file every delivery row it left under `shape`. */
async function as(shape: Shape, write: () => Promise<unknown>): Promise<void> {
  await tick();
  await write();
  await tick();
  const rows = await t.db
    .select({ id: notificationDeliveries.id })
    .from(notificationDeliveries)
    .where(eq(notificationDeliveries.organizationId, organizationId));
  const filed = rows.filter((row) => !shapeOf.has(row.id));
  expect(filed.length, `${shape} wrote no delivery`).toBeGreaterThan(0);
  for (const row of filed) shapeOf.set(row.id, shape);
}

async function chatOf(person: Person): Promise<string> {
  const room = await findOpenThreadForPair(t.db, { organizationId, personId: person.id });
  if (room === undefined) throw new Error("the pair holds no chat");
  return room.id;
}

const line = async (person: Person) =>
  await postMessage(
    t.db,
    {
      schemaVersion: POST_MESSAGE_INPUT_VERSION,
      threadId: await chatOf(person),
      senderPersonId: person.id,
      body: "Best regards!",
    },
    "candidate",
  );

const mutual = (person: Person, jobId: string) =>
  reachMutualForTest(t.db, { personId: person.id, jobId, employerToken: owner.subjectToken });

/** The terms recorded in the person's chat and answered, a line on that topic, and a slot on their seat. */
async function agree(person: Person): Promise<void> {
  const { agreementId } = await recordAgreement(t.db, context(), {
    actorPersonId: owner.id,
    threadId: await chatOf(person),
  });
  await answerAgreement(t.db, {
    personToken: person.subjectToken,
    agreementId,
    answer: "proceed",
  });
  await tick();
  await line(person);
  await seedConversationInterviewSlotForTest(t.db, context(), {
    topic: { kind: "agreement", agreementId },
    personId: person.id,
    startsAt: new Date(Date.now() + 48 * HOUR),
  });
}

/** One proposal by the kept job's assignee to a fresh person the organization was shown on `premiseJobId`. */
async function propose(
  premiseJobId: string,
  proposal: { jobIds: readonly string[]; terms?: boolean },
): Promise<Person> {
  const person = await seedPerson("Proposal Candidate", proposableResume);
  await seedEngineExposure(t.db, context(), {
    personToken: person.subjectToken,
    jobId: premiseJobId,
  });
  await proposeJobs(t.db, context(), {
    actorToken: owner.subjectToken,
    personToken: person.subjectToken,
    viewer: { side: "staff", personId: owner.id },
    ...proposal,
  });
  return person;
}

/** A person whose document opens at a match, already seen in full by the organization. */
async function seedPersonWithMaterial(name: string): Promise<Person> {
  const person = await seedPerson(name);
  const material = first(
    await t.db
      .insert(profileImportSources)
      .values({
        personId: person.id,
        kind: "file_document",
        ref: "imports/test/resume.pdf",
        label: "Resume.pdf",
        status: "drafted",
      })
      .returning(),
  );
  await setMaterialDisclosurePolicy(t.db, {
    personId: person.id,
    actorPersonId: person.id,
    materialId: material.id,
    policy: "on_match",
  });
  await grantConsent(t.db, {
    personId: person.id,
    actorPersonId: person.id,
    granteeOrganizationId: organizationId,
    level: "full",
  });
  return person;
}

const rowsOfKind = async (kind: string, recipientToken: string) =>
  (
    await t.db
      .select()
      .from(notificationDeliveries)
      .where(eq(notificationDeliveries.recipientToken, recipientToken))
  ).filter((row) => row.kind === kind);

async function pairOn(jobId: string, person: Person): Promise<void> {
  await mutual(person, jobId);
  await tick();
  await line(person);
  await seedConversationInterviewSlotForTest(t.db, context(), {
    topic: { kind: "job", jobId },
    personId: person.id,
    startsAt: new Date(Date.now() + 24 * HOUR),
  });
}

beforeAll(async () => {
  t = await createTestDb();
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "Delivery Ltd." }).returning(),
  ).id;
  owner = await seedMember("Ichiro Assignee");
  outsider = await seedMember("Jiro Unassigned");
  admin = await seedMember("Saburo Admin", "admin");
  const staff = { owners: [owner.id], interviewers: [] };
  const openJobId = await seedJob(t.db, organizationId, {
    title: "Open Role",
    publishedAt: new Date(),
  });
  const laterJobId = await seedJob(t.db, organizationId, {
    title: "Later Role",
    publishedAt: new Date(),
  });
  const keptJobId = await seedJob(t.db, organizationId, {
    title: "Kept Role",
    publishedAt: new Date(),
  });
  for (const jobId of [openJobId, laterJobId, keptJobId]) {
    await saveJobPeople(t.db, context(), { jobId, actorPersonId: null, people: staff });
  }
  await setJobAssigneeOnly(t.db, context(), {
    jobId: keptJobId,
    assigneeOnly: true,
    actorPersonId: owner.id,
  });

  const keptPerson = await seedPerson("Private Candidate One");
  await as("kept_job", () => pairOn(keptJobId, keptPerson));
  const keptTermsPerson = await seedPerson("Private Agreement Candidate");
  await as("kept_job", () => mutual(keptTermsPerson, keptJobId));
  await as("kept_terms", () => agree(keptTermsPerson));

  const turning = await seedPerson("Topic Change Candidate");
  await as("turned_before", () => pairOn(openJobId, turning));
  await as("turned_during", async () => {
    await mutual(turning, keptJobId);
    await tick();
    await line(turning);
  });
  await as("turned_after", async () => {
    await mutual(turning, laterJobId);
    await tick();
    await line(turning);
  });

  const openPerson = await seedPerson("Public Applicant");
  await as("open_job", () => pairOn(openJobId, openPerson));
  await as("open_terms", () => agree(openPerson));

  // Every proposal below is made after the kept job was kept to its assignees.
  await as("proposal_kept", async () => {
    const proposed = [
      await propose(keptJobId, { jobIds: [keptJobId] }),
      await propose(keptJobId, { jobIds: [keptJobId, openJobId] }),
      await propose(keptJobId, { jobIds: [keptJobId], terms: true }),
    ];
    for (const person of proposed) {
      const [row] = await rowsOfKind("proposal_received", person.subjectToken);
      // The seat is the delivery's alone: the webhook's axis stays empty.
      expect(row).toMatchObject({ seatJobId: keptJobId, seatAgreementId: null, jobId: null });
    }
  });
  await as("proposal_open", async () => {
    const proposed = [
      await propose(openJobId, { jobIds: [openJobId] }),
      await propose(openJobId, { jobIds: [openJobId, keptJobId] }),
    ];
    for (const person of proposed) {
      const [row] = await rowsOfKind("proposal_received", person.subjectToken);
      expect(row).toMatchObject({ seatJobId: openJobId, seatAgreementId: null, jobId: null });
    }
  });
  await as("proposal_terms", async () => {
    const person = await propose(openJobId, { jobIds: [], terms: true });
    const [row] = await rowsOfKind("proposal_received", person.subjectToken);
    expect(row).toMatchObject({ seatJobId: null, jobId: null });
    expect(row?.dedupeKey?.endsWith(`:${row?.seatAgreementId}`)).toBe(true);
  });
  await as("proposal_terms_kept", async () => {
    const person = await seedPerson("Private Terms Candidate", proposableResume);
    await mutual(person, keptJobId);
    const proposed = await proposeJobs(t.db, context(), {
      actorToken: owner.subjectToken,
      personToken: person.subjectToken,
      viewer: { side: "staff", personId: owner.id },
      jobIds: [],
      terms: true,
    });
    const agreementId = proposed.terms?.agreementId as string;
    // The answer makes the terms the topic of the pair's chat — the kept job's.
    await answerProposal(t.db, {
      organizationId,
      personToken: person.subjectToken,
      agreementId,
      answer: "interested",
    });
    const [row] = await rowsOfKind("proposal_received", person.subjectToken);
    expect(row).toMatchObject({ seatJobId: null, seatAgreementId: agreementId });
  });
  for (const [shape, jobId] of [
    ["materials_kept", keptJobId],
    ["materials_open", openJobId],
  ] as const) {
    const person = await seedPersonWithMaterial(`Materials Candidate ${shape}`);
    await as(shape, () => mutual(person, jobId));
    const opened = await rowsOfKind("material_disclosure_opened", person.subjectToken);
    expect(opened, shape).toHaveLength(1);
    expect(opened[0], shape).toMatchObject({
      seatJobId: jobId,
      seatAgreementId: null,
      jobId: null,
    });
  }
  await as("seatless", async () => {
    await t.db.insert(notificationDeliveries).values(
      (["proposal_received", "material_disclosure_opened"] as const).map((kind) => ({
        provenance: "observed" as const,
        occurredAt: new Date(),
        organizationId,
        recipientToken: seatlessRecipient,
        kind,
        channel: "in_app" as const,
        subjectKind: "organization" as const,
        subjectRef: organizationId,
      })),
    );
  });

  // The person's endpoint fails on a notice of the kept job until the breaker trips.
  endpointOwner = keptPerson;
  otherPerson = openPerson;
  await as("endpoint_person", async () => {
    const { endpoint } = await createPersonWebhookEndpoint(t.db, endpointOwner.id, {
      url: "https://hooks.example.com/person",
    });
    const notice = first(
      await t.db
        .select()
        .from(notificationDeliveries)
        .where(eq(notificationDeliveries.recipientToken, endpointOwner.subjectToken)),
    );
    expect(notice.jobId).toBe(keptJobId);
    const attempt = first(
      await t.db
        .insert(personWebhookDeliveries)
        .values({ endpointId: endpoint.id, notificationDeliveryId: notice.id })
        .returning(),
    );
    for (let failure = 0; failure < WEBHOOK_AUTO_DISABLE_THRESHOLD; failure += 1) {
      await recordPersonWebhookAttemptOutcome(t.db, attempt.id, {
        kind: "permanent",
        error: "gone",
      });
    }
    const [row] = await rowsOfKind("webhook_endpoint_disabled", endpointOwner.subjectToken);
    expect(row).toMatchObject({
      subjectKind: "webhook_endpoint",
      subjectRef: endpoint.id,
      seatJobId: null,
      seatAgreementId: null,
      jobId: null,
    });
  });
  // No fire point of this tree names an endpoint's job; the seam takes the event a module would hand it.
  const endpointStopped = (seatJobId?: string) =>
    publishNotification(t.db, {
      schemaVersion: NOTIFICATION_EVENT_VERSION,
      addressedTo: "candidate",
      kind: "webhook_endpoint_disabled",
      organizationId,
      recipientToken: owner.subjectToken,
      subject: {
        kind: "webhook_endpoint",
        ref: crypto.randomUUID(),
        ...(seatJobId !== undefined && { seat: { kind: "job" as const, ref: seatJobId } }),
      },
      occurredAt: new Date(),
    });
  await as("endpoint_kept", () => endpointStopped(keptJobId));
  await as("endpoint_open", () => endpointStopped(openJobId));
  await as("endpoint_seatless", () => endpointStopped());

  const KIND_OF = {
    organization: "profile_view",
    job: "job_published",
    thread: "message_received",
    agreement: "agreement_recorded",
    candidacy: "candidacy_stage_changed",
  } as const;
  const publish = (kind: keyof typeof KIND_OF, ref: string) =>
    publishNotification(t.db, {
      schemaVersion: NOTIFICATION_EVENT_VERSION,
      addressedTo: KIND_OF[kind] === "job_published" ? "staff" : "candidate",
      kind: KIND_OF[kind],
      organizationId,
      recipientToken: crypto.randomUUID(),
      subject: { kind, ref },
      occurredAt: new Date(),
    });
  await as("no_record", () => publish("organization", organizationId));
  await as("record_gone", async () => {
    for (const kind of ["job", "thread", "agreement", "candidacy"] as const) {
      await publish(kind, crypto.randomUUID());
    }
    // An endpoint whose job is gone.
    await endpointStopped(crypto.randomUUID());
    // A selection record erased with its person, on a job that stays: the row keeps the job.
    await t.db.insert(notificationDeliveries).values({
      provenance: "observed",
      occurredAt: new Date(),
      organizationId,
      recipientToken: crypto.randomUUID(),
      kind: "candidacy_stage_changed",
      channel: "in_app",
      subjectKind: "candidacy",
      subjectRef: crypto.randomUUID(),
      jobId: openJobId,
    });
  });
});
afterAll(async () => {
  await t.drop();
});

/** Every page of the organization's log as `reader`, in the order served. */
async function logAs(reader: NotificationDeliveryReader, limit = 100): Promise<string[][]> {
  const pages: string[][] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await listNotificationDeliveriesPage(t.db, {
      limit,
      organizationId,
      reader,
      ...(cursor !== undefined && { cursor }),
    });
    pages.push(page.entries.map((entry) => entry.id));
    if (page.nextCursor === null) return pages;
    cursor = page.nextCursor;
  }
}

/** The rows of `shapes`, as the set a reader of exactly those is served. */
const rowsOf = (shapes: readonly Shape[]) =>
  [...shapeOf].flatMap(([id, shape]) => (shapes.includes(shape) ? [id] : [])).sort();

/** How many rows of each shape a served set holds, beside how many the world wrote. */
function tally(ids: readonly string[]): Record<string, string> {
  return Object.fromEntries(
    SHAPES.map((shape) => [
      shape,
      `${ids.filter((id) => shapeOf.get(id) === shape).length}/${rowsOf([shape]).length}`,
    ]),
  );
}

describe("the organization's delivery log, by reader", () => {
  it("the world wrote every shape, and the rules have rows to answer", () => {
    for (const shape of SHAPES) expect(rowsOf([shape]).length, shape).toBeGreaterThan(0);
    expect(rowsOf(["record_gone"])).toHaveLength(6);
  });

  it.each([
    ["the kept job's assignee", () => ({ personId: owner.id }), without(...NOBODYS)],
    [
      "a member without an assignment",
      () => ({ personId: outsider.id }),
      without(...HIDDEN_WITH_THE_JOB, ...NOBODYS),
    ],
    [
      "an admin while an assignee remains",
      () => ({ personId: admin.id }),
      without(...HIDDEN_WITH_THE_JOB, ...NOBODYS),
    ],
    [
      "a reader bound to nobody",
      () => ({ personId: null }),
      without(...HIDDEN_WITH_THE_JOB, ...NOBODYS),
    ],
  ] as const)(
    "%s is served the rows of the records that exist for them",
    async (_label, reader, shapes) => {
      const served = (await logAs(reader())).flat();
      expect(tally(served)).toEqual(tally(rowsOf(shapes)));
      expect([...served].sort()).toEqual(rowsOf(shapes));
    },
  );

  it("a page fills with the rows the reader is served, and the cursor walks the rest without a gap or a repeat", async () => {
    const reader = { personId: outsider.id };
    const whole = (await logAs(reader)).flat();
    const pages = await logAs(reader, 2);
    // Rows withheld from this reader sit between the served ones in the log's order.
    expect(pages.length).toBeGreaterThan(2);
    for (const page of pages.slice(0, -1)) expect(page).toHaveLength(2);
    expect(pages.flat()).toEqual(whole);
    expect(new Set(whole).size).toBe(whole.length);
  });

  it("a raw recipient filter includes staff notices and an unfiltered read includes every row", async () => {
    const everything = await listNotificationDeliveriesPage(t.db, { limit: 100 });
    expect(everything.entries.map((entry) => entry.id).sort()).toEqual(rowsOf(SHAPES));
    const addressed = await t.db
      .select({ id: notificationDeliveries.id })
      .from(notificationDeliveries)
      .where(eq(notificationDeliveries.recipientToken, owner.subjectToken));
    expect(addressed.length).toBeGreaterThan(0);
    const own = await listNotificationDeliveriesPage(t.db, {
      limit: 100,
      recipientToken: owner.subjectToken,
    });
    expect(own.entries.map((entry) => entry.id).sort()).toEqual(
      addressed.map((row) => row.id).sort(),
    );
    // The rows that name no seat are still their recipient's own.
    const seatless = await listNotificationDeliveriesPage(t.db, {
      limit: 100,
      recipientToken: seatlessRecipient,
    });
    expect(seatless.entries.map((entry) => entry.id).sort()).toEqual(rowsOf(["seatless"]));
    // So is the row of a person's own endpoint, and it is no other person's.
    const [stopped] = rowsOf(["endpoint_person"]);
    const servedTo = async (person: Person) =>
      (
        await listNotificationDeliveriesPage(t.db, {
          limit: 100,
          recipientToken: person.subjectToken,
        })
      ).entries.map((entry) => entry.id);
    expect(await servedTo(endpointOwner)).toContain(stopped);
    expect(await servedTo(otherPerson)).not.toContain(stopped);
  });

  // Last: the assignee's departure changes the world the rows above read.
  it("once the last assignee has left, the admin is served the kept job's rows too", async () => {
    await removeOrgMember(t.db, context(), { personId: owner.id });
    const served = (await logAs({ personId: admin.id })).flat();
    expect(tally(served)).toEqual(tally(rowsOf(without(...NOBODYS))));
    const outside = (await logAs({ personId: outsider.id })).flat();
    expect(tally(outside)).toEqual(tally(rowsOf(without(...HIDDEN_WITH_THE_JOB, ...NOBODYS))));
  });
});

// After the log above: each test here clears the database and builds its own organization.
describe("a row about a line of a chat, by the reader's page of the chat", () => {
  let assignee: Person;
  let colleague: Person;
  let manager: Person;
  let candidate: Person;
  let topicJobId: string;
  let keptJobId: string;
  let visibleJobIds: string[];
  let threadId: string;
  let clock: Date;

  /** A second channel beside the inbox: the request's notification is one row per recipient and channel. */
  const webhook: NotificationChannel = { name: "webhook", async deliver() {} };
  const channels = [inAppChannel, webhook];

  const READERS = ["assignee", "colleague", "manager", "nobody"] as const;
  type ReaderName = (typeof READERS)[number];
  const readerOf = (name: ReaderName): NotificationDeliveryReader => ({
    personId: { assignee, colleague, manager, nobody: null }[name]?.id ?? null,
  });

  /** The database's clock, at the millisecond a caller's instant holds. */
  const databaseClock = async () => {
    const result = await t.db.execute(sql`SELECT now() AS "now"`);
    const [row] = result.rows as unknown as { now: string | Date }[];
    return new Date(row?.now ?? Number.NaN);
  };

  /**
   * The next instant of the callers' clock, read off the database's and
   * strictly later than the last. It is also the start of a millisecond the
   * database's clock entered after this call began: the database stamps a
   * turn of the chat at the microsecond, and an instant cut to the
   * millisecond that turn fell in would stand before the turn it follows.
   */
  const now = async () => {
    const entered = await databaseClock();
    for (;;) {
      const read = await databaseClock();
      if (read > entered && read > clock) {
        clock = read;
        return clock;
      }
    }
  };

  async function chatWith(person: Person): Promise<string> {
    await reachMutualForTest(t.db, {
      personId: person.id,
      jobId: topicJobId,
      employerToken: assignee.subjectToken,
    });
    return await chatOf(person);
  }

  const ask = async (person: Person = candidate, inThread: string = threadId) => {
    const asked = await requestProposal(
      t.db,
      { personId: person.id, threadId: inThread, occurredAt: await now() },
      channels,
    );
    expect(asked.notificationsPublished).toBe(true);
    return asked.requestId;
  };

  const propose = async (proposal: { jobIds: string[]; terms?: boolean }) => {
    await proposeJobs(t.db, context(), {
      actorToken: assignee.subjectToken,
      personToken: candidate.subjectToken,
      viewer: { side: "staff", personId: assignee.id },
      occurredAt: await now(),
      ...proposal,
    });
  };

  const turnTo = async (ref: string) => {
    await switchThreadTopic(t.db, { threadId, topic: { kind: "job", ref } });
  };

  const noticesOf = async (requestId: string) =>
    await t.db
      .select({
        id: notificationDeliveries.id,
        channel: notificationDeliveries.channel,
        jobId: notificationDeliveries.jobId,
      })
      .from(notificationDeliveries)
      .where(eq(notificationDeliveries.dedupeKey, `proposal_request:${requestId}`));

  /** Per key, how much of the rows written under it the reader is served: every, some or none. */
  async function servedOfKeys(name: ReaderName, keys: readonly string[]) {
    const served = new Set((await logAs(readerOf(name))).flat());
    const answers: string[] = [];
    for (const key of keys) {
      const written = await t.db
        .select({ id: notificationDeliveries.id })
        .from(notificationDeliveries)
        .where(eq(notificationDeliveries.dedupeKey, key));
      expect(written.length, key).toBeGreaterThan(0);
      const held = written.filter((row) => served.has(row.id));
      answers.push(
        held.length === 0 ? "none" : held.length === written.length ? "every row" : "some rows",
      );
    }
    return answers;
  }

  /** Per request, what of its notification rows the reader is served. */
  const servedOf = (name: ReaderName, requestIds: readonly string[]) =>
    servedOfKeys(
      name,
      requestIds.map((requestId) => `proposal_request:${requestId}`),
    );

  const messageKey = (messageId: string) => `message:${messageId}`;
  const answerKey = (agreementId: string) => `agreement:${agreementId}:answered`;
  const OTHERS = ["colleague", "manager", "nobody"] as const;

  /** The reader's own page of the chat, as the reading face serves it. */
  const pageOf = async (name: ReaderName) =>
    (
      await readEmployerThreadRecord(
        t.db,
        context(),
        staffInboxViewer(readerOf(name).personId),
        threadId,
      )
    )?.thread ?? null;

  /** One message in the chat, notified on both channels; its id. */
  const say = async (side: "candidate" | "employer", inThread: string = threadId) => {
    const posted = await postMessage(
      t.db,
      {
        schemaVersion: POST_MESSAGE_INPUT_VERSION,
        threadId: inThread,
        senderPersonId: (side === "candidate" ? candidate : assignee).id,
        body: "Best regards!",
      },
      side,
      channels,
    );
    expect(posted.notificationsPublished).toBe(true);
    return posted.message.id;
  };

  /** The two roads to agreed terms: recorded in the chat, or proposed alone and taken up. */
  const ROADS = {
    "recorded in the chat": {
      record: async () =>
        (await recordAgreement(t.db, context(), { actorPersonId: assignee.id, threadId }))
          .agreementId,
      answer: async (agreementId: string) => {
        const answered = await answerAgreement(
          t.db,
          { personToken: candidate.subjectToken, agreementId, answer: "proceed" },
          channels,
        );
        expect(answered.topicSwitched).toBe(true);
      },
    },
    "proposed alone": {
      record: async () => {
        const proposed = await proposeJobs(t.db, context(), {
          actorToken: assignee.subjectToken,
          personToken: candidate.subjectToken,
          viewer: { side: "staff", personId: assignee.id },
          occurredAt: await now(),
          jobIds: [],
          terms: true,
        });
        return proposed.terms?.agreementId as string;
      },
      answer: async (agreementId: string) => {
        const answered = await answerProposal(
          t.db,
          {
            organizationId,
            personToken: candidate.subjectToken,
            agreementId,
            answer: "interested",
            occurredAt: await now(),
          },
          channels,
        );
        expect(answered.mutual).toBe(true);
      },
    },
  };

  /** The request lines of the reader's own page of the chat. */
  async function linesOf(name: ReaderName): Promise<string[]> {
    const room = await getEmployerThread(
      t.db,
      context(),
      staffInboxViewer(readerOf(name).personId),
      threadId,
    );
    return (room?.proposalRequests ?? []).map((line) => line.requestId);
  }

  /**
   * Three requests: the first, one after a proposal that is a row of the
   * assignee's page alone (`between`), and one after a proposal that is a
   * row of every page.
   */
  async function world(between: () => Promise<void>): Promise<string[]> {
    const first = await ask();
    await between();
    const second = await ask();
    await propose({ jobIds: [visibleJobIds[1] as string] });
    const third = await ask();
    // Both channels wrote: the first and the third rang two members, the second one.
    const counts = [];
    for (const requestId of [first, second, third]) {
      const rows = await noticesOf(requestId);
      counts.push(rows.map((row) => row.channel).sort());
    }
    expect(counts).toEqual([
      ["in_app", "in_app", "webhook", "webhook"],
      ["in_app", "webhook"],
      ["in_app", "in_app", "webhook", "webhook"],
    ]);
    return [first, second, third];
  }

  const BETWEEN = {
    "a proposal of a job kept to its assignees": async () => {
      await propose({ jobIds: [keptJobId] });
    },
    "a proposal of a job everyone sees, made while the chat was on a job kept to its assignees":
      async () => {
        await turnTo(keptJobId);
        await propose({ jobIds: [visibleJobIds[0] as string] });
        await turnTo(topicJobId);
      },
    "a proposal of terms, made while the chat was on a job kept to its assignees": async () => {
      await turnTo(keptJobId);
      await propose({ jobIds: [], terms: true });
      await turnTo(topicJobId);
    },
  };

  /**
   * Per request, whether the log serves each of its webhook rows to every
   * reader of `jobId` — the job the rows name, which is the job of the
   * endpoint they would reach.
   */
  async function everyJobReaderServed(
    requestIds: readonly string[],
    jobId: string = topicJobId,
  ): Promise<boolean[][]> {
    const answers: boolean[][] = [];
    for (const requestId of requestIds) {
      const rows = (await noticesOf(requestId)).filter((row) => row.channel === "webhook");
      expect(rows.length, requestId).toBeGreaterThan(0);
      const perRow: boolean[] = [];
      for (const row of rows) {
        expect(row.jobId, requestId).toBe(jobId);
        perRow.push(
          await notificationDeliveryServedToEveryJobReader(t.db, {
            organizationId,
            deliveryId: row.id,
            jobId,
          }),
        );
      }
      answers.push(perRow);
    }
    return answers;
  }

  beforeEach(async () => {
    await truncateAll(t.db);
    clock = new Date(0);
    organizationId = first(
      await t.db.insert(organizations).values({ name: "Request Ltd." }).returning(),
    ).id;
    assignee = await seedMember("Ichiro Assignee");
    colleague = await seedMember("Jiro Colleague");
    manager = await seedMember("Saburo Admin", "admin");
    const job = async (title: string, owners: string[]) => {
      const jobId = await seedJob(t.db, organizationId, { title, publishedAt: new Date() });
      await saveJobPeople(t.db, context(), {
        jobId,
        actorPersonId: null,
        people: { owners, interviewers: [] },
      });
      return jobId;
    };
    topicJobId = await job("Topic Role", [assignee.id, colleague.id]);
    keptJobId = await job("Kept Role", [assignee.id]);
    visibleJobIds = [
      await job("Visible Role", [assignee.id]),
      await job("Another Role", [assignee.id]),
    ];
    await setJobAssigneeOnly(t.db, context(), {
      jobId: keptJobId,
      assigneeOnly: true,
      actorPersonId: assignee.id,
    });
    candidate = await seedPerson("Request Candidate", proposableResume);
    threadId = await chatWith(candidate);
  });

  it.each(Object.entries(BETWEEN))(
    "after %s, the next request's rows are served to the readers whose page lists it as a line, on both channels, and to no other reader",
    async (_label, between) => {
      const requests = await world(between);
      const [first, second, third] = requests as [string, string, string];

      expect(await linesOf("assignee")).toEqual([first, second, third]);
      expect(await servedOf("assignee", requests)).toEqual(["every row", "every row", "every row"]);
      for (const name of ["colleague", "manager", "nobody"] as const) {
        expect(await linesOf(name), name).toEqual([first, third]);
        expect(await servedOf(name, requests), name).toEqual(["every row", "none", "every row"]);
      }
    },
  );

  it.each(Object.entries(BETWEEN))(
    "after %s, the next request's webhook rows are the ones the log withholds from a reader of the job",
    async (_label, between) => {
      const requests = await world(between);
      expect(await everyJobReaderServed(requests)).toEqual([[true, true], [false], [true, true]]);
    },
  );

  it("a request written while the chat was on a job kept to its assignees is served to every reader of that job", async () => {
    await turnTo(keptJobId);
    const whileKept = await ask();
    await turnTo(topicJobId);
    expect(await everyJobReaderServed([whileKept], keptJobId)).toEqual([[true]]);
  });

  it("once the kept job's assignee has left, the admin is served the next request's row but the other readers of the job are not", async () => {
    const requests = await world(BETWEEN["a proposal of a job kept to its assignees"]);
    await removeOrgMember(t.db, context(), { personId: assignee.id });
    expect(await servedOf("manager", requests)).toEqual(["every row", "every row", "every row"]);
    expect(await everyJobReaderServed(requests)).toEqual([[true, true], [false], [true, true]]);
    // With the colleague gone too, the reader bound to no person is the one reader left out.
    await removeOrgMember(t.db, context(), { personId: colleague.id });
    expect(await servedOf("nobody", requests)).toEqual(["every row", "none", "every row"]);
    expect(await everyJobReaderServed(requests)).toEqual([[true, true], [false], [true, true]]);
  });

  it("a request the reader bound to no person is served is withheld from the job's endpoint when the assignee's page folds it away", async () => {
    // A second job kept to its assignees, whose one assignee is not the first job's.
    const other = await seedMember("Shiro Assignee");
    const otherKeptJobId = await seedJob(t.db, organizationId, {
      title: "Other Kept Role",
      publishedAt: new Date(),
    });
    await saveJobPeople(t.db, context(), {
      jobId: otherKeptJobId,
      actorPersonId: null,
      people: { owners: [other.id], interviewers: [] },
    });
    await setJobAssigneeOnly(t.db, context(), {
      jobId: otherKeptJobId,
      assigneeOnly: true,
      actorPersonId: other.id,
    });

    const first = await ask();
    await propose({ jobIds: [visibleJobIds[0] as string] });
    await turnTo(keptJobId);
    const second = await ask();
    await turnTo(topicJobId);
    // The only proposal between the second request and the third is one the assignee cannot see.
    await proposeJobs(t.db, context(), {
      actorToken: other.subjectToken,
      personToken: candidate.subjectToken,
      viewer: { side: "staff", personId: other.id },
      occurredAt: await now(),
      jobIds: [otherKeptJobId],
    });
    const third = await ask();

    expect(await linesOf("assignee")).toEqual([first, second]);
    for (const name of OTHERS) {
      expect(await linesOf(name), name).toEqual([first, third]);
      expect(await servedOf(name, [third]), name).toEqual(["every row"]);
    }
    expect(await servedOf("assignee", [third])).toEqual(["none"]);
    const [answers] = await everyJobReaderServed([third]);
    expect(answers?.length).toBeGreaterThan(0);
    expect(new Set(answers)).toEqual(new Set([false]));
  });

  it("a row about the job itself is served to every reader of the job, and a channel's deliver reads the row its publish has not committed", async () => {
    // A row the read cannot find answers false, so `true` here is the uncommitted row, read.
    const asked: boolean[] = [];
    const asking: NotificationChannel = {
      name: "webhook",
      async deliver(delivery, db) {
        asked.push(
          await notificationDeliveryServedToEveryJobReader(db as Transaction, {
            organizationId,
            deliveryId: delivery.id,
            jobId: topicJobId,
          }),
        );
      },
    };
    const deliveryId = await withTransaction(t.db, async (tx) => {
      const published = await publishNotification(
        tx,
        {
          schemaVersion: NOTIFICATION_EVENT_VERSION,
          addressedTo: "staff",
          kind: "job_published",
          organizationId,
          recipientToken: crypto.randomUUID(),
          subject: { kind: "job", ref: topicJobId },
          occurredAt: new Date(),
        },
        [asking],
      );
      if (published.status !== "published") throw new Error(published.status);
      return first(published.deliveries).id;
    });
    expect(asked).toEqual([true]);
    expect(
      await notificationDeliveryServedToEveryJobReader(t.db, {
        organizationId,
        deliveryId,
        jobId: topicJobId,
      }),
    ).toBe(true);
  });

  it("a row or a job that is not the organization's is served to no reader of the job", async () => {
    const otherOrganizationId = first(
      await t.db.insert(organizations).values({ name: "Another organization" }).returning(),
    ).id;
    const otherJobId = await seedJob(t.db, otherOrganizationId, { publishedAt: new Date() });
    const publishJob = async (organization: string, jobId: string) => {
      const published = await publishNotification(t.db, {
        schemaVersion: NOTIFICATION_EVENT_VERSION,
        addressedTo: "staff",
        kind: "job_published",
        organizationId: organization,
        recipientToken: crypto.randomUUID(),
        subject: { kind: "job", ref: jobId },
        occurredAt: new Date(),
      });
      if (published.status !== "published") throw new Error(published.status);
      return first(published.deliveries).id;
    };
    const own = await publishJob(organizationId, topicJobId);
    const foreign = await publishJob(otherOrganizationId, otherJobId);
    const answer = (input: { organizationId: string; deliveryId: string; jobId: string }) =>
      notificationDeliveryServedToEveryJobReader(t.db, input);

    expect(await answer({ organizationId, deliveryId: own, jobId: topicJobId })).toBe(true);
    expect(
      await answer({ organizationId: otherOrganizationId, deliveryId: foreign, jobId: otherJobId }),
    ).toBe(true);
    expect(await answer({ organizationId, deliveryId: foreign, jobId: topicJobId })).toBe(false);
    expect(await answer({ organizationId, deliveryId: foreign, jobId: otherJobId })).toBe(false);
    expect(await answer({ organizationId, deliveryId: own, jobId: otherJobId })).toBe(false);
    expect(
      await answer({ organizationId, deliveryId: crypto.randomUUID(), jobId: topicJobId }),
    ).toBe(false);
    expect(await answer({ organizationId, deliveryId: "not-a-row", jobId: topicJobId })).toBe(
      false,
    );
  });

  it("after a proposal of a job kept to its assignees, a page of one row walks the served rows with no empty page and ends without a cursor", async () => {
    await world(BETWEEN["a proposal of a job kept to its assignees"]);
    for (const name of READERS) {
      const whole = (await logAs(readerOf(name))).flat();
      const pages = await logAs(readerOf(name), 1);
      expect(whole.length, name).toBeGreaterThan(0);
      expect(
        pages.map((page) => page.length),
        name,
      ).toEqual(whole.map(() => 1));
      expect(pages.flat(), name).toEqual(whole);
    }
  });

  it("a proposal of terms every page lists makes the next request a line of every page, and its rows every reader's", async () => {
    const first = await ask();
    await propose({ jobIds: [], terms: true });
    const second = await ask();
    for (const name of READERS) {
      expect(await linesOf(name), name).toEqual([first, second]);
      expect(await servedOf(name, [first, second]), name).toEqual(["every row", "every row"]);
    }
  });

  it("a request written while the chat was on a job kept to its assignees is no request of the other pages: the next request is folded from the one a page lists before it", async () => {
    const first = await ask();
    await propose({ jobIds: [visibleJobIds[0] as string] });
    await turnTo(keptJobId);
    const second = await ask();
    await propose({ jobIds: [visibleJobIds[1] as string] });
    await turnTo(topicJobId);
    const third = await ask();
    const requests = [first, second, third];

    expect(await linesOf("assignee")).toEqual(requests);
    expect(await servedOf("assignee", requests)).toEqual(["every row", "every row", "every row"]);
    for (const name of ["colleague", "manager", "nobody"] as const) {
      expect(await linesOf(name), name).toEqual([first, third]);
      expect(await servedOf(name, requests), name).toEqual(["every row", "none", "every row"]);
    }
  });

  it("the page is the one the reader holds at the read: once the kept job has no assignee, the admin is served the rows of the request their page now lists", async () => {
    const requests = await world(BETWEEN["a proposal of a job kept to its assignees"]);
    expect(await servedOf("manager", requests)).toEqual(["every row", "none", "every row"]);

    await removeOrgMember(t.db, context(), { personId: assignee.id });
    expect(await linesOf("manager")).toEqual(requests);
    expect(await servedOf("manager", requests)).toEqual(["every row", "every row", "every row"]);
    expect(await servedOf("colleague", requests)).toEqual(["every row", "none", "every row"]);
    expect(await servedOf("nobody", requests)).toEqual(["every row", "none", "every row"]);
  });

  it("a row of the kind whose key names no request of its chat, or that carries no key, is served to no reader", async () => {
    const own = await ask();
    const other = await seedPerson("Different Chat Candidate", proposableResume);
    const elsewhere = await ask(other, await chatWith(other));
    const recipientToken = crypto.randomUUID();
    const publish = (dedupeKey?: string) =>
      publishNotification(t.db, {
        schemaVersion: NOTIFICATION_EVENT_VERSION,
        addressedTo: "staff",
        kind: "proposal_requested",
        organizationId,
        recipientToken,
        subject: { kind: "thread", ref: threadId },
        ...(dedupeKey !== undefined && { dedupeKey }),
        occurredAt: new Date(),
      });
    await publish();
    await publish(`proposal_request:${crypto.randomUUID()}`);
    await publish(`proposal_request:${elsewhere}`);
    await publish("another key");
    // The same chat and instant under the request's own key: the row every reader of the line holds.
    await publish(`proposal_request:${own}`);

    const written = await t.db
      .select({ id: notificationDeliveries.id, dedupeKey: notificationDeliveries.dedupeKey })
      .from(notificationDeliveries)
      .where(eq(notificationDeliveries.recipientToken, recipientToken));
    expect(written).toHaveLength(5);
    const keyed = written.filter((row) => row.dedupeKey === `proposal_request:${own}`);
    for (const name of READERS) {
      const served = new Set((await logAs(readerOf(name))).flat());
      expect(
        written.filter((row) => served.has(row.id)),
        name,
      ).toEqual(keyed);
    }
    // A raw token lookup includes the staff notice.
    const mine = await listNotificationDeliveriesPage(t.db, { limit: 100, recipientToken });
    expect(mine.entries).toHaveLength(5);
  });

  it("a message's rows are served to the readers whose page lists the message, in every period of a chat that enters and leaves a job kept to its assignees", async () => {
    const agreeInChat = async () => {
      await ROADS["recorded in the chat"].answer(await ROADS["recorded in the chat"].record());
    };
    const PERIODS: readonly [turn: () => Promise<void>, everyPageListsIt: boolean][] = [
      [async () => {}, true],
      [() => turnTo(keptJobId), false],
      [() => turnTo(visibleJobIds[0] as string), true],
      // Agreed terms follow the job the chat last had: one everyone sees, then the kept one.
      [agreeInChat, true],
      [() => turnTo(keptJobId), false],
      [agreeInChat, false],
      [() => turnTo(topicJobId), true],
    ];
    const written: { messageId: string; everyPageListsIt: boolean }[] = [];
    for (const [turn, everyPageListsIt] of PERIODS) {
      await turn();
      for (const side of ["candidate", "employer"] as const) {
        written.push({ messageId: await say(side), everyPageListsIt });
      }
    }
    const keys = written.map((message) => messageKey(message.messageId));

    for (const name of READERS) {
      const listed = new Set((await pageOf(name))?.messages.map((message) => message.id));
      const onPage = written.map((message) => listed.has(message.messageId));
      expect(onPage, name).toEqual(
        written.map((message) => name === "assignee" || message.everyPageListsIt),
      );
      expect(await servedOfKeys(name, keys), name).toEqual(
        onPage.map((isListed) => (isListed ? "every row" : "none")),
      );
    }
  });

  it.each([
    ["leaves a job kept to its assignees", true],
    ["enters a job kept to its assignees", false],
  ] as const)(
    "a message written in the millisecond the chat %s, after the turn, is served as the reader's page lists it",
    async (_label, leaves) => {
      if (leaves) await turnTo(keptJobId);
      await turnTo(leaves ? (visibleJobIds[0] as string) : keptJobId);
      const messageId = await say("candidate");
      const [turn] = await t.db
        .select({ id: threadTopics.id })
        .from(threadTopics)
        .where(eq(threadTopics.threadId, threadId))
        .orderBy(desc(threadTopics.openedAt), desc(threadTopics.id))
        .limit(1);
      // The instants are placed, never read off a clock: the turn and the
      // message share the millisecond whose start the notification's rows
      // carry — the message's stamp as its publisher read it — the turn
      // first, and every earlier turn of the chat before that millisecond.
      const placed = await t.db.execute(sql`
        WITH placed AS (
          SELECT date_trunc('milliseconds', ${messages.createdAt}) AS millisecond
          FROM ${messages} WHERE ${messages.id} = ${messageId}
        ), turned AS (
          UPDATE ${threadTopics}
          SET opened_at = placed.millisecond + interval '250 microseconds'
          FROM placed WHERE ${threadTopics.id} = ${turn?.id}
          RETURNING 1
        ), earlier AS (
          UPDATE ${threadTopics}
          SET opened_at = LEAST(
            ${threadTopics.openedAt},
            placed.millisecond - back.steps * interval '1 millisecond'
          )
          FROM placed, (
            SELECT id, row_number() OVER (ORDER BY opened_at DESC, id DESC) - 1 AS steps
            FROM ${threadTopics} WHERE ${threadTopics.threadId} = ${threadId}
          ) AS back
          WHERE ${threadTopics.id} = back.id AND back.steps > 0
          RETURNING 1
        ), said AS (
          UPDATE ${messages}
          SET created_at = placed.millisecond + interval '500 microseconds'
          FROM placed WHERE ${messages.id} = ${messageId}
          RETURNING 1
        )
        SELECT
          (SELECT count(*)::int FROM turned) AS turned,
          (SELECT count(*)::int FROM earlier) AS earlier,
          (SELECT count(*)::int FROM said) AS said,
          (
            SELECT count(*)::int FROM ${notificationDeliveries}, placed
            WHERE ${notificationDeliveries.dedupeKey} = ${messageKey(messageId)}
              AND ${notificationDeliveries.occurredAt} = placed.millisecond
          ) AS noticed
      `);
      expect(placed.rows).toEqual([{ turned: 1, earlier: leaves ? 2 : 1, said: 1, noticed: 2 }]);

      for (const name of READERS) {
        const listed = (await pageOf(name))?.messages.some((message) => message.id === messageId);
        expect(listed ?? false, name).toBe(name === "assignee" || leaves);
        expect(await servedOfKeys(name, [messageKey(messageId)]), name).toEqual([
          listed === true ? "every row" : "none",
        ]);
      }
    },
  );

  const SEEN = "a job everyone sees";
  const KEPT = "a job kept to its assignees";
  it.each(
    Object.keys(ROADS).flatMap((road) =>
      [
        [SEEN, SEEN],
        [KEPT, SEEN],
        [SEEN, KEPT],
      ].map(([recordedOn, answeredOn]) => [road, recordedOn, answeredOn] as const),
    ),
  )(
    "terms %s while the chat was on %s and answered while it was on %s: the answer's rows are served to the readers whose page holds the record and its answer",
    async (road, recordedOn, answeredOn) => {
      const { record, answer } = ROADS[road as keyof typeof ROADS];
      if (recordedOn === KEPT) await turnTo(keptJobId);
      const agreementId = await record();
      if (answeredOn !== recordedOn) {
        await turnTo(answeredOn === KEPT ? keptJobId : (visibleJobIds[0] as string));
      }
      await answer(agreementId);

      for (const name of READERS) {
        const line = (await pageOf(name))?.agreement ?? null;
        const isAssignee = name === "assignee";
        // The page's line: the record where it was written in a period the
        // reader reads, and its answer where that was given in one.
        expect(line?.id ?? null, name).toBe(isAssignee || recordedOn === SEEN ? agreementId : null);
        const held = line?.id === agreementId && line.answeredAt !== null;
        expect(held, name).toBe(isAssignee || (recordedOn === SEEN && answeredOn === SEEN));
        expect(await servedOfKeys(name, [answerKey(agreementId)]), name).toEqual([
          held ? "every row" : "none",
        ]);
      }
    },
  );

  it("a request is served as the reader's page lists it, whichever side of a turn of the chat the instant its caller handed over falls on", async () => {
    await turnTo(keptJobId);
    const whileKept = await now();
    await turnTo(visibleJobIds[0] as string);
    // Written after the chat left the kept job, dated while it was on it.
    const listed = await requestProposal(
      t.db,
      { personId: candidate.id, threadId, occurredAt: whileKept },
      channels,
    );
    await propose({ jobIds: [visibleJobIds[1] as string] });
    const beforeKeptAgain = await now();
    await turnTo(keptJobId);
    // Written while the chat was on the kept job, dated before it turned there.
    const unlisted = await requestProposal(
      t.db,
      { personId: candidate.id, threadId, occurredAt: beforeKeptAgain },
      channels,
    );
    const requests = [listed.requestId, unlisted.requestId];

    // The chat rests on the kept job: the other readers hold it as a record of the periods they read.
    const recordLinesOf = async (name: ReaderName) =>
      (await pageOf(name))?.proposalRequests.map((line) => line.requestId);
    expect(await recordLinesOf("assignee")).toEqual(requests);
    expect(await servedOf("assignee", requests)).toEqual(["every row", "every row"]);
    for (const name of OTHERS) {
      expect(await recordLinesOf(name), name).toEqual([listed.requestId]);
      expect(await servedOf(name, requests), name).toEqual(["every row", "none"]);
    }
  });

  it.each(["message_received", "agreement_answered"] as const)(
    "a row of the kind %s whose key names no line of its chat, or that carries no key, is served to no reader",
    async (kind) => {
      const other = await seedPerson("Different Chat Candidate", proposableResume);
      const otherThreadId = await chatWith(other);
      let keys: (string | undefined)[];
      if (kind === "message_received") {
        const own = await say("candidate");
        const elsewhere = await say("employer", otherThreadId);
        keys = [
          undefined,
          messageKey(crypto.randomUUID()),
          messageKey(elsewhere),
          "another key",
          messageKey(own),
        ];
      } else {
        const agree = async (person: Person, inThread: string) => {
          const { agreementId } = await recordAgreement(t.db, context(), {
            actorPersonId: assignee.id,
            threadId: inThread,
          });
          await answerAgreement(
            t.db,
            { personToken: person.subjectToken, agreementId, answer: "proceed" },
            channels,
          );
          return agreementId;
        };
        const own = await agree(candidate, threadId);
        const elsewhere = await agree(other, otherThreadId);
        keys = [
          undefined,
          answerKey(crypto.randomUUID()),
          answerKey(elsewhere),
          `agreement:${own}`,
          answerKey(own),
        ];
      }
      const recipientToken = crypto.randomUUID();
      for (const dedupeKey of keys) {
        await publishNotification(t.db, {
          schemaVersion: NOTIFICATION_EVENT_VERSION,
          addressedTo: "staff",
          kind,
          organizationId,
          recipientToken,
          subject: { kind: "thread", ref: threadId },
          ...(dedupeKey !== undefined && { dedupeKey }),
          occurredAt: await now(),
        });
      }

      const written = await t.db
        .select({ id: notificationDeliveries.id, dedupeKey: notificationDeliveries.dedupeKey })
        .from(notificationDeliveries)
        .where(eq(notificationDeliveries.recipientToken, recipientToken));
      expect(written).toHaveLength(5);
      // The same chat under the line's own key: the row every reader of the line holds.
      const keyed = written.filter((row) => row.dedupeKey === keys.at(-1));
      expect(keyed).toHaveLength(1);
      for (const name of READERS) {
        const served = new Set((await logAs(readerOf(name))).flat());
        expect(
          written.filter((row) => served.has(row.id)),
          name,
        ).toEqual(keyed);
      }
      // A raw token lookup includes the staff notice.
      const mine = await listNotificationDeliveriesPage(t.db, { limit: 100, recipientToken });
      expect(mine.entries).toHaveLength(5);
    },
  );
});
