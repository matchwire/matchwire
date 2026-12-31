import type { EvaluationRequest, JobEvalAspect } from "@matchwire/schema";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import type { Route } from "./+types/evaluation-request-detail";
import EvaluationRequestDetailPage from "./evaluation-request-detail";

/**
 * The detail page explains blind evaluation before the candidate list and its
 * visibility after the list. Each note appears once per section in a subdued
 * neutral tone so the guidance does not compete with decision actions.
 */

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const request: EvaluationRequest = {
  id: uuid(1),
  jobId: uuid(2),
  agreementId: null,
  requesterPersonId: uuid(3),
  evaluatorPersonId: uuid(4),
  origin: "manual",
  interviewSlotId: null,
  status: "open",
  createdAt: "2026-07-01T00:00:00Z",
  canceledAt: null,
  items: [
    { personId: uuid(10), evaluated: false, evaluation: null },
    { personId: uuid(11), evaluated: true, evaluation: null },
  ],
};

const candidates = [
  {
    personId: uuid(10),
    name: "Candidate A",
    avatarUrl: null,
    skills: [{ name: "TypeScript", proficiencyLevel: 6 }, { name: "React" }],
    evaluation: null,
    handoff: null as string | null,
  },
  {
    personId: uuid(11),
    name: "Candidate B",
    avatarUrl: null,
    skills: [],
    evaluation: {
      grade: "A" as const,
      aspectAnswers: [
        { aspect: "Field work and incident response", type: "text" as const, answer: "S" },
      ],
      note: "Specific incident response experience.",
      evaluatedAt: "2026-07-02T00:00:00Z",
    },
    handoff: null as string | null,
  },
];

const candidateA = candidates[0] as (typeof candidates)[number];

function renderDetail(
  options: {
    candidates?: typeof candidates;
    timeZone?: string | null;
    aspects?: JobEvalAspect[];
    viewerIsEvaluator?: boolean;
    request?: Partial<typeof request>;
    interviewStartsAt?: string | null;
    actionData?: Record<string, unknown>;
    jobTitle?: string | null;
  } = {},
): string {
  const loaderData = {
    metaTitle: "Evaluation request — matchwire",
    request: { ...request, ...options.request },
    jobTitle: options.jobTitle === undefined ? "Backend Engineer" : options.jobTitle,
    requesterName: "Minato Mashiba",
    evaluatorName: "Ao Hoshino",
    aspects: options.aspects ?? [],
    viewerIsEvaluator: options.viewerIsEvaluator ?? true,
    interviewStartsAt: options.interviewStartsAt ?? null,
    candidates: options.candidates ?? candidates,
    timeZone: options.timeZone ?? null,
    cardId: "5c3a7d1e-2b4f-4a6c-8d9e-0f1a2b3c4d5e",
    saved: false,
  };
  const Stub = createRoutesStub([
    {
      path: "/evaluation-requests/:requestId",
      Component: () => (
        <EvaluationRequestDetailPage
          {...({
            loaderData,
            actionData: options.actionData,
            params: { requestId: request.id },
          } as unknown as Route.ComponentProps)}
        />
      ),
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={[`/evaluation-requests/${request.id}`]} />
    </I18nextProvider>,
  );
}

describe("blind evaluation guidance on request details", () => {
  const tJa = jaTestInstance().t;
  const markup = renderDetail();

  it("places the exact muted bias note below the candidate heading", () => {
    const noteAt = markup.indexOf('data-testid="detail-blind-note"');
    expect(noteAt).toBeGreaterThan(-1);
    expect(markup).toContain(tJa("evaluationRequests:detail.blindNote") as string);
    // Blind guidance sits between the candidate heading and list.
    const headingAt = markup.indexOf(tJa("evaluationRequests:detail.candidatesHeading") as string);
    const listAt = markup.indexOf('data-testid="request-candidates"');
    expect(headingAt).toBeGreaterThan(-1);
    expect(noteAt).toBeGreaterThan(headingAt);
    expect(listAt).toBeGreaterThan(noteAt);
    // Guidance is faint and never uses decision amber (ADR-0097).
    const tag = markup.slice(markup.lastIndexOf("<", noteAt), markup.indexOf(">", noteAt));
    expect(tag).toContain("text-fg-faint");
    expect(tag).toContain("text-sub");
  });

  it("renders the second note once after the candidate list", () => {
    const noteAt = markup.indexOf('data-testid="detail-visibility-note"');
    expect(noteAt).toBeGreaterThan(-1);
    expect(markup).toContain(tJa("evaluationRequests:detail.visibilityNote") as string);
    // Visibility guidance appears exactly once after the list.
    expect(markup.match(/data-testid="detail-visibility-note"/g)).toHaveLength(1);
    const listAt = markup.indexOf('data-testid="request-candidates"');
    expect(noteAt).toBeGreaterThan(listAt);
    const tag = markup.slice(markup.lastIndexOf("<", noteAt), markup.indexOf(">", noteAt));
    expect(tag).toContain("text-fg-faint");
  });

  it("keeps both notes in the candidatesGone empty state", () => {
    const empty = renderDetail({ candidates: [] });
    expect(empty).toContain('data-testid="candidates-empty"');
    expect(empty).toContain('data-testid="detail-blind-note"');
    expect(empty).toContain('data-testid="detail-visibility-note"');
  });

  it("limits h1 to the job title with sibling status and progress chips", () => {
    const h1Start = markup.indexOf("<h1");
    const h1End = markup.indexOf("</h1>", h1Start);
    const h1 = markup.slice(h1Start, h1End);
    expect(h1).toContain('data-testid="request-job-title"');
    expect(h1).not.toContain('data-testid="request-status"');
    expect(h1).not.toContain('data-testid="request-progress"');
    const after = markup.slice(h1End, markup.indexOf("</header>"));
    expect(after).toContain('data-testid="request-status"');
    expect(after).toContain('data-testid="request-progress"');
  });

  it("preserves the job title, progress chip, candidate cards and evaluation panel", () => {
    expect(markup).toContain('data-testid="request-job-title"');
    expect(markup).toContain('data-testid="request-status"');
    expect(markup).toContain(`data-testid="candidate-${uuid(10)}"`);
    expect(markup).toContain(`data-testid="evaluation-save-${uuid(10)}"`);
  });
});

describe("createdAt in the effective time zone", () => {
  // request.createdAt = 2026-07-01T00:00:00Z → 7/1 09:00 JST / 00:00 UTC.
  it("shows 09:00 in saved Asia/Tokyo instead of 00:00 UTC", () => {
    const markup = renderDetail({ timeZone: "Asia/Tokyo" });
    expect(markup).toContain("2026/07/01 9:00");
    expect(markup).not.toContain("2026/07/01 0:00");
  });

  it("falls back to 00:00 UTC on SSR without a saved zone", () => {
    const markup = renderDetail({ timeZone: null });
    expect(markup).toContain("2026/07/01 0:00");
    expect(markup).not.toContain("2026/07/01 9:00");
  });
});

const TYPED_ASPECTS: JobEvalAspect[] = [
  { type: "text", label: "Field work and incident response", required: false },
  {
    type: "choice",
    label: "Screening impression",
    required: true,
    options: ["Want to meet", "Decline"],
  },
  {
    type: "multi",
    label: "Points to check",
    required: false,
    options: ["Depth of experience", "Goals"],
  },
];

function expectSavedGradeChecked(withAspects: string) {
  const gradeMarker = `data-testid="evaluation-grade-a-${uuid(11)}"`;
  const gradeMarkerIndex = withAspects.indexOf(gradeMarker);
  const gradeTag = withAspects.slice(
    withAspects.lastIndexOf("<input", gradeMarkerIndex),
    withAspects.indexOf(">", gradeMarkerIndex) + 1,
  );
  expect(gradeTag).toContain("checked");
}

function expectFreshGradeUnchecked(withAspects: string) {
  const freshNone = `data-testid="evaluation-grade-none-${uuid(10)}"`;
  const freshNoneIndex = withAspects.indexOf(freshNone);
  const freshNoneTag = withAspects.slice(
    withAspects.lastIndexOf("<input", freshNoneIndex),
    withAspects.indexOf(">", freshNoneIndex) + 1,
  );
  expect(freshNoneTag).not.toContain("checked");
}

describe("evaluation actions", () => {
  it("restores typed criteria, overall grade and editable comments in order with required markers and omits empty criteria", () => {
    const withAspects = renderDetail({ aspects: TYPED_ASPECTS });
    expect(withAspects).toContain(`data-testid="evaluation-form-${uuid(10)}"`);
    expect(withAspects).toContain(`data-testid="evaluation-aspects-${uuid(10)}"`);
    expect(
      withAspects.match(new RegExp(`data-testid="evaluation-aspect-${uuid(10)}"`, "g")),
    ).toHaveLength(3);
    // Typed widgets: text = textarea, choice = radios per option (with a dash for optional fields only), multi = checkboxes.
    expect(withAspects).toContain(`data-testid="evaluation-aspect-0-text-${uuid(10)}"`);
    expect(withAspects).toContain(`data-testid="evaluation-aspect-1-opt-0-${uuid(10)}"`);
    expect(withAspects).toContain("Want to meet");
    // The REQUIRED choice has no unanswered radio; the optional text/multi need none.
    expect(withAspects).not.toContain(`data-testid="evaluation-aspect-1-none-${uuid(10)}"`);
    expect(withAspects).toContain(`data-testid="evaluation-aspect-2-opt-1-${uuid(10)}"`);
    expect(withAspects).toContain("あてはまるもの全部");
    expect(withAspects).toContain('name="aspect:0"');
    expect(withAspects).toContain('name="aspect:1"');
    expect(withAspects).toContain('name="aspect:2"');
    // required※: the required choice and the always-required overall rating carry the mark.
    expect(withAspects).toContain("必須");
    expect(withAspects).toContain(`data-testid="evaluation-rewrite-${uuid(10)}"`);
    expect(withAspects).toContain('data-rewrite-field="evaluation.note"');
    // Order inside the hand: criteria section before overall rating before the comment.
    const aspectsAt = withAspects.indexOf(`data-testid="evaluation-aspects-${uuid(10)}"`);
    const overallAt = withAspects.indexOf(`data-testid="evaluation-grade-s-${uuid(10)}"`);
    const noteAt = withAspects.indexOf(`data-testid="evaluation-note-${uuid(10)}"`);
    expect(aspectsAt).toBeGreaterThan(-1);
    expect(overallAt).toBeGreaterThan(aspectsAt);
    expect(noteAt).toBeGreaterThan(overallAt);
    // Candidate B's saved values pre-fill: grade A checked, the text answer, the note.
    expectSavedGradeChecked(withAspects);
    expect(withAspects).toContain("Specific incident response experience.");
    // The saved text answer prefills candidate B's textarea (label+type matched).
    const textMarker = `data-testid="evaluation-aspect-0-text-${uuid(11)}"`;
    const textMarkerIndex = withAspects.indexOf(textMarker);
    const textArea = withAspects.slice(
      withAspects.lastIndexOf("<textarea", textMarkerIndex),
      withAspects.indexOf("</textarea>", textMarkerIndex),
    );
    expect(textArea).toContain(">S");

    // Explicit overall rating: a FRESH form (candidate A, no saved evaluation) has
    // NO grade radio checked — None is a choice, never a default.
    expectFreshGradeUnchecked(withAspects);

    const noAspects = renderDetail({ aspects: [] });
    expect(noAspects).not.toContain('data-testid="evaluation-aspects-');
  });

  it("places the evaluation form before candidate evidence in DOM order (R6)", () => {
    const markup = renderDetail({ aspects: TYPED_ASPECTS });
    const formAt = markup.indexOf(`data-testid="evaluation-form-${uuid(10)}"`);
    const materialAt = markup.indexOf(`data-testid="candidate-open-${uuid(10)}"`);
    expect(formAt).toBeGreaterThan(-1);
    expect(materialAt).toBeGreaterThan(formAt);
  });

  it("shows a leading handoff block only for non-null interview handoffs (R5)", () => {
    const withHandoff = renderDetail({
      request: { origin: "interview", requesterPersonId: null, interviewSlotId: uuid(99) },
      interviewStartsAt: "2026-07-10T01:00:00Z",
      candidates: [
        { ...candidateA, handoff: "Ask the candidate to explain the gap in their work history." },
      ],
    });
    const block = `data-testid="evaluation-handoff-${uuid(10)}"`;
    expect(withHandoff).toContain(block);
    expect(withHandoff).toContain("書類のときのメモから、この面談で確かめること");
    expect(withHandoff).toContain("Ask the candidate to explain the gap in their work history.");
    // Opening: the handoff block precedes the hand's form.
    expect(withHandoff.indexOf(block)).toBeLessThan(
      withHandoff.indexOf(`data-testid="evaluation-form-${uuid(10)}"`),
    );

    // handoff null (all current cases): no section at all.
    const nullHandoff = renderDetail({
      request: { origin: "interview", requesterPersonId: null, interviewSlotId: uuid(99) },
      interviewStartsAt: "2026-07-10T01:00:00Z",
    });
    expect(nullHandoff).not.toContain("evaluation-handoff-");
    // A manual (doc-lane) request never shows one, handoff or not.
    const docLane = renderDetail({
      candidates: [{ ...candidates[0], handoff: "Screening memo" }] as typeof candidates,
    });
    expect(docLane).not.toContain("evaluation-handoff-");
  });

  it("pairs each answer with a hidden criterion name at the same index", () => {
    const markup = renderDetail({ aspects: TYPED_ASPECTS });
    const names = [
      ...markup.matchAll(/<input type="hidden" name="(aspect-label:\d+)" value="([^"]*)"/g),
    ];
    // One per aspect per candidate card (two cards).
    expect(names.map((match) => [match[1], match[2]])).toEqual(
      [0, 1].flatMap(() =>
        TYPED_ASPECTS.map((aspect, index) => [`aspect-label:${index}`, aspect.label]),
      ),
    );
  });

  it("omits inline error test ids until state supplies errors", () => {
    const markup = renderDetail({ aspects: TYPED_ASPECTS });
    expect(markup).not.toContain("evaluation-grade-error");
    expect(markup).not.toContain("evaluation-aspect-error");
  });

  it("AC6: renders field-specific 400 actionData inline on the relevant card without JavaScript", () => {
    const markup = renderDetail({
      aspects: TYPED_ASPECTS,
      actionData: {
        error: "A required aspect is unanswered.",
        personId: uuid(10),
        missing: { grade: true, aspects: [1] },
      },
    });
    expect(markup).toContain(`data-testid="evaluation-grade-error-${uuid(10)}"`);
    expect(markup).toContain(`data-testid="evaluation-aspect-error-1-${uuid(10)}"`);
    // The card's own summary renders server-side too (D-221 (f)): two items in
    // form order — the aspect first, overall rating after — each a link to the field.
    const summaryAt = markup.indexOf(`data-testid="evaluation-error-summary-${uuid(10)}"`);
    expect(summaryAt).toBeGreaterThan(-1);
    const summary = markup.slice(summaryAt, markup.indexOf("</ul>", summaryAt));
    expect(summary).toContain("修正が必要な項目が2件あります");
    expect(
      summary.indexOf("Screening impression: 必須の観点です。回答してください。"),
    ).toBeLessThan(summary.indexOf("総合: 総合評価を選んでください。"));
    expect(summary).toContain(`href="#field-evaluation-aspect-1-opt-0-${uuid(10)}"`);
    expect(summary).toContain(`href="#field-evaluation-grade-s-${uuid(10)}"`);
    expect(summary).toContain('role="alert"');
    // The summary sits at the head of the form, before the aspect section.
    expect(summaryAt).toBeLessThan(markup.indexOf(`data-testid="evaluation-aspects-${uuid(10)}"`));
    expect(summaryAt).toBeGreaterThan(markup.indexOf(`data-testid="evaluation-form-${uuid(10)}"`));
    // The OTHER candidate's card stays unflagged, and no page banner renders.
    expect(markup).not.toContain(`evaluation-grade-error-${uuid(11)}`);
    expect(markup).not.toContain(`evaluation-error-summary-${uuid(11)}`);
    expect(markup).not.toContain('data-testid="evaluation-error"');
  });

  it("links radio fieldsets to alerts with aria-describedby without aria-invalid (D-215)", () => {
    const markup = renderDetail({
      aspects: TYPED_ASPECTS,
      actionData: {
        error: "A required aspect is unanswered.",
        personId: uuid(10),
        // Index 0 is the text aspect (a Field), index 1 the required choice (a RadioGroup).
        missing: { grade: true, aspects: [0, 1] },
      },
    });
    const errorBoxOf = (testId: string): { id: string; tag: string } => {
      const at = markup.indexOf(`data-testid="${testId}"`);
      expect(at).toBeGreaterThan(-1);
      const tag = markup.slice(markup.lastIndexOf("<", at), markup.indexOf(">", at) + 1);
      const id = /\bid="([^"]+)"/.exec(tag)?.[1];
      expect(id).toBeDefined();
      return { id: id ?? "", tag };
    };
    for (const testId of [
      `evaluation-grade-error-${uuid(10)}`,
      `evaluation-aspect-error-1-${uuid(10)}`,
    ]) {
      const box = errorBoxOf(testId);
      expect(box.tag).toContain('role="alert"');
      // The fieldset describes itself with the box (attribute order is React's).
      const fieldsetAt = markup.indexOf(`aria-describedby="${box.id}"`);
      expect(fieldsetAt).toBeGreaterThan(-1);
      const fieldsetTag = markup.slice(markup.lastIndexOf("<", fieldsetAt), fieldsetAt);
      expect(fieldsetTag.startsWith("<fieldset")).toBe(true);
    }
    expect(markup).toContain("総合評価を選んでください。");
    // No fieldset carries aria-invalid (the group role forbids it); the text
    // aspect's textarea does, through Field's context — the D-215 (b) split.
    const fieldsetTags = markup.match(/<fieldset[^>]*>/g) ?? [];
    expect(fieldsetTags.length).toBeGreaterThan(0);
    for (const tag of fieldsetTags) expect(tag).not.toContain("aria-invalid");
    const textAt = markup.indexOf(`data-testid="evaluation-aspect-0-text-${uuid(10)}"`);
    const textareaTag = markup.slice(
      markup.lastIndexOf("<textarea", textAt),
      markup.indexOf(">", textAt) + 1,
    );
    expect(textareaTag).toContain('aria-invalid="true"');
    expect(errorBoxOf(`evaluation-aspect-error-0-${uuid(10)}`).tag).toContain('role="alert"');
  });

  it("separates required badges from legend text (D-215)", () => {
    const markup = renderDetail({ aspects: TYPED_ASPECTS });
    const mark = '<span class="text-legend text-fg-faint">必須</span>';
    // An aspect's label, typed by a person, sits in its own span (D-309); the mark is still a separate word after it.
    expect(markup).toContain(`総合 ${mark}`);
    expect(markup).toContain(`Screening impression</span> ${mark}`);
    expect(markup).not.toContain(`総合${mark}`);
    expect(markup).not.toContain(`Screening impression</span>${mark}`);
    // The multi legend keeps its hint after the mark, each a separate word:
    // Both variants ask for all applicable checks. Only the required one adds a required marker.
    expect(markup).toContain(
      'Points to check</span> <span class="font-normal normal-case text-fg-faint tracking-normal">あてはまるもの全部</span>',
    );
    const requiredMulti = renderDetail({
      aspects: [
        {
          type: "multi",
          label: "Points to check",
          required: true,
          options: ["Depth of experience"],
        },
      ],
    });
    expect(requiredMulti).toContain(
      `Points to check</span> ${mark} <span class="font-normal normal-case text-fg-faint tracking-normal">あてはまるもの全部</span>`,
    );
    expect(requiredMulti).not.toContain(`Points to check</span>${mark}`);
  });

  it("leaves optional choices unselected on new forms without a dash label (D-221)", () => {
    const optionalChoice: JobEvalAspect[] = [
      {
        type: "choice",
        label: "Optional impression",
        required: false,
        options: ["Want to meet", "Decline"],
      },
    ];
    const markup = renderDetail({ aspects: optionalChoice });
    const noneMarker = `data-testid="evaluation-aspect-0-none-${uuid(10)}"`;
    const noneAt = markup.indexOf(noneMarker);
    expect(noneAt).toBeGreaterThan(-1);
    const noneTag = markup.slice(
      markup.lastIndexOf("<input", noneAt),
      markup.indexOf(">", noneAt) + 1,
    );
    expect(noneTag).not.toContain("checked");
    const noneLabel = markup.slice(noneAt, markup.indexOf("</label>", noneAt));
    expect(noneLabel).toContain("未回答");
    expect(noneLabel).not.toContain("—");
    expect(markup).not.toContain(">—<");
    expectFreshGradeUnchecked(markup);
  });

  it("shows read-only evaluation or empty text to requesters and admins without a form", () => {
    const markup = renderDetail({ viewerIsEvaluator: false });
    expect(markup).not.toContain('data-testid="evaluation-form-');
    expect(markup).not.toContain('name="grade"');
    expect(markup).toContain(`data-testid="evaluation-readonly-${uuid(10)}"`);
    expect(markup).toContain("まだ評価はありません。");
    expect(markup).toContain("保存された評価");
    expect(markup).toContain("A（会いたい）");
    expect(markup).toContain("Field work and incident response");
    expect(markup).toContain("Specific incident response experience.");
    // D-322: the pair is a wrapping row. The heading grows from its own
    // content (no `flex-1`, no `min-w-0`), so an answer that does not fit
    // beside it moves whole to the line below, and each folds only inside itself.
    expect(markup).toContain(
      '<li class="flex flex-wrap items-baseline gap-x-2 text-meta">' +
        '<span class="flex-auto wrap-anywhere text-fg" data-testid="saved-evaluation-aspect">Field work and incident response</span>' +
        '<span class="wrap-anywhere font-semibold text-fg" data-testid="saved-evaluation-answer">S</span>' +
        "</li>",
    );
  });

  it("shows requester and time for manual requests or local interview date and job for interviews", () => {
    const manual = renderDetail({ timeZone: "Asia/Tokyo" });
    expect(manual).toContain('data-testid="request-lead-requester"');
    expect(manual).toContain("依頼者: Minato Mashiba");
    const interview = renderDetail({
      timeZone: "Asia/Tokyo",
      request: { origin: "interview", requesterPersonId: null, interviewSlotId: uuid(99) },
      interviewStartsAt: "2026-07-10T01:00:00Z",
    });
    expect(interview).toContain('data-testid="request-lead-interview"');
    expect(interview).toContain("2026/07/10 10:00の面接（Backend Engineer）の評価です。");
    expect(interview).not.toContain("依頼者:");
  });

  it("labels agreement requests as agreed terms in title and interview description instead of a missing job", () => {
    const markup = renderDetail({
      timeZone: "Asia/Tokyo",
      jobTitle: null,
      request: {
        jobId: null,
        agreementId: uuid(7),
        origin: "interview",
        requesterPersonId: null,
        interviewSlotId: uuid(99),
      },
      interviewStartsAt: "2026-07-10T01:00:00Z",
    });
    expect(markup).toContain(
      '<span class="wrap-anywhere" data-testid="request-job-title">合意した条件</span>',
    );
    expect(markup).toContain('data-testid="request-lead-interview"');
    expect(markup).toContain("2026/07/10 10:00の面接（合意した条件）の評価です。");
    expect(markup).not.toContain("（求人なし）");
  });

  it("keeps missing-job wording when a referenced job disappears", () => {
    const markup = renderDetail({
      timeZone: "Asia/Tokyo",
      jobTitle: null,
      request: { origin: "interview", requesterPersonId: null, interviewSlotId: uuid(99) },
      interviewStartsAt: "2026-07-10T01:00:00Z",
    });
    expect(markup).toContain(
      '<span class="wrap-anywhere" data-testid="request-job-title">（求人なし）</span>',
    );
    expect(markup).toContain("2026/07/10 10:00の面接（（求人なし））の評価です。");
    expect(markup).not.toContain("合意した条件");
  });

  it("renders PersonChip with avatar and full name, no extra label and a details link", () => {
    const markup = renderDetail();
    expect(markup).toContain('data-testid="person-chip"');
    expect(markup).toContain("Candidate A");
    expect(markup).toContain(`data-testid="candidate-open-${uuid(10)}"`);
    expect(markup).toContain("くわしい情報を開く");
    // Closed by default: the SlideOver renders nothing.
    expect(markup).not.toContain('data-testid="evaluation-candidate-panel"');
  });
});

describe("skill levels on candidate cards", () => {
  it("shows muted levels after graded skill names and names alone otherwise", () => {
    const markup = renderDetail();
    expect(markup).toMatch(
      /<span class="wrap-anywhere">TypeScript<\/span><span class="text-fg-muted">4 — 主導・助言<\/span><\/span><\/li><li><span class="[^"]*"><span class="wrap-anywhere">React<\/span><\/span><\/li>/,
    );
  });
});
