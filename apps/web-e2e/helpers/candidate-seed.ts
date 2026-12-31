import {
  confirmInterviewSlot,
  consumeStandingDelegation,
  type Database,
  findOpenThreadForPair,
  getCandidateProfile,
  getDb,
  grantStandingDelegation,
  openThread,
  postMessage,
  proposeInterviewSlot,
  recordImpressions,
  recordInterest,
  respondToInterviewSlot,
  saveCandidateProfile,
  saveIntent,
  switchThreadTopic,
} from "@matchwire/db";
import {
  type CandidateProfile,
  type MobilityLevel,
  OPEN_THREAD_INPUT_VERSION,
  POST_MESSAGE_INPUT_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { openCandidacyForTest } from "@matchwire/db/testing";
import { pinnedDatabaseUrl, withDb } from "./db";

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

/**
 * Use the same database writers for functional and visual scenes so both suites exercise
 * records the product can read. Never insert domain rows directly. Repeating a builder
 * with the same arguments must add no rows. Callers should append `randomUUID().slice(0, 8)`
 * to each scenario’s email addresses and titles to avoid collisions between specs.
 */

/** The builder-facing identity of a seeded person. */
export interface ScenePerson {
  id: string;
  subjectToken: string;
  organizationId: string;
}

/**
 * The choke points need a Drizzle client bound to the DEDICATED e2e database.
 * `getDb()` reads `DATABASE_URL` lazily and caches, so pin the env to the e2e
 * URL before the first call — the Playwright runner process itself never
 * opens the dev database (helpers/db.ts snapshots its base URL at import).
 * The writers' after-commit announcements read the edition, which `withDb`
 * boots (community) on its first call in the worker. Before writing, a
 * builder must either run its guard through `withDb` or rely on the caller
 * to have resolved the person through it (e.g. `scenePersonByEmail`).
 */
export function sceneDb(): Database {
  process.env.DATABASE_URL = pinnedDatabaseUrl();
  return getDb();
}

/** Resolve a person (created via the signIn UI walk or seed SQL) by email. */
export async function scenePersonByEmail(email: string): Promise<ScenePerson> {
  const row = await withDb(async (client) => {
    const person = (
      await client.query<{ id: string; subject_token: string }>(
        "SELECT id, subject_token FROM persons WHERE email = $1",
        [email],
      )
    ).rows[0];
    if (person === undefined) return undefined;
    // People are global. For this scene, choose one organization with the earliest
    // creation time. The query does not break ties. Throw if no organization exists.
    const organization = (
      await client.query<{ id: string }>(
        "SELECT id FROM organizations ORDER BY created_at ASC LIMIT 1",
      )
    ).rows[0];
    if (organization === undefined) throw new Error("no organization seeded");
    return { id: person.id, subject_token: person.subject_token, organization_id: organization.id };
  });
  if (row === undefined) throw new Error(`no person for ${email}`);
  return { id: row.id, subjectToken: row.subject_token, organizationId: row.organization_id };
}

/**
 * Publication UI is covered by job-lifecycle.spec.ts; scene jobs follow the
 * existing suite convention (a directly seeded published posting) with an
 * optional fixed id so a VRT URL can be stable by construction.
 */
export async function seedScenePublishedJob(input: {
  organizationId: string;
  title: string;
  orgName?: string;
  description?: string;
  id?: string;
  publishedDaysAgo?: number;
  /**
   * Backdate base for `publishedDaysAgo`. The VRT chapter passes its
   * client-TZ day-head anchor so the publish instant is constant
   * for the whole run day; unset keeps the historical `now()` base.
   */
  anchor?: Date;
}): Promise<string> {
  const days = input.publishedDaysAgo ?? 0;
  return await withDb(async (client) => {
    if (input.id !== undefined) {
      const existing = await client.query<{ id: string }>("SELECT id FROM jobs WHERE id = $1", [
        input.id,
      ]);
      const found = existing.rows[0]?.id;
      if (found !== undefined) return found;
    }
    const row = (
      await client.query<{ id: string }>(
        `INSERT INTO jobs (id, organization_id, title, posting, published_at)
         VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3, $4,
                 COALESCE($6::timestamptz, now()) - make_interval(days => $5))
         RETURNING id`,
        [
          input.id ?? null,
          input.organizationId,
          input.title,
          JSON.stringify({
            schemaVersion: JOB_POSTING_VERSION,
            title: input.title,
            description: input.description ?? "Build software for hiring teams and candidates.",
            hiringOrganization: { name: input.orgName ?? "matchwire" },
          }),
          days,
          input.anchor?.toISOString() ?? null,
        ],
      )
    ).rows[0];
    if (row === undefined) throw new Error("job seed failed");
    return row.id;
  });
}

/**
 * An already-received scout — dormant supply (the employer side no longer
 * sends, ADR-0135, while the candidate keeps reading and answering what
 * arrived). The scene composes the exact rows the retired send seam wrote,
 * out of the surviving choke points: the job-subject thread through
 * `openThread`, the employer's first message through `postMessage` (whose
 * publish carries the message_received delivery), and the sender's job→person
 * `offered` verb through `recordInterest`. Guard-first on the pair's
 * existing thread — the idempotency signal the seam's duplicate refusal used
 * to give.
 */
export async function seedConversationScene(input: {
  candidate: ScenePerson;
  senderPersonId: string;
  jobId: string;
  body: string;
  daysAgo?: number;
  /** Base time for `daysAgo`. Use the scene anchor to keep relative labels stable. */
  anchor?: Date;
}): Promise<{ threadId: string }> {
  const db = sceneDb();
  const context = { organizationId: input.candidate.organizationId };
  // One chat per candidate–company: the pair's open chat, whatever its
  // topic. A scene on a job the chat has never been about turns the chat to
  // that job instead of opening another; a job already in the chat's topic
  // history (current OR earlier — a later mutual may have moved the topic
  // on) is the same scene again and writes nothing, so a re-run is a no-op.
  const existingThread = await findOpenThreadForPair(db, {
    organizationId: input.candidate.organizationId,
    personId: input.candidate.id,
  });
  const existingThreadId = existingThread?.id;
  const alreadyOnJob =
    existingThreadId === undefined
      ? false
      : await withDb(async (client) => {
          const row = (
            await client.query<{ exists: boolean }>(
              `SELECT EXISTS (
                 SELECT 1 FROM thread_topics
                  WHERE thread_id = $1 AND kind = 'job' AND ref = $2
               ) AS exists`,
              [existingThreadId, input.jobId],
            )
          ).rows[0];
          return row?.exists === true;
        });
  const senderToken = await withDb(async (client) => {
    const row = (
      await client.query<{ subject_token: string }>(
        "SELECT subject_token FROM persons WHERE id = $1",
        [input.senderPersonId],
      )
    ).rows[0];
    if (row === undefined) throw new Error(`no sender person ${input.senderPersonId}`);
    return row.subject_token;
  });
  // The scout's facts beside the message, on either path: the pair-formation
  // premise (ADR-0143 — the employer verb presumes an engine proposal, so one
  // exposure row first) and the sender's `offered` verb on the job.
  const recordConversationFacts = async (): Promise<void> => {
    await recordImpressions(db, context, [
      {
        viewerToken: senderToken,
        itemKind: "person",
        itemRef: input.candidate.subjectToken,
        surface: "web:candidate-match",
        rank: 0,
        setHash: "e2e-conversation-seed",
        rankerVersion: "seed",
        provenance: "observed",
        occurredAt: new Date(),
        context: { jobId: input.jobId },
      },
    ]);
    await recordInterest(db, context, {
      actorToken: senderToken,
      direction: "job_to_person",
      kind: "offered",
      personToken: input.candidate.subjectToken,
      jobId: input.jobId,
    });
  };
  const openConversation = async (): Promise<string> => {
    const thread = await openThread(db, {
      schemaVersion: OPEN_THREAD_INPUT_VERSION,
      organizationId: input.candidate.organizationId,
      subject: { kind: "job", ref: input.jobId },
      participants: [
        { personId: input.candidate.id, role: "candidate" },
        { personId: input.senderPersonId, role: "employer" },
      ],
    });
    await postMessage(
      db,
      {
        schemaVersion: POST_MESSAGE_INPUT_VERSION,
        threadId: thread.id,
        senderPersonId: input.senderPersonId,
        body: input.body,
      },
      "employer",
    );
    await recordConversationFacts();
    return thread.id;
  };
  const retopicConversation = async (threadId: string): Promise<string> => {
    await switchThreadTopic(db, { threadId, topic: { kind: "job", ref: input.jobId } });
    await postMessage(
      db,
      {
        schemaVersion: POST_MESSAGE_INPUT_VERSION,
        threadId,
        senderPersonId: input.senderPersonId,
        body: input.body,
      },
      "employer",
    );
    await recordConversationFacts();
    return threadId;
  };
  const threadId =
    existingThreadId === undefined
      ? await openConversation()
      : alreadyOnJob
        ? existingThreadId
        : await retopicConversation(existingThreadId);
  if (input.daysAgo !== undefined) {
    // Backdate only messages after insertion. Append-only records must receive their
    // event time when written. Keep the interest current for this scene.
    await withDb((client) =>
      client.query(
        `UPDATE messages SET created_at = COALESCE($3::timestamptz, now()) - make_interval(days => $2)
          WHERE thread_id = $1`,
        [threadId, input.daysAgo, input.anchor?.toISOString() ?? null],
      ),
    );
  }
  return { threadId };
}

/**
 * A mutual pair with NO candidacy: person→job `interested` and
 * job→person `offered` through `recordInterest`. Guard-first: an already
 * recorded side is skipped, so the append-only capture stays two rows. When
 * the pair completes on a threadless job, the single writer auto-opens the
 * pair's empty conversation (ADR-0142) — sceneing a mutual therefore also
 * seeds one voiceless thread unless a thread already existed (the scout
 * scene's, or a prior run's).
 */
export async function seedMutualScene(input: {
  candidate: ScenePerson;
  staffToken: string;
  jobId: string;
  daysAgo?: number;
  /** Base time for `daysAgo`. Use the scene anchor to keep relative labels stable. */
  anchor?: Date;
}): Promise<void> {
  const db = sceneDb();
  const context = { organizationId: input.candidate.organizationId };
  const pairRows = await withDb(
    async (client) =>
      (
        await client.query<{ direction: string; kind: string }>(
          `SELECT direction, kind FROM interests
          WHERE person_token = $1 AND job_id = $2`,
          [input.candidate.subjectToken, input.jobId],
        )
      ).rows,
  );
  // The pair's strong affirmatives on either side — the candidate's
  // `interested` and the employer's `offered` (the proposal) — so a re-run
  // finds the employer half it wrote and never doubles it.
  const existing = pairRows
    .filter((row) => row.kind === "interested" || row.kind === "offered")
    .map((row) => row.direction);
  // `recordInterest` refuses occurred_at_out_of_order, so relative backdating
  // is only honest on an EMPTY pair; a pair that already has events (e.g. a
  // scout's interest) appends at "now".
  const backdatable = pairRows.length === 0 && input.daysAgo !== undefined;
  const base = input.daysAgo ?? 0;
  const backdateFrom = input.anchor?.getTime() ?? Date.now();
  if (!existing.includes("person_to_job")) {
    await recordInterest(db, context, {
      actorToken: input.candidate.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: input.candidate.subjectToken,
      jobId: input.jobId,
      ...(backdatable ? { occurredAt: new Date(backdateFrom - (base + 1) * DAY_MS) } : {}),
    });
  }
  if (!existing.includes("job_to_person")) {
    await recordInterest(db, context, {
      actorToken: input.staffToken,
      direction: "job_to_person",
      kind: "offered",
      personToken: input.candidate.subjectToken,
      jobId: input.jobId,
      ...(backdatable ? { occurredAt: new Date(backdateFrom - base * DAY_MS) } : {}),
    });
  }
}

/**
 * One deterministic future slot request: either explicit instants (the VRT
 * chapter's UTC-day anchoring, aligned with availability windows) or a
 * local-day offset (the e2e specs' relative shape).
 */
export interface SceneSlot {
  inDays?: number;
  startHour?: number;
  lengthHours?: number;
  startsAt?: Date;
  endsAt?: Date;
}

/**
 * Record both parties' interest before proposing slots. Mutual interest makes selection
 * possible and opens the default identity disclosure (ADR-0159, ADR-0200). A one-sided
 * fixture would show an anonymous candidate in a selection that production would refuse.
 * Open the fixture candidacy between the interest writes to avoid adding a conversation.
 * Pin an ID only on a new row before other records reference it. Reuse existing records
 * and add only missing slots. A direction check assumes earlier interest is compatible.
 * Never backdate across newer events.
 */
export async function seedApplicationWithSlot(input: {
  candidate: ScenePerson;
  jobId: string;
  appliedDaysAgo?: number;
  candidacyId?: string;
  slots?: SceneSlot[];
  respond?: "accepted" | "declined";
  /**
   * Confirm the earliest slot after the response (the company's move): the
   * confirmed-interview scenes (the rail's cancel hand).
   */
  confirmFirst?: boolean;
  /** Use the scene's reference time when deriving the application date. */
  anchor?: Date;
}): Promise<{ candidacyId: string }> {
  const db = sceneDb();
  const context = { organizationId: input.candidate.organizationId };
  const appliedAt =
    input.appliedDaysAgo === undefined
      ? undefined
      : new Date((input.anchor?.getTime() ?? Date.now()) - input.appliedDaysAgo * DAY_MS);
  let candidacyId = await withDb(async (client) => {
    const row = (
      await client.query<{ id: string }>(
        `SELECT c.id FROM candidacies c
           JOIN requisitions r ON r.id = c.requisition_id
          WHERE c.person_id = $1 AND r.job_id = $2
          ORDER BY c.created_at DESC LIMIT 1`,
        [input.candidate.id, input.jobId],
      )
    ).rows[0];
    return row?.id;
  });
  if (candidacyId === undefined) {
    const occurredAt = appliedAt ?? new Date();
    // Guard-first on the directions the pair already carries: a scene that
    // has already made this pair mutual (or a scout that wrote the employer
    // side) keeps its two rows, and the append-only capture never doubles.
    const recorded = await withDb(async (client) =>
      (
        await client.query<{ direction: string }>(
          `SELECT direction FROM interests
            WHERE person_token = $1 AND job_id = $2 AND kind IN ('interested', 'offered')`,
          [input.candidate.subjectToken, input.jobId],
        )
      ).rows.map((row) => row.direction),
    );
    if (!recorded.includes("person_to_job")) {
      await recordInterest(db, context, {
        actorToken: input.candidate.subjectToken,
        direction: "person_to_job",
        kind: "interested",
        personToken: input.candidate.subjectToken,
        jobId: input.jobId,
        occurredAt,
      });
    }
    const opened = await openCandidacyForTest(db, {
      personId: input.candidate.id,
      jobId: input.jobId,
      occurredAt,
    });
    if (!recorded.includes("job_to_person")) {
      // The employer's half completes the pair — the mutual transition the
      // record presumes, and with it the `match` reach that opens the
      // person's name to the posting's organization. One millisecond after
      // the candidate's verb: the writer refuses `occurred_at_out_of_order`,
      // and the smallest step the column resolves keeps a backdated scene
      // inside its own window (`seedMutualScene` separates its two verbs by
      // whole days only because its callers date them apart).
      //
      // The actor is a synthetic token, not a seeded staff person: this
      // builder's callers have no employer in hand, and the db seam records
      // the actor while membership is the boundary's check. It is also why
      // the mutual transition cannot OPEN a conversation even on its own
      // terms — `openThreadOnMutual` skips when the employer counterpart is
      // unresolvable, so the AFTER-the-core ordering above is the SECOND of
      // two reasons the thread ledger stays put, not the only one. The TOPIC
      // ledger is the other story: when the pair already has an open chat the
      // composer switches its topic to this job and returns before it ever
      // looks the employer up, so a caller that ran another scene on the same
      // pair first gets one more `thread_topics` row here — the mutual is
      // real, and the canon turns the topic on every one (§3 6.).
      await recordInterest(db, context, {
        actorToken: crypto.randomUUID(),
        direction: "job_to_person",
        kind: "offered",
        personToken: input.candidate.subjectToken,
        jobId: input.jobId,
        occurredAt: new Date(occurredAt.getTime() + 1),
      });
    }
    candidacyId = opened.candidacy.id;
    if (opened.opened && input.candidacyId !== undefined) {
      // Identity pin: at this instant nothing references the fresh row
      // (transitions/slots come later), so the primary key can move to the
      // caller's fixed id — the same "URLs are part of the shot identity"
      // posture as vrt-seed's fixed job ids.
      await withDb((client) =>
        client.query("UPDATE candidacies SET id = $1 WHERE id = $2", [
          input.candidacyId,
          candidacyId,
        ]),
      );
      candidacyId = input.candidacyId;
    }
  }
  if (candidacyId === undefined) throw new Error("application scene has no candidacy");

  const slots = input.slots ?? [];
  if (slots.length > 0) {
    const existingSlots = await withDb(
      async (client) =>
        (
          await client.query<{ id: string; candidate_response: string | null }>(
            `SELECT id, candidate_response FROM interview_slots
            WHERE candidacy_id = $1 ORDER BY starts_at, id`,
            [candidacyId],
          )
        ).rows,
    );
    for (const slot of slots.slice(existingSlots.length)) {
      // date_trunc-day anchoring (the vrt-seed availability posture): the
      // rendered weekday/date changes daily, but the TIME stays fixed.
      const dayStart = new Date(new Date().setHours(0, 0, 0, 0));
      const startsAt =
        slot.startsAt ??
        new Date(
          dayStart.getTime() + (slot.inDays ?? 0) * DAY_MS + (slot.startHour ?? 0) * HOUR_MS,
        );
      const endsAt =
        slot.endsAt ??
        (slot.lengthHours === undefined
          ? undefined
          : new Date(startsAt.getTime() + slot.lengthHours * HOUR_MS));
      await proposeInterviewSlot(db, context, { candidacyId, startsAt, endsAt });
    }
    if (input.respond !== undefined) {
      const first = await withDb(
        async (client) =>
          (
            await client.query<{ id: string; candidate_response: string | null }>(
              `SELECT id, candidate_response FROM interview_slots
              WHERE candidacy_id = $1 ORDER BY starts_at, id LIMIT 1`,
              [candidacyId],
            )
          ).rows[0],
      );
      if (first !== undefined && first.candidate_response === null) {
        await respondToInterviewSlot(db, {
          personId: input.candidate.id,
          slotId: first.id,
          response: input.respond,
        });
      }
    }
    if (input.confirmFirst === true) {
      const first = await withDb(
        async (client) =>
          (
            await client.query<{ id: string; status: string }>(
              `SELECT id, status FROM interview_slots
              WHERE candidacy_id = $1 ORDER BY starts_at, id LIMIT 1`,
              [candidacyId],
            )
          ).rows[0],
      );
      if (first !== undefined && first.status === "proposed") {
        await confirmInterviewSlot(db, context, { slotId: first.id });
      }
    }
  }
  return { candidacyId };
}

/**
 * The mobility material behind /reports' three statuses (ADR-0084: mobility is
 * the ONE stored axis; openToWork derives from it):
 * - `paused` — mobility below open_to_move.
 * - `quiet` / `normal` — mobility at open_to_move; the flow material
 *   that separates the two is the caller's composition (an in-window
 *   application → normal; only out-of-window material → quiet).
 * All writes go through `saveIntent` (version-chained). A standing mobility
 * is left alone — `saveIntent` echoes no signal for it but still appends a
 * profile version, so the skip is what makes re-runs row-stable.
 */
export async function seedReportState(input: {
  candidate: ScenePerson;
  state: "normal" | "quiet" | "paused";
}): Promise<void> {
  const db = sceneDb();
  const setMobility = async (mobility: MobilityLevel): Promise<void> => {
    const record = await getCandidateProfile(db, input.candidate.id);
    if (record === null) throw new Error("report scene person has no profile");
    if (record.resume.mobility === mobility) return;
    await saveIntent(db, {
      personId: input.candidate.id,
      intent: { mobility },
      expectedVersion: record.version,
    });
  };
  if (input.state === "paused") {
    await setMobility("not_looking");
    return;
  }
  await setMobility("open_to_move");
}

/**
 * A skills-only profile — content that is NOT profile material (the gate is
 * work-or-education only): /profile keeps its skip arm, home and
 * /ready stay in their no-material states. Written through
 * `saveCandidateProfile`, the same shape as `seedProfileWork`. Idempotent:
 * an existing skills list is left untouched.
 */
export async function seedProfileSkills(input: { candidate: ScenePerson }): Promise<void> {
  const db = sceneDb();
  const record = await getCandidateProfile(db, input.candidate.id);
  if (record === null) throw new Error("profile scene person has no profile");
  if ((record.resume.skills?.length ?? 0) >= 1) return;
  const resume: CandidateProfile = {
    ...record.resume,
    skills: [{ name: "TypeScript", provenance: "provided" }],
  };
  await saveCandidateProfile(db, {
    personId: input.candidate.id,
    resume,
    expectedVersion: record.version,
  });
}

/**
 * The /ready eligibility material: at least one work entry in the canonical
 * profile, written through `saveCandidateProfile`. Idempotent: an existing
 * work history is left untouched.
 */
export async function seedProfileWork(input: {
  candidate: ScenePerson;
  name?: string;
  position?: string;
}): Promise<void> {
  const db = sceneDb();
  const record = await getCandidateProfile(db, input.candidate.id);
  if (record === null) throw new Error("profile scene person has no profile");
  if ((record.resume.work?.length ?? 0) >= 1) return;
  const resume: CandidateProfile = {
    ...record.resume,
    work: [
      {
        name: input.name ?? "Northwind Labs",
        position: input.position ?? "Software Engineer",
        startDate: "2021-04",
        current: true,
        provenance: "provided",
      },
    ],
  };
  await saveCandidateProfile(db, {
    personId: input.candidate.id,
    resume,
    expectedVersion: record.version,
  });
}

/**
 * One consumed pass of the ONE delegation that exists (`docs/product-canon.md` §5): the
 * coordinator's slot answer. Grant through the choke, then consume through the gate's own verb — one
 * attribution row, seeded exactly the way production writes it (the settings show no per-slot history;
 * the connected AI's patrol digest is its reader). The person's saved intent
 * must derive outward disclosure (the sign-up default), or the gate honestly refuses. Non-idempotent
 * by design: each call appends one pass.
 */
export async function seedDelegationConsumption(input: { candidate: ScenePerson }): Promise<void> {
  const db = sceneDb();
  await grantStandingDelegation(db, { personId: input.candidate.id, verb: "slots" });
  const consumed = await consumeStandingDelegation(
    db,
    { organizationId: input.candidate.organizationId },
    {
      personToken: input.candidate.subjectToken,
      jobId: crypto.randomUUID(),
      toolName: "respond_interview_slot",
      verb: "slots",
    },
  );
  if (consumed === null) throw new Error("delegation consumption seed was refused by the gate");
}
