import { renderToStaticMarkup } from "react-dom/server";
import jaJobs from "../locales/ja/jobs.json";
import jaMessages from "../locales/ja/messages.json";
import jaPipeline from "../locales/ja/pipeline.json";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { foldAgentRuns } from "../components/message-labels";
import { RECORD_MARKER_CLASS, RECORD_TONE_CLASSES } from "../components/ui/state-chip";
import { jaTestInstance } from "../i18n/test-instance";
import type { Route } from "./+types/message-thread";
import MessageThreadPage from "./message-thread";

/**
 * Thread rendering derives actor labels from side and origin, distinguishes
 * agent and human bubbles, and folds consecutive agent messages. The back link
 * also preserves whether the viewer belongs in the default inbox tab.
 */

const VIEWER_ID = "11111111-1111-4111-8111-111111111111";
const COLLEAGUE_ID = "33333333-3333-4333-8333-333333333333";
const CANDIDATE_ID = "22222222-2222-4222-8222-222222222222";
const TOPIC_JOB_ID = "77777777-7777-4777-8777-777777777777";
const THREAD_ID = "44444444-4444-4444-8444-444444444444";

let messageSeq = 0;
function message(
  input: Partial<{
    senderPersonId: string;
    origin: "human" | "agent";
    senderName: string | null;
    senderRole: "candidate" | "employer" | null;
    body: string;
  }> = {},
) {
  messageSeq += 1;
  return {
    id: `55555555-5555-4555-8555-${String(messageSeq).padStart(12, "0")}`,
    organizationId: "66666666-6666-4666-8666-666666666666",
    threadId: THREAD_ID,
    senderPersonId: input.senderPersonId ?? VIEWER_ID,
    origin: input.origin ?? "human",
    body: input.body ?? "Hello.",
    createdAt: new Date("2026-07-10T00:00:00Z").toISOString(),
    senderName: input.senderName !== undefined ? input.senderName : "Yuji Isobe",
    senderRole: input.senderRole !== undefined ? input.senderRole : "employer",
  };
}

function detailWith(
  messages: ReturnType<typeof message>[],
  assigneePersonId: string | null,
  assignee: { name: string; avatarUrl: string | null } = { name: "", avatarUrl: null },
  extra: Record<string, unknown> = {},
) {
  return {
    ...extra,
    threadId: THREAD_ID,
    jobId: null,
    jobTitle: "Founding Engineer",
    jobPublished: true,
    candidatePersonId: CANDIDATE_ID,
    candidateName: "Hana Smith",
    employerParticipantPersonId: VIEWER_ID,
    employerParticipantName: "Taro Recruiter",
    // The viewer holds the company's voice unless a test says otherwise.
    viewerCanReply: true,
    messageCount: messages.length,
    latestMessageAt: null,
    snippet: null,
    receivedAt: new Date("2026-07-09T00:00:00Z").toISOString(),
    workstate: {
      status: "open",
      assigneePersonId,
      assigneeName: assigneePersonId === null ? null : assignee.name,
      assigneeAvatarUrl: assigneePersonId === null ? null : assignee.avatarUrl,
    },
    messages,
    interviewSlots: [] as Record<string, unknown>[],
    pairMutual: false,
    // The chat's birth facts — a test states them, the default is a topicless chat.
    openedByMutualAt: (extra.openedByMutualAt ?? null) as string | null,
    birthTopic: (extra.birthTopic ?? null) as Record<string, unknown> | null,
    closedAt: null as string | null,
    // The pair's latest agreement record — a test states one.
    agreement: (extra.agreement ?? null) as Record<string, unknown> | null,
  };
}

let slotSeq = 0;
function threadInterviewSlot(
  input: Partial<{
    status: "proposed" | "confirmed" | "cancelled";
    candidateResponse: "accepted" | "declined" | null;
    employerVerdict: "passed" | "declined" | null;
    employerVerdictAt: string | null;
    candidateVerdict: "continue" | "withdraw" | null;
    candidateVerdictAt: string | null;
    confirmedAt: string | null;
    cancelledAt: string | null;
    cancelledBy: "candidate" | "employer" | null;
    cancelledByName: string | null;
    candidateAvailabilityNote: string | null;
    done: boolean;
    started: boolean;
  }> = {},
) {
  slotSeq += 1;
  return {
    id: `88888888-8888-4888-8888-${String(slotSeq).padStart(12, "0")}`,
    status: input.status ?? "proposed",
    startsAt: new Date("2026-08-01T10:00:00.000Z").toISOString(),
    endsAt: null,
    candidateResponse: input.candidateResponse ?? null,
    respondedAt: null,
    confirmedAt: input.confirmedAt ?? null,
    cancelledAt: input.cancelledAt ?? null,
    cancelledBy: input.cancelledBy ?? null,
    cancelledByName: input.cancelledByName ?? null,
    candidateAvailabilityNote: input.candidateAvailabilityNote ?? null,
    employerVerdict: input.employerVerdict ?? null,
    employerVerdictAt: input.employerVerdictAt ?? null,
    candidateVerdict: input.candidateVerdict ?? null,
    candidateVerdictAt: input.candidateVerdictAt ?? null,
    // The loader's serve-time INTERVIEW_DONE judgement; a fixture states it.
    done: input.done ?? false,
    started: input.started ?? false,
  };
}

function renderThread(
  detail: Record<string, unknown>,
  timeZone: string | null = null,
  sharedContacts: { email?: string; phone?: string } | null = null,
  extra: Record<string, unknown> = {},
): string {
  const loaderData = {
    metaTitle: "Message details — matchwire",
    detail,
    timeZone,
    viewerPersonId: VIEWER_ID,
    sharedContacts,
    ...extra,
  };
  const Stub = createRoutesStub([
    {
      path: "/messages/:threadId",
      Component: () => (
        <MessageThreadPage {...({ loaderData } as unknown as Route.ComponentProps)} />
      ),
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={[`/messages/${THREAD_ID}`]} />
    </I18nextProvider>,
  );
}

describe("actor labels — side × origin", () => {
  it("names staff, AI and candidate senders without a generic company label", () => {
    const markup = renderThread(
      detailWith(
        [
          message(), // Employer human viewer retains the recorded name.
          message({ senderPersonId: COLLEAGUE_ID, senderName: "Jiro Sato" }), // employer × human × colleague
          message({ origin: "agent", body: "Draft from the agent." }), // employer × agent (viewer's own hand does not matter)
          message({
            senderPersonId: CANDIDATE_ID,
            senderName: "Hana Smith",
            senderRole: "candidate",
          }), // candidate × human
        ],
        null,
      ),
    );
    expect(markup).toContain("Yuji Isobeさん");
    expect(markup).toContain("Jiro Satoさん");
    expect(markup).toContain("代理人AI");
    expect(markup).toContain("Hana Smithさん");
    expect(markup).not.toContain("自社");
  });

  it("uses the viewer's real name for their messages instead of a second-person label", () => {
    // Employer threads attribute human actions to the recorded person; candidate-only
    // self-labeling never applies.
    const markup = renderThread(detailWith([message()], null));
    expect(markup).toContain("Yuji Isobeさん");
    // The actor labels in the record — the rail's “Handle this myself” is a hand, not a label.
    const at = markup.indexOf('data-testid="thread-messages"');
    expect(markup.slice(at, markup.indexOf("</ol>", at))).not.toContain("自分");
  });

  it("names the candidate's AI and keeps erased senders neutral", () => {
    const markup = renderThread(
      detailWith(
        [
          message({
            senderPersonId: CANDIDATE_ID,
            senderName: "Hana Smith",
            senderRole: "candidate",
            origin: "agent",
          }),
          message({ senderPersonId: COLLEAGUE_ID, senderName: null, senderRole: null }),
        ],
        null,
      ),
    );
    expect(markup).toContain("Hana Smithさんの代理人AI");
    expect(markup).toContain("退会したユーザー");
  });
});

describe("bubble visuals", () => {
  it("styles AI bubbles dashed and transparent, human bubbles filled, organization right and candidate left", () => {
    const humanOwn = message({ body: "own-human" });
    const agentOwn = message({ origin: "agent", body: "own-agent" });
    const humanCandidate = message({
      senderPersonId: CANDIDATE_ID,
      senderName: "Hana Smith",
      senderRole: "candidate",
      body: "cand-human",
    });
    const markup = renderThread(detailWith([humanOwn, humanCandidate, agentOwn], null));

    const bubble = (id: string) => {
      const match = markup.match(new RegExp(`<li[^>]*data-testid="message-${id}"[^>]*>`));
      if (match === null) throw new Error(`bubble ${id} not rendered`);
      return match[0];
    };
    expect(bubble(humanOwn.id)).toContain("self-end");
    expect(bubble(humanOwn.id)).toContain("bg-wire-tint");
    expect(bubble(humanOwn.id)).not.toContain("border-dashed");
    expect(bubble(humanCandidate.id)).toContain("self-start");
    expect(bubble(humanCandidate.id)).toContain("bg-surface");
    expect(bubble(agentOwn.id)).toContain("border-dashed");
    expect(bubble(agentOwn.id)).toContain("bg-transparent");
    expect(bubble(agentOwn.id)).toContain("self-end");
  });
});

describe("agent-run folding", () => {
  it("groups consecutive AI messages in a collapsed disclosure with count and readable content", () => {
    const agent1 = message({ origin: "agent", body: "Here are three interview slots." });
    const agent2 = message({
      senderPersonId: CANDIDATE_ID,
      senderName: "Hana Smith",
      senderRole: "candidate",
      origin: "agent",
      body: "Tuesday at ten, please.",
    });
    const human = message({ body: "Confirmed. See you then." });
    const markup = renderThread(detailWith([agent1, agent2, human], null));

    const foldStart = markup.indexOf(`data-testid="agent-run-${agent1.id}"`);
    expect(foldStart).toBeGreaterThan(-1);
    // Closed by default: the fold trigger reports collapsed.
    expect(markup.slice(foldStart, markup.indexOf("</button>", foldStart))).toContain(
      'aria-expanded="false"',
    );
    expect(markup).toContain("代理人AIのやり取り2件");
    // The folded bubbles are still in the DOM, verbatim.
    expect(markup).toContain("Here are three interview slots.");
    expect(markup).toContain("Tuesday at ten, please.");
    // The human message stays a flat bubble outside the run's inner list.
    const fold = markup.slice(foldStart, markup.indexOf("</ol>", foldStart));
    expect(fold).toContain(`data-testid="message-${agent1.id}"`);
    expect(fold).toContain(`data-testid="message-${agent2.id}"`);
    expect(fold).not.toContain(`data-testid="message-${human.id}"`);
  });

  it("a lone agent message never folds; a human message breaks a would-be run", () => {
    const agent1 = message({ origin: "agent", body: "agent-a" });
    const human = message({ body: "human-break" });
    const agent2 = message({ origin: "agent", body: "agent-b" });
    const markup = renderThread(detailWith([agent1, human, agent2], null));
    expect(markup).not.toContain('data-testid="agent-run-');
    expect(markup).not.toContain("代理人AIのやり取り");
  });

  it("foldAgentRuns is the pure run-scan: ≥2 folds, 1 stays, humans break runs", () => {
    const a = { origin: "agent" as const };
    const h = { origin: "human" as const };
    expect(foldAgentRuns([a, a, h, a]).map((segment) => segment.kind)).toEqual([
      "agentRun",
      "message",
      "message",
    ]);
    expect(foldAgentRuns([h, a, a, a]).map((segment) => segment.kind)).toEqual([
      "message",
      "agentRun",
    ]);
    expect(foldAgentRuns([]).length).toBe(0);
  });
});

describe("narrow back link", () => {
  it("is the parent's, not the pane's: the thread pane draws no way back (D-224)", () => {
    // messages.test.tsx owns the link; a child that drew one too would show two.
    expect(renderThread(detailWith([message()], VIEWER_ID))).not.toContain("back-to-messages");
    expect(renderThread(detailWith([message()], null))).not.toContain("back-to-messages");
  });
});

describe("pane shape", () => {
  it("renders a <section> pane — the parent /messages owns the page's ONE <main>", () => {
    const markup = renderThread(detailWith([message()], null));
    expect(markup).not.toContain("<main");
    expect(markup).toContain('data-testid="message-thread-pane"');
  });

  it("heads the room with the candidate and places job topic below, retaining pipeline and status controls (D-057)", () => {
    const markup = renderThread(
      detailWith([message()], null, undefined, {
        topic: {
          kind: "job",
          jobId: TOPIC_JOB_ID,
          jobTitle: "Founding Engineer",
          jobPublished: true,
          openedAt: "2026-07-12T00:00:00Z",
        },
        earlierTopics: [
          {
            kind: "job",
            jobId: "66666666-6666-4666-8666-666666666666",
            jobTitle: "Platform Engineer",
            jobPublished: true,
            openedAt: "2026-07-09T00:00:00Z",
          },
        ],
        // The chat was born from a mutual on Platform Engineer (the detail's
        // at-birth fold) — the opening row stands on this fact alone.
        openedByMutualAt: "2026-07-09T00:00:00Z",
        birthTopic: {
          kind: "job",
          jobId: "66666666-6666-4666-8666-666666666666",
          jobTitle: "Platform Engineer",
          jobPublished: true,
          openedAt: "2026-07-09T00:00:00Z",
        },
      }),
    );
    expect(markup).toMatch(/data-testid="thread-candidate"[^>]*>Hana Smithさん</);
    expect(markup).toMatch(/data-testid="thread-topic"[^>]*>話題: Founding Engineer</);
    expect(markup).toMatch(/data-testid="thread-earlier-topics"[^>]*>これまで: Platform Engineer</);
    // The opening row names the birth topic (the EARLIEST row of the history);
    // the later topic is a topic-change row between the bubbles.
    expect(markup).toMatch(
      /data-testid="sys-opened"[^>]*>Hana SmithさんがPlatform Engineerに興味ありを伝え、両想いになった。このチャットが開いた。</,
    );
    expect(markup).toContain("話題がFounding Engineerに変わった");
    expect(markup).toContain('data-testid="thread-status"');
    expect(markup).toContain('data-testid="assign-self"');
    expect(markup).toContain('data-testid="reply-body"');
  });

  it("the opening row stands at the chat's birth: above the opening message and the topic change, though the completion ran past both", () => {
    // The birth, the opening message and the topic change are on the
    // database's clock; the completing verb, and so `openedByMutualAt`, on
    // the application's, a few milliseconds later.
    const birth = "2026-07-09T00:00:00.000Z";
    const opening = { ...message({ body: "Nice to meet you." }), createdAt: birth };
    const platform = {
      kind: "job",
      jobId: "66666666-6666-4666-8666-666666666666",
      jobTitle: "Platform Engineer",
      jobPublished: true,
      openedAt: birth,
    };
    const detail = detailWith([opening], null, undefined, {
      topic: {
        kind: "job",
        jobId: TOPIC_JOB_ID,
        jobTitle: "Founding Engineer",
        jobPublished: true,
        openedAt: "2026-07-09T00:00:00.002Z",
      },
      earlierTopics: [platform],
      openedByMutualAt: "2026-07-09T00:00:00.005Z",
      birthTopic: platform,
    });
    expect(detail.receivedAt).toBe(birth);
    const markup = renderThread(detail);
    const places = [
      'data-testid="sys-opened"',
      `data-testid="message-${opening.id}"`,
      "話題がFounding Engineerに変わった",
    ].map((needle) => markup.indexOf(needle));
    expect(places.every((place) => place >= 0)).toBe(true);
    expect([...places].sort((a, b) => a - b)).toEqual(places);
  });

  it("a chat a scout's first message opened has NO opening row — the mutual is not a fact of its birth — while a later topic change still is one", () => {
    const markup = renderThread(
      detailWith([message()], null, undefined, {
        topic: {
          kind: "job",
          jobId: TOPIC_JOB_ID,
          jobTitle: "Founding Engineer",
          jobPublished: true,
          openedAt: "2026-07-12T00:00:00Z",
        },
        earlierTopics: [
          {
            kind: "job",
            jobId: "66666666-6666-4666-8666-666666666666",
            jobTitle: "Platform Engineer",
            jobPublished: true,
            openedAt: "2026-07-09T00:00:00Z",
          },
        ],
        openedByMutualAt: null,
        birthTopic: {
          kind: "job",
          jobId: "66666666-6666-4666-8666-666666666666",
          jobTitle: "Platform Engineer",
          jobPublished: true,
          openedAt: "2026-07-09T00:00:00Z",
        },
      }),
    );
    expect(markup).not.toContain('data-testid="sys-opened"');
    expect(markup).not.toContain("このチャットが開いた");
    expect(markup).toContain("話題がFounding Engineerに変わった");
  });
});

describe("conversation assignee person chip", () => {
  const assigneeArea = (markup: string) => {
    const at = markup.indexOf('data-testid="thread-assignee"');
    return markup.slice(at, markup.indexOf("</span></p>", at));
  };

  it("shows the assignee without honorifics with a registered avatar or initials", () => {
    const withImage = renderThread(
      detailWith([message()], VIEWER_ID, {
        name: "Yuji Isobe",
        avatarUrl: "https://signed.example/avatars/isobe/display.jpg",
      }),
    );
    expect(assigneeArea(withImage)).toContain('data-testid="person-chip"');
    expect(assigneeArea(withImage)).toContain(
      'src="https://signed.example/avatars/isobe/display.jpg"',
    );
    expect(assigneeArea(withImage)).toContain("Yuji Isobe");
    expect(assigneeArea(withImage)).not.toContain("さん");
    const initials = renderThread(
      detailWith([message()], VIEWER_ID, { name: "Yuji Isobe", avatarUrl: null }),
    );
    expect(assigneeArea(initials)).toContain('data-testid="person-chip-initial"');
    expect(assigneeArea(initials)).toContain(">Y<");
    expect(assigneeArea(initials)).not.toContain('data-testid="person-chip-image"');
  });

  it("leaves unassigned copy unchanged without a chip", () => {
    const markup = renderThread(detailWith([message()], null));
    expect(assigneeArea(markup)).toContain("未割当");
    expect(assigneeArea(markup)).not.toContain('data-testid="person-chip"');
  });
});

describe("message timestamps in the effective time zone", () => {
  // The instant is 19:00 JST; SSR uses UTC as the device fallback.
  const pinned = () => [
    { ...message(), createdAt: new Date("2026-08-01T10:00:00.000Z").toISOString() },
  ];

  it("shows 19:00 in saved Asia/Tokyo instead of 10:00 UTC for message metadata", () => {
    const markup = renderThread(detailWith(pinned(), VIEWER_ID), "Asia/Tokyo");
    expect(markup).toContain("2026/08/01 19:00");
    expect(markup).not.toContain("2026/08/01 10:00");
  });

  it("uses 10:00 UTC for server rendering without a saved zone", () => {
    const markup = renderThread(detailWith(pinned(), VIEWER_ID), null);
    expect(markup).toContain("2026/08/01 10:00");
    expect(markup).not.toContain("19:00");
  });
});

function expectDayOfContactRow(markup: string) {
  expect(markup).toContain('data-testid="thread-slot-propose-contact-phone"');
  expect(markup).toContain('data-testid="thread-slot-propose-contact-email"');
  expect(markup).toContain('data-testid="thread-slot-propose-contact-note"');
  expect(markup).toContain(jaMessages.slots.contactHint);
  expect(markup).not.toMatch(/name="contact(Phone|Email|Note)"[^>]*required/);
}

describe("interview slots proposed from the room", () => {
  const JOB_ID = "77777777-7777-4777-8777-777777777777";
  const conversationDetail = () => ({
    ...detailWith([message({ senderRole: "employer" })], VIEWER_ID),
    jobId: JOB_ID,
  });

  it("shows empty text and a proposal form on mutual job threads without slots", () => {
    const markup = renderThread({ ...conversationDetail(), pairMutual: true });
    expect(markup).toContain('data-testid="thread-slot-section"');
    expect(markup).toContain("面談日程");
    expect(markup).toContain('data-testid="thread-slots-empty"');
    expect(markup).toContain('data-testid="thread-slot-propose-form"');
    expect(markup).toContain('data-testid="thread-slot-propose-date"');
    // The day-of contact row (D-044): three optional fields + the fallback hint.
    expectDayOfContactRow(markup);
    // The 15-minute step rides both time inputs (the pipeline form's shape).
    expect(markup.match(/step="900"/g)?.length).toBe(2);
    expect(markup).not.toContain('data-testid="thread-slot-locked-note"');
  });

  it("omits the section without mutual interest or slots", () => {
    const markup = renderThread(conversationDetail());
    expect(markup).not.toContain('data-testid="thread-slot-section"');
  });

  it("retains existing slots but replaces proposals with locked text without mutual interest", () => {
    const slot = threadInterviewSlot({ status: "proposed" });
    const markup = renderThread({ ...conversationDetail(), interviewSlots: [slot] });
    expect(markup).toContain('data-testid="thread-slot-section"');
    expect(markup).toContain(`data-testid="thread-slot-${slot.id}"`);
    expect(markup).not.toContain('data-testid="thread-slot-propose-form"');
    expect(markup).toContain('data-testid="thread-slot-locked-note"');
  });

  it("replaces cancellation with one message only for started confirmed slots", () => {
    const started = threadInterviewSlot({
      status: "confirmed",
      candidateResponse: "accepted",
      started: true,
    });
    const upcoming = threadInterviewSlot({ status: "confirmed", candidateResponse: "accepted" });
    const markup = renderThread({
      ...conversationDetail(),
      pairMutual: true,
      interviewSlots: [started, upcoming],
    });
    expect(markup).not.toContain(`data-testid="thread-slot-cancel-${started.id}"`);
    expect(markup).toContain(`data-testid="thread-slot-started-${started.id}"`);
    expect(markup).toContain(jaMessages.slots.started);
    // The calendar link stays beside the sentence (the mock's `started` scene).
    expect(markup).toContain(`data-testid="thread-slot-ics-${started.id}"`);
    // A confirmed slot still ahead keeps today's hand and no sentence.
    expect(markup).toContain(`data-testid="thread-slot-cancel-${upcoming.id}"`);
    expect(markup).not.toContain(`data-testid="thread-slot-started-${upcoming.id}"`);
  });

  it("lists confirmations and named, candidate or anonymous cancellations with quotes but no proposal or response events", () => {
    const confirmed = threadInterviewSlot({
      status: "confirmed",
      candidateResponse: "accepted",
      confirmedAt: "2026-07-20T09:00:00.000Z",
    });
    const byStaff = threadInterviewSlot({
      status: "cancelled",
      confirmedAt: "2026-07-21T09:00:00.000Z",
      cancelledAt: "2026-07-22T09:00:00.000Z",
      cancelledBy: "employer",
      cancelledByName: "Hana Recruiter",
    });
    const byCandidate = threadInterviewSlot({
      status: "cancelled",
      candidateResponse: "declined",
      confirmedAt: "2026-07-23T09:00:00.000Z",
      cancelledAt: "2026-07-24T09:00:00.000Z",
      cancelledBy: "candidate",
      candidateAvailabilityNote: "Weekday evenings",
    });
    const byNobody = threadInterviewSlot({
      status: "cancelled",
      confirmedAt: "2026-07-25T09:00:00.000Z",
      cancelledAt: "2026-07-26T09:00:00.000Z",
      cancelledBy: "employer",
    });
    const withdrawn = threadInterviewSlot({ status: "cancelled" });
    // A recorded reproposal stamps the instant and the actor on a PROPOSED
    // slot: not an interview's cancellation, so neither row nor label.
    const reproposed = threadInterviewSlot({
      status: "cancelled",
      cancelledAt: "2026-07-27T09:00:00.000Z",
      cancelledBy: "employer",
      cancelledByName: "Hana Recruiter",
    });
    const markup = renderThread({
      ...conversationDetail(),
      pairMutual: true,
      interviewSlots: [confirmed, byStaff, byCandidate, byNobody, withdrawn, reproposed],
    });
    expect(markup).toContain(`data-testid="sys-slot-confirmed-${confirmed.id}"`);
    expect(markup).toContain("の面談が確定しました");
    expect(markup).not.toContain(`data-testid="sys-slot-cancelled-${confirmed.id}"`);
    expect(markup).toContain(`data-testid="sys-slot-cancelled-${byStaff.id}"`);
    expect(markup).toContain("の面談をHana Recruiterさんが取り消しました");
    expect(markup).toContain(`data-testid="sys-slot-cancelled-${byCandidate.id}"`);
    expect(markup).toContain("の面談をHana Smithさんが取り消しました");
    expect(markup).toContain('data-testid="sys-availability-note"');
    expect(markup).toContain("Hana Smithさんの都合のいい時間帯: 「Weekday evenings」");
    expect(markup).toContain(`data-testid="sys-slot-cancelled-${byNobody.id}"`);
    expect(markup).toContain("の面談を取り消しました");
    // A proposed slot's withdrawal leaves no row; proposals and responses never do.
    expect(markup).not.toContain(`data-testid="sys-slot-confirmed-${withdrawn.id}"`);
    expect(markup).not.toContain(`data-testid="sys-slot-cancelled-${withdrawn.id}"`);
    expect(markup).not.toContain('data-testid="sys-slot-proposed');
    expect(markup).not.toContain('data-testid="sys-slot-responded');
    // The schedule section's cancelled rows say who and when beside the chip,
    // and quote the words under the row; the withdrawal says nothing.
    expect(markup).toContain(`data-testid="thread-slot-cancelled-${byStaff.id}"`);
    expect(markup).toContain("にHana Recruiterさんが取り消しました");
    expect(markup).toContain(`data-testid="thread-slot-cancelled-${byCandidate.id}"`);
    expect(markup).toContain("にHana Smithさんが取り消しました");
    expect(markup).toContain(`data-testid="thread-slot-cancelled-${byNobody.id}"`);
    expect(markup).toContain("に取り消しました");
    expect(markup).toContain(`data-testid="thread-slot-note-${byCandidate.id}"`);
    expect(markup).not.toContain(`data-testid="thread-slot-note-${byStaff.id}"`);
    expect(markup).not.toContain(`data-testid="thread-slot-cancelled-${withdrawn.id}"`);
    expect(markup).not.toContain(`data-testid="thread-slot-cancelled-${reproposed.id}"`);
    expect(markup).not.toContain(`data-testid="sys-slot-cancelled-${reproposed.id}"`);
    expect(markup).not.toContain(`data-testid="sys-slot-confirmed-${reproposed.id}"`);
  });

  it("confirms cancellation of confirmed slots but keeps proposed cancellation immediate", () => {
    const confirmed = threadInterviewSlot({
      status: "confirmed",
      candidateResponse: "accepted",
      confirmedAt: "2026-07-20T09:00:00.000Z",
    });
    const proposed = threadInterviewSlot({ status: "proposed" });
    const markup = renderThread({
      ...conversationDetail(),
      pairMutual: true,
      interviewSlots: [confirmed, proposed],
    });
    // Idle: the trigger stands as a button (never a submit — Enter cannot
    // skip the question); the question and the danger hand are not drawn.
    expect(markup).toMatch(
      new RegExp(`<button[^>]*type="button"[^>]*data-testid="thread-slot-cancel-${confirmed.id}"`),
    );
    expect(markup).not.toContain(`data-testid="thread-slot-cancel-confirm-${confirmed.id}"`);
    expect(markup).not.toContain(`data-testid="thread-slot-cancel-question-${confirmed.id}"`);
    // The proposed slot's withdrawal is one press.
    expect(markup).toMatch(
      new RegExp(`<button[^>]*type="submit"[^>]*data-testid="thread-slot-cancel-${proposed.id}"`),
    );
  });

  it("allows confirmation and cancellation on proposals, only cancellation after confirmation and neither after cancellation", () => {
    const proposed = threadInterviewSlot({ status: "proposed" });
    const confirmed = threadInterviewSlot({ status: "confirmed", candidateResponse: "accepted" });
    const cancelled = threadInterviewSlot({ status: "cancelled" });
    const markup = renderThread({
      ...conversationDetail(),
      pairMutual: true,
      interviewSlots: [proposed, confirmed, cancelled],
    });
    expect(markup).toContain(`data-testid="thread-slot-confirm-${proposed.id}"`);
    expect(markup).toContain(`data-testid="thread-slot-cancel-${proposed.id}"`);
    expect(markup).not.toContain(`data-testid="thread-slot-confirm-${confirmed.id}"`);
    expect(markup).toContain(`data-testid="thread-slot-cancel-${confirmed.id}"`);
    expect(markup).not.toContain(`data-testid="thread-slot-confirm-${cancelled.id}"`);
    expect(markup).not.toContain(`data-testid="thread-slot-cancel-${cancelled.id}"`);
    // Status labels + the candidate response line (cancelled rows drop it).
    expect(markup).toContain("提案中");
    expect(markup).toContain("取消済み");
    expect(markup).toContain("候補者: 都合が合う");
    expect(markup).toContain(`data-testid="thread-slot-response-${proposed.id}"`);
    expect(markup).not.toContain(`data-testid="thread-slot-response-${cancelled.id}"`);
    expect(markup).toContain(`data-testid="thread-slot-ics-${confirmed.id}"`);
    expect(markup).toContain(`href="/interview-slots/${confirmed.id}/calendar.ics"`);
    expect(markup).not.toContain(`data-testid="thread-slot-ics-${proposed.id}"`);
    expect(markup).not.toContain(`data-testid="thread-slot-ics-${cancelled.id}"`);
  });

  it("omits slots on jobless threads", () => {
    const markup = renderThread({
      ...detailWith([message()], VIEWER_ID),
      pairMutual: true,
      interviewSlots: [threadInterviewSlot()],
    });
    expect(markup).not.toContain('data-testid="thread-slot-section"');
  });

  const AGREED_ID = "77777777-7777-4777-8777-777777777777";
  const agreedDetail = (extra: Record<string, unknown> = {}) => ({
    ...detailWith([message()], VIEWER_ID, undefined, {
      topic: { kind: "agreement", agreementId: AGREED_ID, openedAt: "2026-07-20T03:00:00Z" },
      agreement: {
        id: AGREED_ID,
        recordedAt: "2026-07-20T02:00:00Z",
        answer: "proceed",
        answeredAt: "2026-07-20T03:00:00Z",
      },
    }),
    ...extra,
  });

  it("shows proposals and context-specific contact copy for proceeding agreements without checking mutual interest", () => {
    const markup = renderThread(agreedDetail());
    expect(markup).toContain('data-testid="thread-slot-section"');
    expect(markup).toContain('data-testid="thread-slot-propose-form"');
    expect(markup).not.toContain('data-testid="thread-slot-locked-note"');
    expect(markup).toContain(jaMessages.slots.contactHintAgreedTerms);
    expect(markup).not.toContain(jaMessages.slots.contactHint);
    // No job: no pipeline link, no unpublished chip.
    expect(markup).not.toContain('data-testid="thread-pipeline-link"');
  });

  it("retains only rows for closed agreement rooms", () => {
    const slot = threadInterviewSlot({ status: "proposed" });
    const markup = renderThread(
      agreedDetail({
        interviewSlots: [slot],
        closedAt: new Date("2026-07-21T00:00:00Z").toISOString(),
      }),
    );
    expect(markup).toContain(`data-testid="thread-slot-${slot.id}"`);
    expect(markup).not.toContain('data-testid="thread-slot-propose-form"');
  });
});

describe("agreement candidacy state", () => {
  const AGREED_ID = "77777777-7777-4777-8777-777777777777";
  const CANDIDACY_ID = "99999999-9999-4999-8999-999999999999";
  const doneSlot = (extra: Parameters<typeof threadInterviewSlot>[0] = {}) =>
    threadInterviewSlot({
      status: "confirmed",
      candidateResponse: "accepted",
      done: true,
      ...extra,
    });
  const seatDetail = (extra: Record<string, unknown> = {}) => ({
    ...detailWith([message()], VIEWER_ID, undefined, {
      topic: { kind: "agreement", agreementId: AGREED_ID, openedAt: "2026-07-20T03:00:00Z" },
      agreement: {
        id: AGREED_ID,
        recordedAt: "2026-07-20T02:00:00Z",
        answer: "proceed",
        answeredAt: "2026-07-20T03:00:00Z",
      },
    }),
    candidacy: { id: CANDIDACY_ID, state: "applied" },
    ...extra,
  });
  const sectionOf = (markup: string) =>
    markup.match(/<section[^>]*data-testid="thread-slot-section"[\s\S]*?<\/section>/)?.[0] ?? "";

  it("offers neutral pass and decline actions for completed unrecorded slots at application stage without pipeline links", () => {
    const slot = doneSlot();
    const markup = renderThread(seatDetail({ interviewSlots: [slot] }));
    const section = sectionOf(markup);
    expect(section).toContain('data-testid="thread-slot-stance"');
    expect(section).toContain(jaPipeline.candidacy.nowHeading);
    expect(section).toContain(jaPipeline.candidacyState.applied);
    expect(section).toContain(`data-testid="thread-slot-verdict-passed-${slot.id}"`);
    expect(section).toContain(jaPipeline.candidacy.verdictPass);
    expect(section).toContain(`data-testid="thread-slot-decline-open-${slot.id}"`);
    // Nothing recorded yet: no result-pair sentence.
    expect(section).not.toContain(`data-testid="thread-slot-verdict-${slot.id}"`);
    // A current position and a company record, never the person's decision
    // (D-058): the stance line and the hands carry no amber — the confirmed
    // slot's own status chip (the record tone) is the row's existing face.
    const stance = section.match(/<p[^>]*data-testid="thread-slot-stance"[\s\S]*?<\/p>/)?.[0] ?? "";
    const hands = section.slice(section.indexOf('name="record-verdict"'));
    for (const cls of [...RECORD_TONE_CLASSES, RECORD_MARKER_CLASS]) {
      expect(stance).not.toContain(cls);
      expect(hands.slice(0, hands.indexOf('name="cancel-slot"'))).not.toContain(cls);
    }
    expect(markup).not.toContain('data-testid="thread-pipeline-link"');
    // The pipeline page's own bare ids never leak into the chat.
    expect(markup).not.toContain('data-testid="decline-open"');
    expect(markup).not.toContain('data-testid="record-verdict-passed"');
  });

  it("shows dated pass and pending candidate response without actions while retaining applied state", () => {
    const slot = doneSlot({ employerVerdict: "passed", employerVerdictAt: "2026-08-02T01:00:00Z" });
    const section = sectionOf(renderThread(seatDetail({ interviewSlots: [slot] })));
    expect(section).toContain(`data-testid="thread-slot-verdict-${slot.id}"`);
    expect(section).toContain("通過（2026/08/02 1:00）");
    expect(section).toContain(jaPipeline.candidacy.resultPairPending);
    expect(section).not.toContain(`data-testid="thread-slot-verdict-passed-${slot.id}"`);
    expect(section).not.toContain(`data-testid="thread-slot-decline-open-${slot.id}"`);
    expect(section).toContain(jaPipeline.candidacyState.applied);
    // The candidate's continue joins the sentence with its date.
    const both = doneSlot({
      employerVerdict: "passed",
      employerVerdictAt: "2026-08-02T01:00:00Z",
      candidateVerdict: "continue",
      candidateVerdictAt: "2026-08-02T02:00:00Z",
    });
    expect(sectionOf(renderThread(seatDetail({ interviewSlots: [both] })))).toContain(
      "継続希望（2026/08/02 2:00）",
    );
  });

  it("shows terminal decline without actions after rejection", () => {
    const slot = doneSlot({
      employerVerdict: "declined",
      employerVerdictAt: "2026-08-02T01:00:00Z",
    });
    const section = sectionOf(
      renderThread(
        seatDetail({ interviewSlots: [slot], candidacy: { id: CANDIDACY_ID, state: "declined" } }),
      ),
    );
    expect(section).toContain(jaPipeline.candidacyState.declined);
    expect(section).toContain(jaPipeline.candidacy.resultPairDeclined);
    expect(section).not.toContain(`data-testid="thread-slot-verdict-passed-${slot.id}"`);
  });

  it("retains status but omits actions before completion, during proposals and from offer onward", () => {
    const future = threadInterviewSlot({ status: "confirmed", candidateResponse: "accepted" });
    const proposed = threadInterviewSlot({ status: "proposed" });
    const markup = renderThread(seatDetail({ interviewSlots: [future, proposed] }));
    expect(markup).toContain('data-testid="thread-slot-stance"');
    expect(markup).not.toContain("thread-slot-verdict-passed-");
    expect(markup).not.toContain("thread-slot-decline-open-");
    const done = doneSlot();
    const offered = renderThread(
      seatDetail({ interviewSlots: [done], candidacy: { id: CANDIDACY_ID, state: "offered" } }),
    );
    expect(offered).toContain(jaPipeline.candidacyState.offered);
    expect(offered).not.toContain(`data-testid="thread-slot-verdict-passed-${done.id}"`);
  });

  it("allows completed interview recording in closed rooms and omits state for agreements without candidacies", () => {
    const slot = doneSlot();
    const closed = renderThread(
      seatDetail({ interviewSlots: [slot], closedAt: "2026-08-03T00:00:00Z" }),
    );
    expect(closed).toContain(`data-testid="thread-slot-verdict-passed-${slot.id}"`);
    expect(closed).not.toContain('data-testid="thread-slot-propose-form"');
    const seatless = renderThread(seatDetail({ candidacy: null }));
    expect(seatless).not.toContain('data-testid="thread-slot-stance"');
  });

  describe("the agreed terms' rows and the pass before an interview", () => {
    const EARLIER_ID = "88888888-8888-4888-8888-888888888888";
    const terms = (extra: Record<string, unknown> = {}) => ({
      agreementId: AGREED_ID,
      agreedAt: "2026-07-20T03:00:00Z",
      state: null,
      running: true,
      awaitsResult: false,
      ...extra,
    });
    const rowsOf = (markup: string) =>
      markup.match(/<section[^>]*data-testid="thread-agreed-terms"[\s\S]*?<\/section>/)?.[0] ?? "";

    it("offers the pass on terms that have no selection record yet, and on a record before any result waits", () => {
      for (const [candidacy, state] of [
        [null, null],
        [{ id: CANDIDACY_ID, state: "applied" }, "applied"],
      ] as const) {
        const rows = rowsOf(
          renderThread(seatDetail({ candidacy, agreedTerms: [terms({ state })] })),
        );
        expect(rows).toContain("2026/07/20に合意。");
        expect(rows).toContain(`data-testid="thread-agreed-terms-pass-open-${AGREED_ID}"`);
        expect(rows).toContain(jaPipeline.board.decline);
        // The topic's state is the slot section's stance line: the row repeats no chip.
        expect(rows).not.toContain("thread-agreed-terms-state-");
        // A company record, never the person's decision: no amber.
        expect(rows).not.toMatch(/amber|bg-decision/);
      }
    });

    it("keeps a new question visible even when a new interview starts on the previous terms", () => {
      const ended = terms({ state: "withdrawn", running: false });
      const detail = seatDetail({
        candidacy: { id: CANDIDACY_ID, state: "withdrawn" },
        agreedTerms: [ended],
      });
      const record = 'data-testid="record-agreement"';
      expect(renderThread(detail)).toContain(record);
      const waiting = "thread-agreement-waiting";
      const masked = { id: AGREED_ID, answer: null, recordedAt: "2026-07-20T02:00:00Z" };
      expect(renderThread({ ...detail, agreement: masked })).not.toContain(waiting);
      const id = "77777777-7777-4777-8777-777777777778";
      for (const origin of ["chat", "proposal"]) {
        for (const answer of [null, "decline"]) {
          const agreement = { id, origin, answer, recordedAt: "2026-07-21T03:00:00Z" };
          const running = renderThread(
            seatDetail({ agreedTerms: [terms({ state: "applied" })], agreement }),
          );
          expect(running.includes(waiting)).toBe(answer === null);
          expect(running).not.toContain("thread-agreement-declined");
          expect(running).not.toContain(record);
          expect(running).toContain("thread-agreement-topic-now");
          const markup = renderThread({ ...detail, agreement });
          expect(markup).toContain("thread-agreement-topic-now");
          expect(markup).toContain(answer ? "thread-agreement-declined" : waiting);
          expect(markup).toContain(jaMessages.slots.withdrawnTermsNote);
          expect(markup.includes(record)).toBe(answer !== null);
        }
      }
      for (const override of [
        { agreedTerms: [] },
        { agreedTerms: [terms(), { ...ended, agreementId: EARLIER_ID }] },
        { viewerCanReply: false },
        { closedAt: "2026-07-21T03:00:00Z" },
      ])
        expect(renderThread({ ...detail, ...override })).not.toContain(record);
      expect(renderThread(detail, null, null, { recordOnly: true })).not.toContain(record);
    });

    it("shows the person's withdrawal as the state and draws neither the pass nor a form to propose an interview", () => {
      const markup = renderThread(
        seatDetail({
          candidacy: { id: CANDIDACY_ID, state: "withdrawn" },
          agreedTerms: [terms({ state: "withdrawn", running: false })],
        }),
      );
      const stance =
        markup.match(/<p[^>]*data-testid="thread-slot-stance"[\s\S]*?<\/p>/)?.[0] ?? "";
      expect(stance).toContain(jaPipeline.candidacyState.withdrawn);
      expect(markup).not.toContain("thread-agreed-terms-pass-open-");
      expect(markup).not.toContain('data-testid="thread-slot-propose-form"');
      // The pair is mutual, so the sentence in the form's place says the withdrawal.
      expect(markup).not.toContain('data-testid="thread-slot-locked-note"');
      expect(markup).toContain(jaMessages.slots.withdrawnTermsNote);
      // After the company's own pass the form stays: a pass can be followed by a new proposal.
      const passed = renderThread(
        seatDetail({
          candidacy: { id: CANDIDACY_ID, state: "declined" },
          agreedTerms: [terms({ state: "declined", running: false })],
        }),
      );
      expect(passed).not.toContain("thread-agreed-terms-pass-open-");
      expect(passed).toContain('data-testid="thread-slot-propose-form"');
    });

    it("draws no pass while a completed interview waits for its result, from an offer on, in a closed chat, or on a chat read as a record", () => {
      const noHand = [
        renderThread(
          seatDetail({ agreedTerms: [terms({ state: "applied", awaitsResult: true })] }),
        ),
        renderThread(
          seatDetail({
            candidacy: { id: CANDIDACY_ID, state: "offered" },
            agreedTerms: [terms({ state: "offered" })],
          }),
        ),
        renderThread(seatDetail({ closedAt: "2026-08-03T00:00:00Z", agreedTerms: [terms()] })),
        renderThread(seatDetail({ agreedTerms: [terms()] }), null, null, { recordOnly: true }),
      ];
      for (const markup of noHand) {
        expect(rowsOf(markup)).toContain("2026/07/20に合意。");
        expect(markup).not.toContain("thread-agreed-terms-pass-open-");
      }
    });

    it("gives terms that are no longer the topic their own row with their state and their own pass", () => {
      const onJob = renderThread({
        ...detailWith([message({ senderRole: "employer" })], VIEWER_ID),
        jobId: "77777777-7777-4777-8777-777777777777",
        pairMutual: true,
        agreedTerms: [
          terms({ agreementId: EARLIER_ID, state: "applied" }),
          terms({ state: "withdrawn", running: false }),
        ],
      });
      const rows = rowsOf(onJob);
      expect(rows).toContain(`data-testid="thread-agreed-terms-pass-open-${EARLIER_ID}"`);
      expect(rows).not.toContain(`data-testid="thread-agreed-terms-pass-open-${AGREED_ID}"`);
      const ended =
        rows.match(
          new RegExp(`<li[^>]*data-testid="thread-agreed-terms-${AGREED_ID}"[\\s\\S]*?</li>`),
        )?.[0] ?? "";
      expect(ended).toContain(jaPipeline.candidacyState.withdrawn);
    });

    it("draws no section when the loader's answer carries no terms", () => {
      expect(renderThread(seatDetail())).not.toContain('data-testid="thread-agreed-terms"');
      expect(renderThread(seatDetail({ agreedTerms: [] }))).not.toContain(
        'data-testid="thread-agreed-terms"',
      );
    });
  });

  describe("the jobs with mutual interest and the pass before an interview", () => {
    const JOB_ID = "77777777-7777-4777-8777-777777777777";
    const EARLIER_JOB_ID = "99999999-9999-4999-8999-999999999999";
    const mutualJob = (extra: Record<string, unknown> = {}) => ({
      jobId: JOB_ID,
      jobTitle: "Founding Engineer",
      mutualSince: "2026-07-20T03:00:00Z",
      state: null,
      ...extra,
    });
    const jobDetail = (extra: Record<string, unknown>) => ({
      ...detailWith([message({ senderRole: "employer" })], VIEWER_ID),
      jobId: JOB_ID,
      pairMutual: true,
      ...extra,
    });
    const rowsOf = (markup: string) =>
      markup.match(/<section[^>]*data-testid="thread-mutual-jobs"[\s\S]*?<\/section>/)?.[0] ?? "";

    it("shows each job with the day since when interest is mutual and the pass, without the amber of a person's decision", () => {
      const rows = rowsOf(
        renderThread(
          jobDetail({
            mutualJobs: [
              mutualJob(),
              mutualJob({ jobId: EARLIER_JOB_ID, jobTitle: "Earlier Role" }),
            ],
          }),
        ),
      );
      expect(rows).toContain(jaMessages.thread.mutualJobsHeading);
      expect(rows).toContain("Founding Engineer");
      expect(rows).toContain("Earlier Role");
      expect(rows).toContain(jaJobs.room.mutualBand.date.replace("{date}", "2026/07/20"));
      for (const jobId of [JOB_ID, EARLIER_JOB_ID]) {
        expect(rows).toContain(`data-testid="thread-mutual-job-pass-open-${jobId}"`);
      }
      expect(rows).not.toMatch(/amber|bg-decision/);
    });

    it.each(["declined", "withdrawn"] as const)(
      "after the end the row stays with the state %s and without the pass",
      (state) => {
        const rows = rowsOf(renderThread(jobDetail({ mutualJobs: [mutualJob({ state })] })));
        expect(rows).toContain("Founding Engineer");
        expect(rows).toContain(jaPipeline.candidacyState[state]);
        expect(rows).not.toContain("thread-mutual-job-pass-open-");
      },
    );

    it("draws the rows without a pass in a closed chat and on a chat read as a record", () => {
      const detail = { mutualJobs: [mutualJob()] };
      for (const markup of [
        renderThread(jobDetail({ ...detail, closedAt: "2026-08-03T00:00:00Z" })),
        renderThread(jobDetail(detail), null, null, { recordOnly: true }),
      ]) {
        expect(rowsOf(markup)).toContain("Founding Engineer");
        expect(markup).not.toContain("thread-mutual-job-pass-open-");
      }
    });

    it("says that the person withdrew where the proposal form stood, until they say again that they are interested", () => {
      const withdrawn = renderThread(jobDetail({ awaitsRenewedInterest: true }));
      expect(withdrawn).not.toContain('data-testid="thread-slot-propose-form"');
      expect(withdrawn).not.toContain('data-testid="thread-slot-locked-note"');
      expect(withdrawn).toContain(jaMessages.refusal.candidate_withdrawn);
      const renewed = renderThread(jobDetail({ awaitsRenewedInterest: false }));
      expect(renewed).toContain('data-testid="thread-slot-propose-form"');
      expect(renewed).not.toContain(jaMessages.refusal.candidate_withdrawn);
      const closed = renderThread(
        jobDetail({ awaitsRenewedInterest: true, closedAt: "2026-08-03T00:00:00Z" }),
      );
      expect(closed).not.toContain(jaMessages.refusal.candidate_withdrawn);
    });

    it("draws no section when the loader's answer carries no jobs", () => {
      expect(rowsOf(renderThread(jobDetail({})))).toBe("");
      expect(rowsOf(renderThread(jobDetail({ mutualJobs: [] })))).toBe("");
    });
  });

  it("leaves job topic results and actions on the pipeline page", () => {
    const slot = doneSlot({ employerVerdict: "passed", employerVerdictAt: "2026-08-02T01:00:00Z" });
    const onJob = renderThread({
      ...detailWith([message({ senderRole: "employer" })], VIEWER_ID),
      jobId: "77777777-7777-4777-8777-777777777777",
      pairMutual: true,
      interviewSlots: [slot],
      candidacy: { id: CANDIDACY_ID, state: "applied" },
    });
    expect(onJob).toContain(`data-testid="thread-slot-${slot.id}"`);
    expect(onJob).not.toContain('data-testid="thread-slot-stance"');
    expect(onJob).not.toContain(`data-testid="thread-slot-verdict-${slot.id}"`);
    expect(onJob).not.toContain(`data-testid="thread-slot-verdict-passed-${slot.id}"`);
    expect(onJob).not.toContain(`data-testid="thread-slot-decline-open-${slot.id}"`);
    expect(onJob).toContain('data-testid="thread-pipeline-link"');
  });
});

describe("rooms closed by time", () => {
  it("replaces replies with closure text in both realms even for assignees", () => {
    const closed = {
      ...detailWith([message()], VIEWER_ID),
      closedAt: new Date("2026-07-20T00:00:00Z").toISOString(),
    };
    const markup = renderThread(closed);
    expect(markup).toContain('data-testid="thread-closed-note"');
    expect(markup).toContain("このチャットは閉じました。記録として残ります。");
    // The composer disappears whole — and the participant-gate note does not
    // take its place (the two reasons are different facts).
    expect(markup).not.toContain('data-testid="reply-body"');
    expect(markup).not.toContain('data-testid="reply-locked-note"');
    // The record itself stays readable.
    expect(markup).toContain('data-testid="thread-messages"');
  });

  it("hides proposals without a nonmutual explanation after closure", () => {
    const open = {
      ...detailWith([message()], VIEWER_ID),
      // The slot seat needs a job subject and a resolved candidate.
      jobId: "77777777-7777-4777-8777-777777777777",
      pairMutual: true,
      interviewSlots: [threadInterviewSlot()],
    };
    // Open: the propose arm is there and the not-mutual reason is not.
    const openMarkup = renderThread(open);
    expect(openMarkup).toContain('data-testid="thread-slot-propose"');
    expect(openMarkup).not.toContain('data-testid="thread-slot-locked-note"');

    // Closed: the arm goes — and the not-mutual sentence must NOT take its
    // place, because this pair IS mutual. Two facts, two sentences.
    const closedMarkup = renderThread({
      ...open,
      closedAt: new Date("2026-07-20T00:00:00Z").toISOString(),
    });
    expect(closedMarkup).not.toContain('data-testid="thread-slot-propose"');
    expect(closedMarkup).not.toContain('data-testid="thread-slot-locked-note"');
    // The scheduled record itself stays readable.
    expect(closedMarkup).toContain('data-testid="thread-slots"');
  });

  it("keeps the composer in open rooms", () => {
    const markup = renderThread(detailWith([message()], VIEWER_ID));
    expect(markup).not.toContain('data-testid="thread-closed-note"');
    expect(markup).toContain('data-testid="reply-body"');
  });
});

describe("shared candidate contacts (D-045)", () => {
  const renderWith = (
    sharedContacts: { email?: string; phone?: string } | null,
    detail: Record<string, unknown> = detailWith([message()], null),
  ) => renderThread(detail, null, sharedContacts);

  it("shows formatted phone and email below the header with compact tel and mailto links", () => {
    const markup = renderWith({ email: "hanako@example.com", phone: "+81 9012345678" });
    expect(markup).toContain('data-testid="thread-shared-contacts"');
    expect(markup).toContain(jaMessages.thread.sharedContacts);
    expect(markup).toContain('href="tel:+819012345678"');
    expect(markup).toContain(">+81 9012345678<");
    expect(markup).toContain('href="mailto:hanako@example.com"');
  });

  it("renders only provided contact methods", () => {
    const emailOnly = renderWith({ email: "hanako@example.com" });
    expect(emailOnly).toContain('href="mailto:hanako@example.com"');
    expect(emailOnly).not.toContain('href="tel:');
    const phoneOnly = renderWith({ phone: "+81 9012345678" });
    expect(phoneOnly).toContain('href="tel:+819012345678"');
    expect(phoneOnly).not.toContain('href="mailto:');
  });

  it("preserves shared contacts after closure (D-010)", () => {
    const closed = { ...detailWith([message()], null), closedAt: "2026-07-20T00:00:00Z" };
    const markup = renderWith({ email: "hanako@example.com" }, closed);
    expect(markup).toContain('data-testid="thread-shared-contacts"');
    expect(markup).toContain('href="mailto:hanako@example.com"');
  });

  it("omits the entire row without shared contacts", () => {
    const markup = renderWith(null);
    expect(markup).not.toContain("thread-shared-contacts");
    expect(markup).not.toContain(jaMessages.thread.sharedContacts);
    expect(markup).not.toContain('href="mailto:');
  });
});

describe("agreement record section", () => {
  const JOB_ID = "77777777-7777-4777-8777-777777777777";
  const AGREEMENT_ID = "99999999-9999-4999-8999-999999999999";
  const jobTopic = {
    kind: "job",
    jobId: JOB_ID,
    jobTitle: "Founding Engineer",
    jobPublished: true,
    openedAt: "2026-07-01T00:00:00Z",
  };
  const agreementTopic = {
    kind: "agreement",
    agreementId: AGREEMENT_ID,
    openedAt: "2026-07-20T03:00:00Z",
  };
  const mutualDetail = (extra: Record<string, unknown> = {}) => ({
    ...detailWith([message({ senderRole: "employer" })], VIEWER_ID, undefined, extra),
    jobId: JOB_ID,
    topic: jobTopic,
    earlierTopics: [],
    pairMutual: true,
  });
  const sectionOf = (markup: string) =>
    markup.match(/<section[^>]*data-testid="thread-agreement"[\s\S]*?<\/section>/)?.[0] ?? "";

  it("offers mutual pairs a neutral agreement action and consequence explanation without a note field", () => {
    const markup = renderThread(mutualDetail());
    const section = sectionOf(markup);
    expect(section).toContain(jaMessages.thread.agreement.heading);
    expect(section).toContain('data-testid="record-agreement"');
    expect(section).toContain(jaMessages.thread.agreement.record);
    expect(section).toContain('name="_action" value="record-agreement"');
    expect(section).toContain("Hana Smithさんの決めることに届きます");
    // The record is the fact only (product canon §3 6.): no field for the terms.
    expect(section).not.toContain("<textarea");
    expect(section).not.toMatch(/<input(?![^>]*type="hidden")/);
    // A company move is never amber (D-060): the amber face is the candidate's answer alone.
    expect(section).not.toContain("bg-amber-tint");
    expect(section).not.toMatch(/thread-agreement-(waiting|declined|topic-now)/);
  });

  it("shows only date and status for pending records", () => {
    const markup = renderThread(
      mutualDetail({
        agreement: {
          id: AGREEMENT_ID,
          recordedAt: "2026-07-15T01:00:00Z",
          answer: null,
          answeredAt: null,
        },
      }),
    );
    const section = sectionOf(markup);
    expect(section).toMatch(
      /data-testid="thread-agreement-waiting"[^>]*>2026\/07\/15に記録しました。Hana Smithさんの答え待ちです。</,
    );
    expect(section).not.toContain('data-testid="record-agreement"');
  });

  it("offers recording again after decline with plain text instead of a chip", () => {
    const markup = renderThread(
      mutualDetail({
        agreement: {
          id: AGREEMENT_ID,
          recordedAt: "2026-07-15T01:00:00Z",
          answer: "decline",
          answeredAt: "2026-07-16T01:00:00Z",
        },
      }),
    );
    const section = sectionOf(markup);
    expect(section).toMatch(
      /<p[^>]*data-testid="thread-agreement-declined"[^>]*>2026\/07\/15の記録に「進めない」の答え。もう一度記録できます。</,
    );
    expect(section).toContain('data-testid="record-agreement"');
  });

  it("distinguishes pending and declined proposal records with a renewed proposal option", () => {
    const waiting = sectionOf(
      renderThread(
        mutualDetail({
          agreement: {
            id: AGREEMENT_ID,
            origin: "proposal",
            recordedAt: "2026-07-15T01:00:00Z",
            answer: null,
            answeredAt: null,
            threadId: null,
          },
        }),
      ),
    );
    expect(waiting).toMatch(
      /data-testid="thread-agreement-waiting"[^>]*>2026\/07\/15に求人によらない条件で提案しました。Hana Smithさんの答え待ちです。</,
    );
    expect(waiting).not.toContain('data-testid="record-agreement"');
    const declined = sectionOf(
      renderThread(
        mutualDetail({
          agreement: {
            id: AGREEMENT_ID,
            origin: "proposal",
            recordedAt: "2026-07-15T01:00:00Z",
            answer: "decline",
            answeredAt: "2026-07-16T01:00:00Z",
            threadId: null,
          },
        }),
      ),
    );
    expect(declined).toMatch(
      /<p[^>]*data-testid="thread-agreement-declined"[^>]*>2026\/07\/15の提案に見送りの答え。もう一度提案できます。</,
    );
    expect(declined).toContain('data-testid="record-agreement"');
  });

  it("shows topic, event, status and slot section without a recording action for agreed terms", () => {
    const markup = renderThread({
      ...mutualDetail({
        agreement: {
          id: AGREEMENT_ID,
          recordedAt: "2026-07-15T01:00:00Z",
          answer: "proceed",
          answeredAt: "2026-07-20T03:00:00Z",
        },
        openedByMutualAt: "2026-07-01T00:00:00Z",
        birthTopic: jobTopic,
      }),
      jobId: null,
      topic: agreementTopic,
      earlierTopics: [jobTopic],
      pairMutual: false,
    });
    expect(markup).toMatch(/data-testid="thread-topic"[^>]*>話題: 合意した条件</);
    expect(markup).toMatch(/data-testid="thread-earlier-topics"[^>]*>これまで: Founding Engineer</);
    // History's one sentence (D-046): the agreement is independent of any posting.
    expect(markup).toContain(
      `data-testid="sys-topic:agreement:${AGREEMENT_ID}:2026-07-20T03:00:00.000Z"`,
    );
    expect(markup).toContain(
      "Hana Smithさんが合意で進めると答えた。話題が「合意した条件」になった。この合意はどの求人の条件にもよらない。",
    );
    const section = sectionOf(markup);
    expect(section).toMatch(
      /data-testid="thread-agreement-topic-now"[^>]*>2026\/07\/20に「合意した条件」が話題になりました。</,
    );
    expect(section).not.toContain('data-testid="record-agreement"');
    expect(markup).toContain('data-testid="thread-slot-section"');
    expect(markup).toContain('data-testid="thread-slot-propose-form"');
    expect(markup).not.toContain('data-testid="thread-pipeline-link"');
  });

  it("hides the section without mutual interest, records or topic and for closed rooms or read-only viewers", () => {
    expect(renderThread({ ...mutualDetail(), pairMutual: false })).not.toContain(
      'data-testid="thread-agreement"',
    );
    expect(renderThread({ ...mutualDetail(), closedAt: "2026-08-01T00:00:00Z" })).not.toContain(
      'data-testid="thread-agreement"',
    );
    // The seated participant row is a record, not the gate: a viewer
    // without the company's voice sees no record hand even as that participant.
    expect(
      renderThread({
        ...mutualDetail(),
        employerParticipantPersonId: VIEWER_ID,
        viewerCanReply: false,
      }),
    ).not.toContain('data-testid="thread-agreement"');
  });
});

describe("reply restrictions and responsibility wording", () => {
  const noteOf = (markup: string): string => {
    const start = markup.indexOf('data-testid="reply-locked-note"');
    expect(start).toBeGreaterThan(-1);
    return markup.slice(start, markup.indexOf("</p>", start));
  };

  it("shows the composer without a banner when viewerCanReply even for another participant's row", () => {
    const markup = renderThread({
      ...detailWith([], null),
      employerParticipantPersonId: COLLEAGUE_ID,
      employerParticipantName: "Jiro Sato",
    });
    expect(markup).toContain('data-testid="reply-body"');
    expect(markup).not.toContain('data-testid="reply-locked-note"');
  });

  it("explains job chat reply eligibility by role without names or participant wording", () => {
    const markup = renderThread({
      ...detailWith([], null),
      topic: {
        kind: "job",
        jobId: TOPIC_JOB_ID,
        jobTitle: "Founding Engineer",
        jobPublished: true,
        openedAt: "2026-07-01T00:00:00Z",
      },
      earlierTopics: [],
      viewerCanReply: false,
    });
    expect(markup).not.toContain('data-testid="reply-body"');
    const note = noteOf(markup);
    expect(note).toContain(
      "このチャットで候補者に返信できるのは、求人の担当と面接する人、それに組織の管理者です。閲覧と対応状況の変更はチーム全員ができます。",
    );
    expect(note).not.toContain("参加者");
    expect(note).not.toContain("さん");
  });

  it("names the agreement recorder and admins as eligible in chats without job history", () => {
    const markup = renderThread({
      ...detailWith([], null),
      viewerCanReply: false,
    });
    expect(markup).not.toContain('data-testid="reply-body"');
    expect(noteOf(markup)).toContain(
      "このチャットで候補者に返信できるのは、合意を記録した人と組織の管理者です。閲覧と対応状況の変更はチーム全員ができます。",
    );
  });

  it("distinguishes conversation responsibility from job assignment in the rail", () => {
    const markup = renderThread(detailWith([], null));
    expect(markup).toContain("チームの対応状況");
    expect(markup).toContain("対応する人: ");
    expect(markup).toContain("自分が対応する");
    expect(markup).not.toContain("担当者: ");
    expect(markup).not.toContain("担当になる");
    expect(markup).not.toContain("担当を解除");
  });
});

describe("record-only conversations (ADR-0149)", () => {
  /** A chat with a job topic, a mutual pair and a slot — every hand the page can draw is in reach. */
  const chat = (extra: Record<string, unknown> = {}) => ({
    ...detailWith([message()], null),
    jobId: TOPIC_JOB_ID,
    topic: {
      kind: "job",
      jobId: TOPIC_JOB_ID,
      jobTitle: "Founding Engineer",
      jobPublished: true,
      openedAt: "2026-07-01T00:00:00Z",
    },
    earlierTopics: [],
    pairMutual: true,
    interviewSlots: [threadInterviewSlot()],
    viewerCanReply: false,
    ...extra,
  });
  const HANDS = [
    'data-testid="reply-body"',
    'data-testid="set-status-',
    'data-testid="assign-self"',
    'data-testid="thread-slots"',
    'data-testid="thread-slot-propose"',
    'data-testid="thread-agreement"',
    'data-testid="thread-propose"',
  ];
  const record = { recordOnly: true };

  it("shows messages, status and a note without replies, assignment, scheduling, agreement or proposal controls", () => {
    const markup = renderThread(
      chat({
        workstate: {
          status: "closed",
          assigneePersonId: null,
          assigneeName: null,
          assigneeAvatarUrl: null,
        },
      }),
      null,
      null,
      record,
    );
    const start = markup.indexOf('data-testid="thread-record-note"');
    expect(start).toBeGreaterThan(-1);
    expect(markup.slice(start, markup.indexOf("</p>", start))).toContain(
      "このチャットは記録として読めます。返信と対応状況の変更はできません。",
    );
    expect(markup).toContain('data-testid="thread-messages"');
    expect(markup).toContain('data-testid="thread-status"');
    for (const hand of HANDS) expect(markup).not.toContain(hand);
    // The sentence about who can reply would say the status is theirs to change.
    expect(markup).not.toContain('data-testid="reply-locked-note"');
  });

  it("retains actions without a notice for readers with current topic access", () => {
    const markup = renderThread(chat());
    expect(markup).not.toContain('data-testid="thread-record-note"');
    expect(markup).toContain('data-testid="reply-locked-note"');
    expect(markup).toContain('data-testid="set-status-closed"');
    expect(markup).toContain('data-testid="assign-self"');
    expect(markup).toContain('data-testid="thread-slots"');
    expect(markup).toContain('data-testid="thread-slot-propose"');
  });

  it("shows only the closure message in closed chats", () => {
    const markup = renderThread(
      chat({ closedAt: new Date("2026-07-20T00:00:00Z").toISOString() }),
      null,
      null,
      record,
    );
    expect(markup).toContain('data-testid="thread-closed-note"');
    expect(markup).not.toContain('data-testid="thread-record-note"');
    for (const hand of HANDS) expect(markup).not.toContain(hand);
  });
});

describe("chat proposals", () => {
  const picker = {
    options: [
      {
        jobId: "99999999-9999-4999-8999-999999999999",
        title: "Platform Engineer",
        proposable: true,
        current: null,
        facts: { baseSalary: null, remote: null, employmentType: null, locations: [] },
        assessment: null,
      },
    ],
    terms: { current: null },
  };
  const renderWithPicker = (
    detail: Record<string, unknown>,
    proposal: typeof picker | null,
  ): string => {
    const loaderData = {
      metaTitle: "Message details — matchwire",
      detail,
      timeZone: null,
      viewerPersonId: VIEWER_ID,
      sharedContacts: null,
      proposal,
    };
    const Stub = createRoutesStub([
      {
        path: "/messages/:threadId",
        Component: () => (
          <MessageThreadPage {...({ loaderData } as unknown as Route.ComponentProps)} />
        ),
      },
    ]);
    return renderToStaticMarkup(
      <I18nextProvider i18n={jaTestInstance()}>
        <Stub initialEntries={[`/messages/${THREAD_ID}`]} />
      </I18nextProvider>,
    );
  };

  it("shows a collapsed proposal picker between history and replies for open pairs without a note field", () => {
    const markup = renderWithPicker(detailWith([message()], VIEWER_ID), picker);
    expect(markup).toContain('data-testid="thread-propose-open"');
    expect(markup).toContain(jaMessages.thread.proposeOpen);
    expect(markup).toContain("提案 — Hana Smithさんに");
    expect(markup).not.toContain('data-testid="room-propose"');
    expect(markup.indexOf('data-testid="thread-messages"')).toBeLessThan(
      markup.indexOf('data-testid="thread-propose-open"'),
    );
    expect(markup.indexOf('data-testid="thread-propose-open"')).toBeLessThan(
      markup.indexOf('data-testid="reply-body"'),
    );
  });

  it("omits the picker and action for closed pairs or erased candidates", () => {
    const closed = renderWithPicker(
      { ...detailWith([message()], VIEWER_ID), closedAt: "2026-08-01T00:00:00Z" },
      null,
    );
    expect(closed).not.toContain('data-testid="thread-propose"');
    expect(closed).toContain('data-testid="thread-closed-note"');
    const erased = renderWithPicker(
      { ...detailWith([message()], VIEWER_ID), candidatePersonId: null, candidateName: null },
      null,
    );
    expect(erased).not.toContain('data-testid="thread-propose"');
  });

  it("records one event per subsequent proposal without answers and omits departed actors", () => {
    const markup = renderWithPicker(
      detailWith([message()], VIEWER_ID, undefined, {
        proposals: [
          {
            occurredAt: "2026-07-11T00:00:00Z",
            actor: { personId: COLLEAGUE_ID, name: "Taro Recruiter" },
            jobs: [
              { jobId: "b", interestId: "ib", title: "Job B" },
              { jobId: "c", interestId: "ic", title: "Job C" },
            ],
            terms: { agreementId: "t1" },
            open: true,
            termsOpen: true,
          },
          {
            occurredAt: "2026-07-12T00:00:00Z",
            actor: null,
            jobs: [{ jobId: "d", interestId: "id", title: "Job D" }],
            terms: null,
            open: false,
            termsOpen: false,
          },
        ],
      }),
      picker,
    );
    expect(markup).toContain('data-testid="sys-proposed:2026-07-11T00:00:00.000Z"');
    expect(markup).toContain(
      "Taro RecruiterさんがJob B・Job C・求人によらない条件を提案。Hana Smithさんの決めることに届きました。",
    );
    expect(markup).toContain("Job Dを提案しました。Hana Smithさんの決めることに届きました。");
    // The answer never lands in the chat (D-057), and no ring on the employer side.
    expect(markup).not.toContain("答え");
    expect(markup).not.toContain('data-testid="sys-proposed-ring"');
  });
});

describe("pending requests for alternative proposals", () => {
  const picker = {
    options: [
      {
        jobId: "99999999-9999-4999-8999-999999999999",
        title: "Platform Engineer",
        proposable: true,
        current: null,
        facts: { baseSalary: null, remote: null, employmentType: null, locations: [] },
        assessment: null,
      },
    ],
    terms: { current: null },
  };
  const render = (detail: Record<string, unknown>): string => {
    const loaderData = {
      metaTitle: "Message details — matchwire",
      detail,
      timeZone: null,
      viewerPersonId: VIEWER_ID,
      sharedContacts: null,
      proposal: picker,
    };
    const Stub = createRoutesStub([
      {
        path: "/messages/:threadId",
        Component: () => (
          <MessageThreadPage {...({ loaderData } as unknown as Route.ComponentProps)} />
        ),
      },
    ]);
    return renderToStaticMarkup(
      <I18nextProvider i18n={jaTestInstance()}>
        <Stub initialEntries={[`/messages/${THREAD_ID}`]} />
      </I18nextProvider>,
    );
  };
  const proposeButton = (markup: string) =>
    markup.slice(
      markup.lastIndexOf("<button", markup.indexOf('data-testid="thread-propose-open"')),
      markup.indexOf('data-testid="thread-propose-open"'),
    );

  it("shows a named and dated request above the solid proposal action and in history", () => {
    const markup = render(
      detailWith([message()], VIEWER_ID, undefined, {
        proposalRequestedAt: "2026-07-11T00:00:00Z",
        proposalRequest: { requestId: "r1", requestedAt: "2026-07-11T00:00:00Z" },
        proposalRequests: [{ requestId: "r1", requestedAt: "2026-07-11T00:00:00Z" }],
      }),
    );
    expect(markup).toContain('data-testid="thread-proposal-requested"');
    expect(markup).toContain("Hana Smithさんが別の求人の提案を求めています・");
    expect(markup.indexOf('data-testid="thread-proposal-requested"')).toBeLessThan(
      markup.indexOf('data-testid="thread-propose-open"'),
    );
    expect(proposeButton(markup)).toContain("bg-wire-solid");
    expect(proposeButton(markup)).not.toContain("intent-human-decision");
    expect(markup).toContain('data-testid="sys-proposalRequested:r1"');
    expect(markup).toContain("Hana Smithさんが別の求人の提案を求めた");
  });

  it("restores the outline action after answering while retaining the request history", () => {
    const markup = render(
      detailWith([message()], VIEWER_ID, undefined, {
        proposalRequestedAt: null,
        proposalRequest: null,
        proposalRequests: [{ requestId: "r1", requestedAt: "2026-07-11T00:00:00Z" }],
      }),
    );
    expect(markup).not.toContain('data-testid="thread-proposal-requested"');
    expect(proposeButton(markup)).not.toContain("bg-wire-solid");
    expect(markup).toContain('data-testid="sys-proposalRequested:r1"');
  });
});
