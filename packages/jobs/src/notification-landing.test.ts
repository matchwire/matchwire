import { describe, expect, it } from "vitest";
import {
  NOTIFICATION_LANDING_FALLBACKS,
  type NotificationLandingInput,
  notificationLandingFallbackFor,
  resolveNotificationLanding,
  STAFF_NOTIFICATION_LANDING_FALLBACKS,
} from "./notification-landing";

/**
 * The landing table is the contract (spec R3): realm × kind × lane → direct
 * path, with every failure falling to the kind's valid fallback on the
 * recipient realm's own shell — a generated link must never be broken.
 */

const CANDIDACY = "11111111-1111-4111-8111-111111111111";
const JOB = "22222222-2222-4222-8222-222222222222";
const THREAD = "33333333-3333-4333-8333-333333333333";
const SUBJECT_TOKEN = "44444444-4444-4444-8444-444444444444";
const PERSON = "55555555-5555-4555-8555-555555555555";

const lookups = (
  jobId: string | null = JOB,
  personId: string | null = PERSON,
  agreementThreadId: string | null = null,
  openProposalTerms = false,
) => ({
  candidacyJobId: async () => jobId,
  personIdByToken: async () => personId,
  candidacyAgreementThreadId: async () => agreementThreadId,
  hasOpenProposalTerms: async () => openProposalTerms,
});

function input(overrides: Partial<NotificationLandingInput>): NotificationLandingInput {
  return {
    kind: "interview_completed",
    realm: "candidate",
    subjectKind: "candidacy",
    subjectRef: CANDIDACY,
    ...overrides,
  };
}

describe("resolveNotificationLanding — candidate realm", () => {
  it("lands interview_completed on the continue decision card — on the agreed-terms seat too (the person's hand stays in Decisions, D-060)", async () => {
    await expect(
      resolveNotificationLanding(input({ kind: "interview_completed" }), lookups()),
    ).resolves.toBe(`/decisions/continue/${CANDIDACY}`);
    await expect(
      resolveNotificationLanding(
        input({ kind: "interview_completed" }),
        lookups(null, PERSON, THREAD),
      ),
    ).resolves.toBe(`/decisions/continue/${CANDIDACY}`);
  });

  it("lands the debrief re-ask on the same continue decision card", async () => {
    await expect(
      resolveNotificationLanding(input({ kind: "interview_debrief_reminder" }), lookups()),
    ).resolves.toBe(`/decisions/continue/${CANDIDACY}`);
  });

  it("lands the response nudge on the slot card; a non-candidacy subject falls back to the queue", async () => {
    await expect(
      resolveNotificationLanding(input({ kind: "interview_slot_response_nudge" }), lookups()),
    ).resolves.toBe(`/decisions/slot/${CANDIDACY}`);
    await expect(
      resolveNotificationLanding(
        input({ kind: "interview_slot_response_nudge", subjectKind: "job", subjectRef: JOB }),
        lookups(),
      ),
    ).resolves.toBe("/decisions");
  });

  it("lands proposal_received on the company's proposal seat while its terms stand open for the recipient, on the match tab when the proposal is of jobs alone, and on the queue for any other subject", async () => {
    const ORGANIZATION = "77777777-7777-4777-8777-777777777777";
    const proposal = input({
      kind: "proposal_received",
      subjectKind: "organization",
      subjectRef: ORGANIZATION,
    });
    await expect(
      resolveNotificationLanding(proposal, lookups(JOB, PERSON, null, true)),
    ).resolves.toBe(`/decisions/proposal/${ORGANIZATION}`);
    await expect(resolveNotificationLanding(proposal, lookups())).resolves.toBe(
      "/decisions?tab=match",
    );
    await expect(
      resolveNotificationLanding(
        { ...proposal, subjectKind: "job", subjectRef: JOB },
        lookups(JOB, PERSON, null, true),
      ),
    ).resolves.toBe("/decisions");
    await expect(
      resolveNotificationLanding({ ...proposal, subjectRef: "garbage" }, lookups()),
    ).resolves.toBe("/decisions");
  });

  it("opens sharing requests without putting a job or agreement in the link", async () => {
    const kind = "material_request_received";
    const path = "/decisions?tab=material";
    expect(notificationLandingFallbackFor(kind, "candidate")).toBe(path);
    for (const subjectKind of ["job", "agreement"] as const) {
      for (const subjectRef of [JOB, "malformed"]) {
        await expect(
          resolveNotificationLanding(input({ kind, subjectKind, subjectRef }), lookups()),
        ).resolves.toBe(path);
      }
    }
  });

  it("lands agreement_recorded on the agreement seat by its subject; a non-agreement subject falls back to the queue", async () => {
    const AGREEMENT = "66666666-6666-4666-8666-666666666666";
    await expect(
      resolveNotificationLanding(
        input({ kind: "agreement_recorded", subjectKind: "agreement", subjectRef: AGREEMENT }),
        lookups(),
      ),
    ).resolves.toBe(`/decisions/agreement/${AGREEMENT}`);
    await expect(
      resolveNotificationLanding(
        input({ kind: "agreement_recorded", subjectKind: "thread", subjectRef: THREAD }),
        lookups(),
      ),
    ).resolves.toBe("/decisions");
  });

  it("lands schedule updates, the cancelled interview and stage changes on the engagement room via the candidacy lookup", async () => {
    for (const kind of [
      "interview_schedule_updated",
      "interview_cancelled",
      "candidacy_stage_changed",
    ] as const) {
      await expect(resolveNotificationLanding(input({ kind }), lookups())).resolves.toBe(
        `/engagements/${JOB}`,
      );
    }
    await expect(
      resolveNotificationLanding(
        input({ kind: "interview_schedule_updated", subjectKind: "job", subjectRef: JOB }),
        lookups(null),
      ),
    ).resolves.toBe("/decisions");
  });

  it("lands the reminder on the engagement room; a non-candidacy subject falls back home", async () => {
    await expect(
      resolveNotificationLanding(input({ kind: "interview_reminder" }), lookups()),
    ).resolves.toBe(`/engagements/${JOB}`);
    await expect(
      resolveNotificationLanding(
        input({ kind: "interview_reminder", subjectKind: "job", subjectRef: JOB }),
        lookups(),
      ),
    ).resolves.toBe("/");
  });

  it("lands the digest on the sole thread's room, else the queue", async () => {
    await expect(
      resolveNotificationLanding(
        input({ kind: "message_received", subjectKind: "thread", digestThreadRef: THREAD }),
        lookups(),
      ),
    ).resolves.toBe(`/conversations/${THREAD}`);
    await expect(
      resolveNotificationLanding(
        input({ kind: "message_received", subjectKind: "thread", digestThreadRef: null }),
        lookups(),
      ),
    ).resolves.toBe("/decisions");
  });

  it("keeps mutual_interest on home (no thread ref rides the delivery)", async () => {
    await expect(
      resolveNotificationLanding(
        input({ kind: "mutual_interest", subjectKind: "person" }),
        lookups(),
      ),
    ).resolves.toBe("/");
  });

  it("falls back per kind on lookup failure, malformed refs, and unexpected subject kinds — always a valid path", async () => {
    // Lookup failure: candidacy → room resolution came back empty.
    await expect(
      resolveNotificationLanding(input({ kind: "candidacy_stage_changed" }), lookups(null)),
    ).resolves.toBe("/decisions");
    await expect(
      resolveNotificationLanding(input({ kind: "interview_reminder" }), lookups(null)),
    ).resolves.toBe("/");
    // Malformed ref never rides into a path.
    await expect(
      resolveNotificationLanding(
        input({ kind: "interview_completed", subjectRef: "../../etc" }),
        lookups(),
      ),
    ).resolves.toBe("/decisions");
    // Unexpected subject kind falls back instead of guessing.
    await expect(
      resolveNotificationLanding(
        input({ kind: "interview_completed", subjectKind: "organization" }),
        lookups(),
      ),
    ).resolves.toBe("/decisions");
    // A kind outside the candidate catalog still answers a valid path.
    await expect(
      resolveNotificationLanding(input({ kind: "job_published", subjectKind: "job" }), lookups()),
    ).resolves.toBe("/");
    // Every fallback is itself a rooted app path.
    for (const path of Object.values(NOTIFICATION_LANDING_FALLBACKS)) {
      expect(path.startsWith("/")).toBe(true);
    }
  });
});

describe("resolveNotificationLanding — staff realm", () => {
  const staff = (overrides: Partial<NotificationLandingInput>) =>
    input({ realm: "staff", ...overrides });

  it("opens the agreement chat or job schedule for staff and falls back on invalid subjects", async () => {
    for (const kind of [
      "interview_schedule_updated",
      "interview_slot_responded",
      "interview_slot_confirmation_nudge",
      "interview_cancelled",
    ] as const) {
      await expect(resolveNotificationLanding(staff({ kind }), lookups())).resolves.toBe(
        `/org/decisions/schedule/${CANDIDACY}`,
      );
      await expect(
        resolveNotificationLanding(staff({ kind }), lookups(null, PERSON, THREAD)),
      ).resolves.toBe(`/messages/${THREAD}`);
      await expect(
        resolveNotificationLanding(staff({ kind }), lookups(null, PERSON, "../invalid")),
      ).resolves.toBe(`/org/decisions/schedule/${CANDIDACY}`);
      await expect(
        resolveNotificationLanding(
          staff({ kind, subjectRef: "../invalid" }),
          lookups(null, PERSON, THREAD),
        ),
      ).resolves.toBe("/org/decisions");
      await expect(
        resolveNotificationLanding(staff({ kind, subjectKind: "job", subjectRef: JOB }), lookups()),
      ).resolves.toBe("/org/decisions");
    }
  });

  it("lands agreement_answered on the thread room by its subject; anything else falls back to the inbox", async () => {
    await expect(
      resolveNotificationLanding(
        staff({ kind: "agreement_answered", subjectKind: "thread", subjectRef: THREAD }),
        lookups(),
      ),
    ).resolves.toBe(`/messages/${THREAD}`);
    await expect(
      resolveNotificationLanding(
        staff({ kind: "agreement_answered", subjectKind: "job", subjectRef: JOB }),
        lookups(),
      ),
    ).resolves.toBe("/messages");
  });

  it("lands proposal_requested on the thread room by its subject; anything else falls back to the inbox", async () => {
    await expect(
      resolveNotificationLanding(
        staff({ kind: "proposal_requested", subjectKind: "thread", subjectRef: THREAD }),
        lookups(),
      ),
    ).resolves.toBe(`/messages/${THREAD}`);
    await expect(
      resolveNotificationLanding(
        staff({ kind: "proposal_requested", subjectKind: "job", subjectRef: JOB }),
        lookups(),
      ),
    ).resolves.toBe("/messages");
  });

  it("lands the reminder on the job room through the candidacy lookup; anything else falls back", async () => {
    await expect(
      resolveNotificationLanding(staff({ kind: "interview_reminder" }), lookups()),
    ).resolves.toBe(`/jobs/${JOB}`);
    await expect(
      resolveNotificationLanding(
        staff({ kind: "interview_reminder", subjectKind: "job", subjectRef: JOB }),
        lookups(null),
      ),
    ).resolves.toBe("/org");
    await expect(
      resolveNotificationLanding(staff({ kind: "interview_reminder" }), lookups(null)),
    ).resolves.toBe("/org");
  });

  it("lands interview_completed and candidacy_advance_pending on the advance decision card on a job seat, on the agreement's chat on the agreed-terms seat, and falls back when the lookup cannot say (D-069)", async () => {
    for (const kind of ["interview_completed", "candidacy_advance_pending"] as const) {
      await expect(resolveNotificationLanding(staff({ kind }), lookups())).resolves.toBe(
        `/org/decisions/advance/${CANDIDACY}`,
      );
      await expect(
        resolveNotificationLanding(staff({ kind }), lookups(null, PERSON, THREAD)),
      ).resolves.toBe(`/messages/${THREAD}`);
      // A malformed thread id from the lookup never becomes a path.
      await expect(
        resolveNotificationLanding(staff({ kind }), lookups(null, PERSON, "../../etc")),
      ).resolves.toBe(`/org/decisions/advance/${CANDIDACY}`);
      await expect(
        resolveNotificationLanding(staff({ kind, subjectKind: "job", subjectRef: JOB }), lookups()),
      ).resolves.toBe(STAFF_NOTIFICATION_LANDING_FALLBACKS.candidacy_advance_pending);
    }
  });

  it("lands the staff digest on the message thread, else the messages list", async () => {
    await expect(
      resolveNotificationLanding(
        staff({ kind: "message_received", subjectKind: "thread", digestThreadRef: THREAD }),
        lookups(),
      ),
    ).resolves.toBe(`/messages/${THREAD}`);
    await expect(
      resolveNotificationLanding(
        staff({ kind: "message_received", subjectKind: "thread", digestThreadRef: null }),
        lookups(),
      ),
    ).resolves.toBe("/messages");
  });

  it("lands the dormant counter_request_received on the staff home — off every vocabulary", async () => {
    await expect(
      resolveNotificationLanding(
        staff({ kind: "counter_request_received", subjectKind: "job", subjectRef: JOB }),
        lookups(),
      ),
    ).resolves.toBe("/org");
  });

  it("keeps the v1 list landings: evaluation requests and mutual interest's home", async () => {
    await expect(
      resolveNotificationLanding(
        staff({ kind: "evaluation_requested", subjectKind: "job", subjectRef: JOB }),
        lookups(),
      ),
    ).resolves.toBe("/evaluation-requests");
    await expect(
      resolveNotificationLanding(
        staff({ kind: "mutual_interest", subjectKind: "person", subjectRef: SUBJECT_TOKEN }),
        lookups(),
      ),
    ).resolves.toBe("/org");
  });

  it("answers a valid path for a kind outside the staff vocabulary, and every staff fallback is rooted", async () => {
    await expect(
      resolveNotificationLanding(staff({ kind: "candidacy_stage_changed" }), lookups()),
    ).resolves.toBe("/org");
    for (const path of Object.values(STAFF_NOTIFICATION_LANDING_FALLBACKS)) {
      expect(path.startsWith("/")).toBe(true);
    }
  });

  it("notificationLandingFallbackFor is total per realm — folded kinds ride their row's fallback", async () => {
    expect(notificationLandingFallbackFor("interview_slot_responded", "staff")).toBe(
      "/org/decisions",
    );
    expect(notificationLandingFallbackFor("interview_slot_confirmation_nudge", "staff")).toBe(
      "/org/decisions",
    );
    expect(notificationLandingFallbackFor("interview_reminder", "candidate")).toBe("/");
    // Off-vocabulary kinds answer the realm root, never throw.
    expect(notificationLandingFallbackFor("job_published", "staff")).toBe("/org");
    expect(notificationLandingFallbackFor("job_published", "candidate")).toBe("/");
  });
});
