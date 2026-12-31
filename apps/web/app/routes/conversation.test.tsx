import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import {
  CANDIDATE_HOME_HREF,
  candidateDecisionDetailHref,
  candidateDecisionsHref,
} from "../lib/candidate-home";
import { anchorHrefByTestId, hrefAttr } from "../testing/anchor-href";
import { BOX_ONLY_CLASSES, classesByTestId, STANDALONE_LINK_BOX } from "../testing/tag-classes";
import type { Route } from "./+types/conversation";
import ConversationPage from "./conversation";

/**
 * The scout room renders four actor bubble states from the candidate viewpoint
 * with a neutral erased fallback. Untriaged rooms link to the decision queue;
 * decided rooms link to the record; declined rooms remain readable without a
 * reply form. Context-preserving job links and rail conditions are rendered here,
 * while collapse-state interactions are covered by E2E tests.
 */

const THREAD_ID = "44444444-4444-4444-8444-444444444444";
const JOB_ID = "77777777-7777-4777-8777-777777777777";
const CANDIDATE_ID = "22222222-2222-4222-8222-222222222222";
const EMPLOYER_ID = "11111111-1111-4111-8111-111111111111";

let messageSeq = 0;
function message(
  input: Partial<{
    senderPersonId: string;
    origin: "human" | "agent";
    senderRole: "candidate" | "employer" | null;
    senderName: string | null;
    body: string;
    createdAt: string;
  }> = {},
) {
  messageSeq += 1;
  return {
    id: `55555555-5555-4555-8555-${String(messageSeq).padStart(12, "0")}`,
    senderPersonId: input.senderPersonId ?? EMPLOYER_ID,
    origin: input.origin ?? "human",
    body: input.body ?? "I reviewed your background.",
    createdAt: input.createdAt ?? "2026-07-10T00:00:00Z",
    senderName: input.senderName !== undefined ? input.senderName : "Acme Recruiter",
    senderRole: input.senderRole !== undefined ? input.senderRole : "employer",
  };
}

type LoaderData = Record<string, unknown>;

function loaderDataWith(overrides: LoaderData = {}, detailOverrides: LoaderData = {}): LoaderData {
  return {
    metaTitle: "Chat — matchwire",
    detail: {
      threadId: THREAD_ID,
      jobId: JOB_ID,
      jobTitle: "Founding Engineer",
      jobPublished: true,
      counterpartName: "Acme Recruiter",
      companyName: "Acme Ltd.",
      messageCount: 1,
      latestMessageAt: "2026-07-10T00:00:00Z",
      snippet: null,
      receivedAt: "2026-07-09T00:00:00Z",
      triage: { mine: {}, employerInterested: false, mutual: false },
      triageState: "none",
      closedAt: null,
      messages: [message()],
      ...detailOverrides,
    },
    events: [{ type: "arrival", id: "arrival", occurredAt: "2026-07-09T00:00:00Z" }],
    job: {
      title: "Founding Engineer",
      published: true,
      summary: null,
      salary: null,
      employmentType: null,
      remoteWork: null,
      locations: [],
      occupations: [],
    },
    engagement: null,
    shareEndsAt: null,
    slotDecisionRef: null,
    ...overrides,
  };
}

function renderRoom(loaderData: LoaderData): string {
  const Stub = createRoutesStub([
    {
      path: "/conversations/:threadId",
      Component: () => (
        <ConversationPage {...({ loaderData } as unknown as Route.ComponentProps)} />
      ),
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={[`/conversations/${THREAD_ID}`]} />
    </I18nextProvider>,
  );
}

describe("home breadcrumb", () => {
  it("targets candidate home explicitly despite concurrent staff sessions", () => {
    const markup = renderRoom(loaderDataWith());
    expect(anchorHrefByTestId(markup, "back-to-home")).toBe(CANDIDATE_HOME_HREF);
  });
});

describe("candidate message roles and erased senders", () => {
  it("aligns own messages right and others left with solid human and dashed AI bubbles without names", () => {
    const own = message({
      senderPersonId: CANDIDATE_ID,
      senderRole: "candidate",
      senderName: "Hana Smith",
      body: "own-human",
    });
    const ownAgent = message({
      senderPersonId: CANDIDATE_ID,
      senderRole: "candidate",
      senderName: "Hana Smith",
      origin: "agent",
      body: "own-agent",
    });
    const them = message({ body: "them-human" });
    const themAgent = message({ origin: "agent", body: "them-agent" });
    const markup = renderRoom(loaderDataWith({}, { messages: [them, themAgent, own, ownAgent] }));
    const bubble = (id: string) => {
      const match = markup.match(new RegExp(`<li[^>]*data-testid="message-${id}"[^>]*>`));
      if (match === null) throw new Error(`bubble ${id} not rendered`);
      return match[0];
    };
    expect(bubble(own.id)).toContain("self-end");
    expect(bubble(own.id)).toContain("bg-wire-tint");
    expect(bubble(ownAgent.id)).toContain("self-end");
    expect(bubble(ownAgent.id)).toContain("border-dashed");
    expect(bubble(them.id)).toContain("self-start");
    expect(bubble(them.id)).toContain("bg-surface");
    expect(bubble(themAgent.id)).toContain("self-start");
    expect(bubble(themAgent.id)).toContain("border-dashed");
    expect(markup).toContain("自分の代理人AI");
    expect(markup).toContain("先方の代理人AI");
    // Candidate-facing actor labels never reveal a counterpart's personal name.
    expect(markup).not.toContain("Acme Recruiterさん");
  });

  it("renders null senderRole neutrally", () => {
    const erased = message({ senderRole: null, senderName: null });
    const markup = renderRoom(loaderDataWith({}, { messages: [erased] }));
    expect(markup).toContain("退会したユーザー");
  });

  it("collapses consecutive AI exchanges of two or more by default", () => {
    const a1 = message({ origin: "agent", body: "agent-1", createdAt: "2026-07-10T01:00:00Z" });
    const a2 = message({
      senderPersonId: CANDIDATE_ID,
      senderRole: "candidate",
      origin: "agent",
      body: "agent-2",
      createdAt: "2026-07-10T02:00:00Z",
    });
    const markup = renderRoom(loaderDataWith({}, { messages: [a1, a2] }));
    const foldStart = markup.indexOf('data-testid="agent-run-');
    expect(foldStart).toBeGreaterThan(-1);
    // Closed by default: the fold trigger reports collapsed.
    expect(markup.slice(foldStart, markup.indexOf("</button>", foldStart))).toContain(
      'aria-expanded="false"',
    );
    expect(markup).toContain("代理人AIのやり取り2件");
  });
});

describe("event history", () => {
  it("centers the arrival event with dashed styling", () => {
    const markup = renderRoom(loaderDataWith());
    const sys = markup.match(/<li[^>]*data-testid="sys-arrival"[^>]*>/);
    expect(sys).not.toBeNull();
    expect(sys?.[0]).toContain("border-dashed");
    expect(sys?.[0]).toContain("self-center");
    expect(markup).toContain("チャットが始まりました");
  });
});

describe("decision links", () => {
  /** Every anchor in the room that leads into Decisions, in document order (entity-decoded hrefs). */
  const decisionsDoorsOf = (markup: string): string[] =>
    [...markup.matchAll(/<a\b[^>]*\bhref="(\/decisions[^"]*)"/g)].map((match) =>
      (match[1] ?? "").replaceAll("&amp;", "&"),
    );

  /** The former meeting decision controls must be absent in every state. */
  const RETIRED_DOORS = ["conversation-pending-note", "conversation-decide-link", "ring-meet"];

  it("shows only the history link without a decision or action in undecided rooms", () => {
    const markup = renderRoom(loaderDataWith());
    expect(markup).not.toContain('data-testid="accept"');
    expect(markup).not.toContain('data-testid="decline-open"');
    expect(markup).not.toContain('data-testid="conversation-eval-picker"');
    for (const door of RETIRED_DOORS) expect(markup, door).not.toContain(`data-testid="${door}"`);
    expect(markup).not.toContain('data-testid="conversation-decided-note"');
    expect(markup).not.toContain('data-testid="conversation-triage-state"');
    expect(anchorHrefByTestId(markup, "ring-log")).toBe(candidateDecisionsHref({ tab: "log" }));
    // The testids above are gone from the tree, so their absence alone could
    // never fail: the teeth are the COUNT — the room's one door into Decisions
    // is the history ring, under whatever name a second one might come back.
    expect(decisionsDoorsOf(markup)).toEqual([candidateDecisionsHref({ tab: "log" })]);
  });

  it("preserves history without dead links for undecided agreed terms conversations", () => {
    const markup = renderRoom(
      loaderDataWith(
        { job: null },
        {
          jobId: null,
          jobTitle: null,
          jobPublished: false,
          topic: {
            kind: "agreement",
            agreementId: "99999999-9999-4999-8999-999999999999",
            openedAt: "2026-07-20T03:00:00Z",
          },
        },
      ),
    );
    expect(markup).toMatch(/data-testid="conversation-topic"[^>]*>話題: 合意した条件</);
    for (const door of RETIRED_DOORS) expect(markup, door).not.toContain(`data-testid="${door}"`);
    expect(markup).not.toContain('data-testid="conversation-decided-note"');
    expect(anchorHrefByTestId(markup, "ring-log")).toBe(candidateDecisionsHref({ tab: "log" }));
    expect(decisionsDoorsOf(markup)).toEqual([candidateDecisionsHref({ tab: "log" })]);
  });

  it("shows the completed decision verb and a history link", () => {
    const markup = renderRoom(
      loaderDataWith(
        {},
        {
          triageState: "accepted",
          triage: {
            mine: { strong: "interested", strongOccurredAt: "2026-07-11T00:00:00Z" },
            employerInterested: true,
            mutual: true,
          },
        },
      ),
    );
    expect(markup).toContain("決めたこと: ");
    expect(markup).toContain('data-testid="conversation-decided-log-link"');
    expect(markup).not.toContain('data-testid="ring-meet"');
    expect(markup).toContain('data-testid="conversation-mutual"');
  });
});

function expectLegacyPayloadReadsEmpty() {
  const legacy = renderRoom(loaderDataWith());
  expect(legacy).toMatch(/<textarea[^>]*data-testid="reply-body"[^>]*><\/textarea>/);
  expect(legacy).toMatch(/<button[^>]*\sdisabled=""[^>]*data-testid="reply-polish"/);
  expect(legacy).not.toContain("data-mode");
  expect(legacy).not.toContain("下書きを作る");
}

describe("read-only records of declined conversations", () => {
  it("omits the composer and displays the decline time", () => {
    const markup = renderRoom(
      loaderDataWith(
        { replyDraft: "Previous draft", awaitsReply: true },
        {
          triageState: "passed",
          triage: {
            mine: { strong: "withdrawn", strongOccurredAt: "2026-07-12T00:00:00Z" },
            employerInterested: false,
            mutual: false,
          },
        },
      ),
    );
    expect(markup).not.toContain('data-testid="reply-body"');
    // The box's one pill goes with it, whatever the loader carried (D-096, D-121).
    expect(markup).not.toContain('data-testid="reply-polish"');
    expect(markup).not.toContain("下書きを作る");
    expect(markup).not.toContain("Previous draft");
    expect(markup).toContain('data-testid="conversation-passed-note"');
    expect(markup).toContain("に見送りました。このチャットは記録として残ります。");
  });

  it("replaces input with closure text when time expires", () => {
    // Only triaged pairs reach closure. An untriaged scout
    // has no engagement and no running clock.
    const markup = renderRoom(
      loaderDataWith(
        // A REAL shareEndsAt rides along on purpose: the closed room must
        // suppress the date line through its own `!closed` gate, not because
        // the fixture happened to carry null (that pin passed vacuously).
        {
          engagement: { ended: true },
          shareEndsAt: "2026-08-01T09:00:00.000Z",
          replyDraft: "Previous draft",
          awaitsReply: true,
        },
        {
          closedAt: "2026-07-20T00:00:00Z",
          triageState: "accepted",
          triage: {
            mine: { strong: "interested", strongOccurredAt: "2026-07-11T00:00:00Z" },
            employerInterested: false,
            mutual: false,
          },
        },
      ),
    );
    expect(markup).not.toContain('data-testid="reply-body"');
    expect(markup).not.toContain('data-testid="reply-polish"');
    expect(markup).not.toContain("下書きを作る");
    expect(markup).not.toContain("Previous draft");
    expect(markup).toContain('data-testid="conversation-closed-note"');
    expect(markup).toContain("このチャットは閉じました。記録として残ります。");
    // Once the room closes the grace period has passed and its notice disappears.
    expect(markup).not.toContain('data-testid="conversation-share-ends"');
    // The timeline remains readable as a record.
    expect(markup).toContain('data-testid="conversation-messages"');
  });

  it("keeps closed room material records without sharing actions", () => {
    const materialRoom = {
      granteeOrganizationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      jobId: JOB_ID,
      states: [
        // The clock just wrote `company_withdrawn` for this one — showing a
        // “Share now” arm here would invite an act the next sweep undoes.
        {
          id: "m1",
          label: "Resume.pdf",
          kind: "file_document",
          state: "withdrawn",
          canShare: true,
        },
      ],
      requests: [],
      boundary: null,
    };
    const closedMarkup = renderRoom(
      loaderDataWith({ materialRoom }, { closedAt: "2026-07-20T00:00:00Z" }),
    );
    // The record: the material and its state chip stay readable.
    expect(closedMarkup).toContain('data-testid="material-room-state-m1"');
    expect(closedMarkup).toContain("Resume.pdf");
    // The verb: gone.
    expect(closedMarkup).not.toContain("material-room-share-now-m1");

    // The same fixture on an OPEN room still offers it — so the assertion
    // above measures the closure, not the absence of the arm everywhere.
    const openMarkup = renderRoom(loaderDataWith({ materialRoom }));
    expect(openMarkup).toContain('data-testid="material-room-state-m1"');
    expect(openMarkup).toContain("material-room-share-now-m1");
  });

  it("shows the grace date while allowing replies", () => {
    const markup = renderRoom(
      loaderDataWith({
        engagement: { ended: true },
        shareEndsAt: "2026-06-15T09:00:00.000Z",
      }),
    );
    expect(markup).toContain('data-testid="conversation-share-ends"');
    expect(markup).toContain("氏名・資料の共有とチャットは、");
    expect(markup).toContain("までで終わります");
    expect(markup).toContain('data-testid="reply-body"');
  });

  it("shows the grace date in a chat that has no job, without a door to a job's record", () => {
    const markup = renderRoom(
      loaderDataWith({ engagement: null, shareEndsAt: "2026-06-15T09:00:00.000Z" }),
    );
    expect(markup).toContain('data-testid="conversation-share-ends"');
    expect(markup).toContain("までで終わります");
    expect(markup).not.toContain('data-testid="ring-engagement"');
  });

  it("renders the chat when the loader's answer carries no date field", () => {
    // An older server's answer, read by a newer page during a release.
    const data = loaderDataWith() as Record<string, unknown>;
    delete data.shareEndsAt;
    const markup = renderRoom(data as ReturnType<typeof loaderDataWith>);
    expect(markup).not.toContain('data-testid="conversation-share-ends"');
    expect(markup).toContain('data-testid="reply-body"');
  });

  it("shows the composer and consequences for untriaged and accepted rooms", () => {
    const markup = renderRoom(loaderDataWith());
    expect(markup).toContain('data-testid="reply-body"');
    expect(markup).toContain("返信はそのまま先方に届き、このチャットに残ります。");
  });

  it("labels the prefilled composer and offers only rewrite without a draft note or regenerate action (D-096, D-121, AC4)", () => {
    const markup = renderRoom(
      loaderDataWith({ replyDraft: "Thank you for reaching out.", awaitsReply: true }),
    );
    expect(markup).toMatch(/<label[^>]*>返信<\/label>/);
    expect(markup).toMatch(
      /<textarea[^>]*data-testid="reply-body"[^>]*>Thank you for reaching out.<\/textarea>/,
    );
    // A prefilled draft has one “Polish” button, as in the profile editor.
    expect(markup.match(/data-testid="reply-polish"/g)).toHaveLength(1);
    expect(markup).toMatch(
      /<button[^>]*aria-label="matchwireに文章を整えてもらう"[^>]*data-mode="polish"[^>]*data-testid="reply-polish"/,
    );
    expect(markup).toContain("整える");
    expect(markup).not.toContain("下書きを作る");
    expect(markup).not.toContain("書き直");
    expect(markup).not.toContain("reply-redraft");
    expect(markup).not.toContain("matchwireの下書き");
    // The reply is the person's own act, not a decision's answer: no amber hand (§9).
    expect(markup).not.toMatch(/data-testid="reply-submit"[^>]*amber/);
  });

  it("offers only draft creation with an accessible reply label after a company message in an empty composer (D-121)", () => {
    const markup = renderRoom(loaderDataWith({ replyDraft: null, awaitsReply: true }));
    expect(markup).toMatch(/<textarea[^>]*data-testid="reply-body"[^>]*><\/textarea>/);
    expect(markup.match(/data-testid="reply-polish"/g)).toHaveLength(1);
    expect(markup).toMatch(
      /<button[^>]*aria-label="matchwireに返信の下書きを作ってもらう"[^>]*data-mode="draft"[^>]*data-testid="reply-polish"/,
    );
    expect(markup).toContain("下書きを作る");
    // The pill is pressable on the empty box — it asks for a draft, not a polish.
    expect(markup).not.toMatch(/<button[^>]*data-testid="reply-polish"[^>]*\sdisabled=""/);
    expect(markup).not.toMatch(/<button[^>]*\sdisabled=""[^>]*data-testid="reply-polish"/);
    expect(markup).not.toContain("書き直");
  });

  it("keeps the empty placeholder with only disabled rewrite after a personal message (AC9, D-121, AC4)", () => {
    const markup = renderRoom(loaderDataWith({ replyDraft: null, awaitsReply: false }));
    expect(markup).toMatch(/<textarea[^>]*data-testid="reply-body"[^>]*><\/textarea>/);
    expect(markup).toContain('placeholder="先方への返信を入力"');
    expect(markup.match(/data-testid="reply-polish"/g)).toHaveLength(1);
    // The plain “Polish”: no mode, disabled while the box is empty.
    expect(markup).toMatch(/<button[^>]*\sdisabled=""[^>]*data-testid="reply-polish"/);
    expect(markup).not.toContain("data-mode");
    expect(markup).not.toContain("下書きを作る");
    expect(markup).not.toContain("書き直");
    // A payload that predates the fields reads as no draft and nothing to reply to.
    expectLegacyPayloadReadsEmpty();
  });
});

describe("scout conversation rail", () => {
  it("passes from=thread and t when opening job details", () => {
    const markup = renderRoom(loaderDataWith());
    expect(markup).toMatch(
      new RegExp(
        `data-testid="conversation-job-link" href="/search/${JOB_ID}\\?from=thread&(amp;)?t=${THREAD_ID}"`,
      ),
    );
  });

  it("shows only the missing record message without conditions or JobFactsCard for removed jobs", () => {
    const markup = renderRoom(loaderDataWith({ job: null }));
    expect(markup).toContain('data-testid="conversation-no-posting"');
    expect(markup).toContain("このチャットに求人票の記録はありません。");
    expect(markup).not.toContain('data-testid="conversation-job-link"');
    expect(markup).not.toContain('data-testid="job-facts"');
  });

  it("shows engagement and slot links only when available and always links history", () => {
    const bare = renderRoom(loaderDataWith());
    expect(bare).not.toContain('data-testid="ring-engagement"');
    expect(bare).not.toContain('data-testid="ring-slot"');
    expect(anchorHrefByTestId(bare, "ring-log")).toBe(candidateDecisionsHref({ tab: "log" }));

    const SLOT_REF = "88888888-8888-4888-8888-888888888888";
    const full = renderRoom(
      loaderDataWith({
        engagement: { ended: false },
        slotDecisionRef: SLOT_REF,
      }),
    );
    expect(full).toMatch(new RegExp(`data-testid="ring-engagement" href="/engagements/${JOB_ID}"`));
    expect(anchorHrefByTestId(full, "ring-slot")).toBe(
      candidateDecisionDetailHref("slot", SLOT_REF),
    );
  });

  it("links pending continuation decisions to /decisions/continue/<candidacyId> for jobs and agreements without chat actions", () => {
    const CANDIDACY_REF = "99999999-9999-4999-8999-999999999999";
    // No decision (answered, or none yet): no ring, and a payload predating
    // the field reads the same.
    const bare = renderRoom(loaderDataWith());
    expect(bare).not.toContain('data-testid="ring-continue"');
    expect(renderRoom(loaderDataWith({ continueDecisionRef: null }))).not.toContain(
      'data-testid="ring-continue"',
    );
    // The job topic: the ring points at the candidacy's continue decision.
    const onJob = renderRoom(
      loaderDataWith({ engagement: { ended: false }, continueDecisionRef: CANDIDACY_REF }),
    );
    expect(anchorHrefByTestId(onJob, "ring-continue")).toBe(
      candidateDecisionDetailHref("continue", CANDIDACY_REF),
    );
    expect(onJob).toContain("続けるか辞退するかの判断が届いています");
    expect(onJob).not.toContain('data-testid="decision-continue-accept"');
    expect(onJob).not.toContain('data-testid="decision-continue-withdraw"');
    // The agreed-terms topic: the same ring, no engagement door beside it.
    const onTerms = renderRoom(
      loaderDataWith(
        { continueDecisionRef: CANDIDACY_REF },
        {
          jobId: null,
          jobTitle: null,
          jobPublished: false,
          topic: {
            kind: "agreement",
            agreementId: "77777777-7777-4777-8777-777777777777",
            openedAt: "2026-07-20T03:00:00Z",
          },
          earlierTopics: [],
        },
      ),
    );
    expect(anchorHrefByTestId(onTerms, "ring-continue")).toBe(
      candidateDecisionDetailHref("continue", CANDIDACY_REF),
    );
    expect(onTerms).not.toContain('data-testid="ring-engagement"');
  });
});

describe("agreement records and agreed terms topics", () => {
  const AGREEMENT_ID = "99999999-9999-4999-8999-999999999999";

  it("links pending agreements to decisions above the composer without duplicating actions", () => {
    const markup = renderRoom(
      loaderDataWith({ openAgreement: { id: AGREEMENT_ID, recordedAt: "2026-07-15T01:00:00Z" } }),
    );
    expect(markup).toContain('data-testid="conversation-agreement-note"');
    expect(markup).toContain("先方が合意を記録しました。決めることで答えられます。");
    expect(markup).toContain(hrefAttr(candidateDecisionDetailHref("agreement", AGREEMENT_ID)));
    expect(markup).toContain('data-testid="conversation-agreement-open"');
    expect(markup).not.toContain("この合意で進める");
    expect(markup).toContain('data-testid="reply-body"');
  });

  it("omits the pending agreement message without a pending agreement or in closed rooms", () => {
    expect(renderRoom(loaderDataWith({ openAgreement: null }))).not.toContain(
      "conversation-agreement-note",
    );
    expect(renderRoom(loaderDataWith())).not.toContain("conversation-agreement-note");
    expect(
      renderRoom(
        loaderDataWith(
          { openAgreement: { id: AGREEMENT_ID, recordedAt: "2026-07-15T01:00:00Z" } },
          { closedAt: "2026-08-01T00:00:00Z" },
        ),
      ),
    ).not.toContain("conversation-agreement-note");
  });

  it("shows the agreement topic, event, rail heading and history without a job link", () => {
    const markup = renderRoom(
      loaderDataWith(
        {
          job: null,
          events: [
            {
              type: "mutualOpened",
              id: "mutualOpened",
              occurredAt: "2026-07-09T00:00:01Z",
              turn: 0,
            },
            {
              type: "agreementReached",
              id: `topic:agreement:${AGREEMENT_ID}:2026-07-20T03:00:00.000Z`,
              occurredAt: "2026-07-20T03:00:00Z",
              turn: 2,
              agreementId: AGREEMENT_ID,
            },
          ],
        },
        {
          jobId: null,
          jobTitle: null,
          jobPublished: false,
          topic: { kind: "agreement", agreementId: AGREEMENT_ID, openedAt: "2026-07-20T03:00:00Z" },
          earlierTopics: [
            {
              kind: "job",
              jobId: JOB_ID,
              jobTitle: "Founding Engineer",
              jobPublished: true,
              openedAt: "2026-07-09T00:00:00Z",
            },
          ],
          triage: { mine: { strong: "interested" }, employerInterested: true, mutual: true },
          triageState: "mutual",
        },
      ),
    );
    expect(markup).toMatch(/data-testid="conversation-topic"[^>]*>話題: 合意した条件</);
    expect(markup).toMatch(
      /data-testid="conversation-earlier-topics"[^>]*>これまで: Founding Engineer</,
    );
    expect(markup).toContain(
      "あなたが合意で進めると答えた。話題が「合意した条件」になった。この合意はどの求人の条件にもよらない。",
    );
    expect(markup).toContain("話題 — 合意した条件");
    expect(markup).toMatch(
      /data-testid="conversation-agreement-line"[^>]*>2026\/07\/20合意。この合意はどの求人の条件にもよらない。</,
    );
    expect(markup).toContain('data-testid="conversation-no-posting"');
    expect(markup).not.toContain('data-testid="conversation-job-link"');
  });
});

describe("the end of agreed terms in the rail", () => {
  const AGREEMENT_ID = "99999999-9999-4999-8999-999999999999";
  const OTHER_TERMS_ID = "88888888-8888-4888-8888-888888888888";
  const terms = (overrides: Record<string, unknown> = {}) => ({
    agreementId: AGREEMENT_ID,
    agreedAt: "2026-07-20T03:00:00Z",
    state: null,
    running: true,
    ...overrides,
  });
  const agreedRoom = (agreedTerms: unknown[] | undefined, detail: LoaderData = {}) =>
    renderRoom(
      loaderDataWith(
        { job: null, ...(agreedTerms === undefined ? {} : { agreedTerms }) },
        {
          jobId: null,
          jobTitle: null,
          jobPublished: false,
          topic: { kind: "agreement", agreementId: AGREEMENT_ID, openedAt: "2026-07-20T03:00:00Z" },
          earlierTopics: [],
          ...detail,
        },
      ),
    );

  it("draws one danger hand under the terms' line while their selection runs, with or without a selection record", () => {
    for (const state of [null, "applied", "interviewing"]) {
      const markup = agreedRoom([terms({ state })]);
      expect(markup).toMatch(
        new RegExp(`data-testid="agreed-terms-withdraw-open-${AGREEMENT_ID}"[^>]*>辞退する<`),
      );
      // The idle face posts nothing: the confirm step is not in the document.
      expect(markup).not.toContain("agreed-terms-withdraw-confirm");
      expect(markup).not.toContain("agreed-terms-ended");
    }
  });

  it("draws the state and the record's sentence in place of the hand once the selection ended", () => {
    for (const [state, label] of [
      ["withdrawn", "辞退"],
      ["declined", "見送り"],
    ] as const) {
      const markup = agreedRoom([terms({ state, running: false })]);
      expect(markup).not.toContain("agreed-terms-withdraw-open");
      const ended = markup.slice(
        markup.indexOf(`data-testid="agreed-terms-ended-${AGREEMENT_ID}"`),
      );
      expect(ended).toContain(label);
      expect(ended).toContain("この進行を終了しました。記録は残ります。");
    }
  });

  it("draws no hand in a closed chat, and none when the loader's answer carries no terms", () => {
    expect(agreedRoom([terms()], { closedAt: "2026-08-10T00:00:00Z" })).not.toContain(
      "agreed-terms-withdraw-open",
    );
    expect(agreedRoom(undefined)).not.toContain("agreed-terms-withdraw-open");
    expect(agreedRoom([])).not.toContain("agreed-terms-withdraw-open");
  });

  it("gives agreed terms that are no longer the topic their own card with their own hand", () => {
    const markup = renderRoom(
      loaderDataWith({
        agreedTerms: [terms({ agreementId: OTHER_TERMS_ID, agreedAt: "2026-07-01T03:00:00Z" })],
      }),
    );
    const card = markup.slice(
      markup.indexOf(`data-testid="conversation-earlier-terms-${OTHER_TERMS_ID}"`),
    );
    expect(card).toContain("合意した条件");
    expect(card).toContain("2026/07/01合意。");
    expect(card).toContain(`data-testid="agreed-terms-withdraw-open-${OTHER_TERMS_ID}"`);
    // The job's own card stays the topic's.
    expect(markup).toContain("話題の求人の要点");
  });
});

describe("three states of the alternative proposal card", () => {
  it("shows an outlined request action between topic summary and links without a chip for open pairs without requests", () => {
    const markup = renderRoom(loaderDataWith({}, { proposalRequest: null, proposalRequests: [] }));
    expect(markup).toContain('data-testid="conversation-other-job"');
    expect(markup).toContain('data-testid="request-proposal"');
    expect(markup).toContain("別の求人を提案してほしい");
    expect(markup).toContain('name="_action" value="request-proposal"');
    expect(markup).not.toContain('data-testid="conversation-proposal-requested"');
    // A request, not a decision: never amber, never the solid primary.
    const button = markup.slice(markup.indexOf('data-testid="request-proposal"') - 400);
    expect(button.slice(0, 400)).not.toContain("bg-wire-solid");
    expect(button.slice(0, 400)).not.toContain("intent-human-decision");
    expect(markup.indexOf('data-testid="conversation-rail"')).toBeLessThan(
      markup.indexOf('data-testid="conversation-other-job"'),
    );
    expect(markup.indexOf('data-testid="conversation-other-job"')).toBeLessThan(
      markup.indexOf('data-testid="conversation-ring"'),
    );
  });

  it("replaces the action with a dated chip while pending", () => {
    const markup = renderRoom(
      loaderDataWith(
        {},
        {
          proposalRequest: { requestId: "r1", requestedAt: "2026-07-11T00:00:00Z" },
          proposalRequests: [{ requestId: "r1", requestedAt: "2026-07-11T00:00:00Z" }],
        },
      ),
    );
    expect(markup).toContain('data-testid="conversation-proposal-requested"');
    expect(markup).toContain("提案を求めています・");
    expect(markup).not.toContain('data-testid="request-proposal"');
    // The chip wraps inside the rail instead of pushing past it at a narrow width (D-223 (d)).
    const chip = classesByTestId(markup, "conversation-proposal-requested");
    expect(chip).toEqual(expect.arrayContaining(["max-w-full", "whitespace-normal"]));
    expect(chip).not.toContain("whitespace-nowrap");
  });

  it("hides the card for closed pairs and renders the request history from events", () => {
    const markup = renderRoom(
      loaderDataWith(
        {
          events: [
            { type: "arrival", id: "arrival", occurredAt: "2026-07-09T00:00:00Z" },
            {
              type: "proposalRequested",
              id: "proposalRequested:r1",
              occurredAt: "2026-07-11T00:00:00Z",
            },
          ],
        },
        {
          closedAt: "2026-08-01T00:00:00Z",
          proposalRequest: null,
          proposalRequests: [{ requestId: "r1", requestedAt: "2026-07-11T00:00:00Z" }],
        },
      ),
    );
    expect(markup).not.toContain('data-testid="conversation-other-job"');
    expect(markup).toContain('data-testid="sys-proposalRequested:r1"');
    expect(markup).toContain("あなたが別の求人の提案を求めた。先方に届いた。");
  });
});

describe("room link targets (D-212)", () => {
  const AGREEMENT_ID = "99999999-9999-4999-8999-999999999999";

  it("gives standalone history and job links 44px targets", () => {
    const markup = renderRoom(
      loaderDataWith(
        {},
        {
          triageState: "accepted",
          triage: {
            mine: { strong: "interested", strongOccurredAt: "2026-07-11T00:00:00Z" },
            employerInterested: true,
            mutual: true,
          },
        },
      ),
    );
    for (const testId of ["conversation-decided-log-link", "conversation-job-link"]) {
      expect(classesByTestId(markup, testId), testId).toEqual(
        expect.arrayContaining([...STANDALONE_LINK_BOX, "text-meta"]),
      );
    }
  });

  it("wraps inline decision and agreement links with their text without target boxes", () => {
    const markup = renderRoom(
      loaderDataWith({
        openAgreement: { id: AGREEMENT_ID, recordedAt: "2026-07-15T01:00:00Z" },
        events: [
          { type: "arrival", id: "arrival", occurredAt: "2026-07-09T00:00:00Z" },
          {
            type: "proposed",
            id: "proposed:2026-07-11T00:00:00.000Z",
            occurredAt: "2026-07-11T00:00:00Z",
            jobs: [{ jobId: JOB_ID, title: "Founding Engineer" }],
            terms: false,
            open: true,
            termsOpen: false,
            actorName: "Taro Recruiter",
          },
        ],
      }),
    );
    for (const testId of ["sys-proposed-ring", "conversation-agreement-open"]) {
      const classes = classesByTestId(markup, testId);
      expect(classes, testId).toContain("inline-link");
      for (const box of BOX_ONLY_CLASSES) expect(classes, `${testId} ${box}`).not.toContain(box);
    }
  });
});
