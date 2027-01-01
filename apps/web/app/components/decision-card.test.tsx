import { candidateDecisionDetailHref } from "../lib/candidate-home";
import { hrefAttr } from "../testing/anchor-href";
import {
  BOX_ONLY_CLASSES,
  classesByTestId,
  linkClassesInside,
  STANDALONE_LINK_BOX,
} from "../testing/tag-classes";
import type {
  CandidateAgreementDecision,
  CandidateContinueDecision,
  CandidateFactDecision,
  CandidateMatchDecision,
  CandidateProposalDecision,
  DisclosurePolicy,
  CandidateMaterialDecision,
  CandidateSlotDecision,
} from "@matchwire/schema";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import jaDecisions from "../locales/ja/decisions.json";
import { DecisionCard, settleProposal, withSettledProposals } from "./decision-card";

/**
 * Verifies that `waitingSince` and slot buttons use the same effective time
 * zone: saved zone, then device fallback. An instant crossing midnight makes a
 * mismatch visible. Also covers the material card's answer faces.
 */

// This instant is Aug 2, 00:30 JST but Aug 1, 15:30 UTC.
const INSTANT = new Date("2026-08-01T15:30:00.000Z");

const slotDecision: CandidateSlotDecision = {
  kind: "slot",
  ref: "11111111-1111-4111-8111-111111111111",
  waitingSince: INSTANT,
  subject: { companyName: "Acme Ltd.", jobTitle: "Founding Engineer" },
  agreementId: null,
  slots: [
    {
      slotId: "22222222-2222-4222-8222-222222222222",
      startsAt: INSTANT,
      endsAt: null,
    },
  ],
};

function render(
  timeZone: string | null,
  decision:
    | CandidateSlotDecision
    | CandidateContinueDecision
    | CandidateMatchDecision = slotDecision,
): string {
  const Stub = createRoutesStub([
    {
      path: "/",
      Component: () => (
        <DecisionCard
          decision={decision}
          availabilitySlots={[]}
          timeZone={timeZone}
          leadTime={null}
        />
      ),
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/"]} />
    </I18nextProvider>,
  );
}

describe("slot cards for agreed terms (D-061)", () => {
  it("shows agreed terms in place of the job title with distinct copy for a missing job", () => {
    const markup = render(null, {
      ...slotDecision,
      subject: { companyName: "Acme Ltd.", jobTitle: null },
      agreementId: "33333333-3333-4333-8333-333333333333",
    });
    expect(markup).toContain('data-testid="decision-agreed-terms"');
    expect(markup).toContain("合意した条件");
    const gone = render(null, {
      ...slotDecision,
      subject: { companyName: "Acme Ltd.", jobTitle: null },
    });
    expect(gone).not.toContain('data-testid="decision-agreed-terms"');
  });

  it("uses agreed terms on continue and withdraw cards while omitting missing job titles", () => {
    const continueDecision: CandidateContinueDecision = {
      kind: "continue",
      ref: "44444444-4444-4444-8444-444444444444",
      waitingSince: INSTANT,
      subject: { companyName: "Acme Ltd.", jobTitle: null },
      jobId: null,
      agreementId: "33333333-3333-4333-8333-333333333333",
      threadId: "55555555-5555-4555-8555-555555555555",
      slotId: "22222222-2222-4222-8222-222222222222",
    };
    const markup = render(null, continueDecision);
    expect(markup).toContain('data-testid="decision-agreed-terms"');
    expect(markup).toContain("合意した条件");
    expect(markup).toContain('data-testid="decision-continue-accept"');
    const gone = render(null, {
      ...continueDecision,
      jobId: "66666666-6666-4666-8666-666666666666",
      agreementId: null,
      threadId: null,
    });
    expect(gone).not.toContain('data-testid="decision-agreed-terms"');
  });
});

// Pin "now" so the short-date same-year branch is deterministic.
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-08-15T00:00:00.000Z"));
});
afterEach(() => {
  vi.useRealTimers();
});

describe("consistent time zones on decision cards", () => {
  it("uses the saved Asia/Tokyo date for both waitingSince and slot buttons", () => {
    const markup = render("Asia/Tokyo");
    // Waiting time uses a same-year short date with no time.
    expect(markup).toContain("8/2に届きました");
    // The line carries the id the VRT clock registry names: the year joins
    // this date on 1 January, so every shot of a card masks the line by it.
    expect(markup).toContain('data-testid="decision-card-waiting-since">8/2に届きました</p>');
    // Slot labels use the same effective zone.
    expect(markup).toContain("8/2(日)00:30");
    // The saved zone wins; no UTC date or time leaks into either label.
    expect(markup).not.toContain("8/1に届きました");
    expect(markup).not.toContain("15:30");
  });

  it("falls back to the device zone for both dates without a saved zone and UTC during SSR", () => {
    const markup = render(null);
    expect(markup).toContain("8/1に届きました");
    expect(markup).toContain("8/1(土)15:30");
    expect(markup).not.toContain("8/2");
  });

  it("includes the year for waitingSince across years", () => {
    const markup = render("Asia/Tokyo", {
      ...slotDecision,
      waitingSince: new Date("2025-12-03T00:00:00.000Z"),
    });
    expect(markup).toContain('data-testid="decision-card-waiting-since">2025/12/3に届きました</p>');
  });
});

describe("VRT mask boundaries", () => {
  it("groups option buttons and details under decision-slot-options with a separate row for the no-match action and field (D-139)", () => {
    const markup = render("Asia/Tokyo");
    // The row is the VRT mask box: everything whose x-position depends on the
    // date glyph widths must live INSIDE it (pages.vrt.spec.ts masks the row
    // as one full-width block). The none-fit hand left the row: it starts its
    // own row under the line of the person's time bands, at the row's edge.
    const row = markup.split('data-testid="decision-slot-options"')[1]?.split("</div>")[0];
    expect(row).toBeDefined();
    expect(row).toContain(
      'data-testid="decision-slot-choose-22222222-2222-4222-8222-222222222222"',
    );
    expect(row).not.toContain('data-testid="decision-slot-none"');
    expect(row).toContain('data-testid="decision-detail-link"');
    // The door stands alone in its row of hands: the standalone box (D-212).
    expect(classesByTestId(markup, "decision-detail-link")).toEqual(
      expect.arrayContaining([...STANDALONE_LINK_BOX, "text-meta"]),
    );
    // The note's calendar link ends a sentence: it wraps with it, never a box.
    const noteLinks = linkClassesInside(markup, "decision-slots-unfiltered", "p");
    expect(noteLinks).toHaveLength(1);
    expect(noteLinks[0]).toEqual(expect.arrayContaining(["inline-link", "text-sub"]));
    for (const box of BOX_ONLY_CLASSES) expect(noteLinks[0], box).not.toContain(box);
    const noneRow = markup.split('data-testid="decision-slot-none-row"')[1] ?? "";
    expect(noneRow).toContain('data-testid="decision-slot-none-note"');
    expect(noneRow).toContain("都合のいい時間帯(任意)");
    expect(noneRow).toContain("例: 平日は19時以降、土曜なら午前中");
    expect(noneRow).toContain("入力した内容はそのまま会社に届き");
    expect(noneRow.indexOf('data-testid="decision-slot-none-note"')).toBeLessThan(
      noneRow.indexOf('data-testid="decision-slot-none"'),
    );
    expect(markup.match(/maxlength="256"/gi)).toHaveLength(1);
  });

  it("keeps the same note field and decline action when no slots match", () => {
    const Stub = createRoutesStub([
      {
        path: "/",
        Component: () => (
          <DecisionCard
            decision={slotDecision}
            availabilitySlots={[
              {
                id: "33333333-3333-4333-8333-333333333333",
                personId: "44444444-4444-4444-8444-444444444444",
                startsAt: new Date("2026-09-01T00:00:00Z"),
                endsAt: new Date("2026-09-01T02:00:00Z"),
                source: "manual",
                createdAt: new Date("2026-08-01T00:00:00Z"),
              },
            ]}
            timeZone="Asia/Tokyo"
            leadTime={null}
          />
        ),
      },
    ]);
    const markup = renderToStaticMarkup(
      <I18nextProvider i18n={jaTestInstance()}>
        <Stub initialEntries={["/"]} />
      </I18nextProvider>,
    );
    expect(markup).toContain('data-testid="decision-slots-none-fit"');
    expect(markup).toContain('data-testid="decision-slot-none-note"');
    expect(markup).toContain('data-testid="decision-slot-none"');
  });
});

describe("material request cards", () => {
  const materialDecision: CandidateMaterialDecision = {
    kind: "material",
    ref: "66666666-6666-4666-8666-666666666666",
    waitingSince: INSTANT,
    subject: { companyName: "Acme Ltd.", jobTitle: "Founding Engineer" },
    jobId: "44444444-4444-4444-8444-444444444444",
    agreementId: null,
    materialKind: "portfolio",
    detail: null,
    origin: "adhoc",
    note: "Please send the latest version",
  };
  const shelf = [
    {
      id: "77777777-7777-4777-8777-777777777777",
      label: "Resume.pdf",
      kind: "file_document" as const,
    },
  ];

  /** The three subjects' folded policies with the contacts at their default (D-007). */
  const policiesOf = (identity: DisclosurePolicy) =>
    ({ identity, email: "on_scheduling", phone: "on_scheduling" }) as const;
  /** The account's contact faces: a sign-in email, no number yet. */
  const contact = { email: "taro@example.com", phone: null };

  function renderMaterial(
    decision: CandidateMaterialDecision,
    materialAnswer?: Parameters<typeof DecisionCard>[0]["materialAnswer"],
  ): string {
    const Stub = createRoutesStub([
      {
        path: "/",
        Component: () => (
          <DecisionCard
            decision={decision}
            availabilitySlots={[]}
            timeZone={null}
            leadTime={null}
            materialAnswer={materialAnswer}
            detailHref="/decisions?panel=material:x"
          />
        ),
      },
    ]);
    return renderToStaticMarkup(
      <I18nextProvider i18n={jaTestInstance()}>
        <Stub initialEntries={["/"]} />
      </I18nextProvider>,
    );
  }

  it("shows agreed terms in the job title position for agreement requests and no label for job requests", () => {
    const onAgreement = renderMaterial({
      ...materialDecision,
      subject: { companyName: "Acme Ltd.", jobTitle: null },
      jobId: null,
      agreementId: "33333333-3333-4333-8333-333333333333",
      materialKind: "identity",
      origin: "offer",
    });
    expect(onAgreement).toContain('data-testid="decision-agreed-terms"');
    expect(onAgreement).toContain("合意した条件");
    const gone = renderMaterial({
      ...materialDecision,
      subject: { companyName: "Acme Ltd.", jobTitle: null },
    });
    expect(gone).not.toContain('data-testid="decision-agreed-terms"');
  });

  it("uses the policy label for delegated requests and private wording otherwise", () => {
    const delegated = renderMaterial(materialDecision, {
      shelf,
      boundary: "scheduling",
      policies: policiesOf("on_match"),
      contact,
    });
    expect(delegated).toContain("設定は「日程調整開始時に自動共有」です");
    const priv = renderMaterial(materialDecision, {
      shelf,
      boundary: null,
      policies: policiesOf("on_match"),
      contact,
    });
    expect(priv).toContain("自動では応じない設定のため、ここで確認をお願いします。");
  });

  it("allows name sharing with policy-specific reasons and no file warning or library", () => {
    const identityDecision: CandidateMaterialDecision = {
      ...materialDecision,
      materialKind: "identity",
      note: null,
    };
    const priv = renderMaterial(identityDecision, {
      shelf,
      boundary: null,
      policies: policiesOf("private"),
      contact,
    });
    expect(priv).toContain("氏名");
    expect(priv).toContain("自動では応じない設定のため、ここで確認をお願いします。");
    expect(priv).toContain("この企業に氏名を含むプロフィール全体を共有します。");
    expect(priv).not.toContain("別の求人でもチャット終了後でも");
    expect(priv).not.toContain('data-testid="decision-material-warnings"');
    expect(priv).not.toContain("ダウンロードされたファイルは取り戻せません。");
    expect(priv).not.toContain('data-testid="decision-material-option-');
    expect(priv).toContain('data-testid="decision-material-share"');
    expect(priv).not.toMatch(/data-testid="decision-material-share"[^>]*disabled/);

    const closed = renderMaterial(identityDecision, {
      shelf,
      boundary: null,
      policies: policiesOf("on_interview_passed"),
      contact,
    });
    expect(closed).toContain(
      "設定は「面接通過後」です。この企業にはまだ氏名を共有していないため、ここで確認をお願いします。",
    );

    const offer = renderMaterial(
      { ...identityDecision, origin: "offer" },
      { shelf, boundary: null, policies: policiesOf("private"), contact },
    );
    expect(offer).toContain(
      "Acme Ltd.から内定が届いています。受諾の記録には氏名の開示が必要です。",
    );
    expect(offer).not.toContain("自動では応じない設定のため");

    // The organization's stage: the company and the stage of selection are
    // the reason, whatever the person's own setting says, and the sentence
    // about what sharing the name does stays.
    for (const policy of ["private", "on_interview_passed"] as const) {
      const staged = renderMaterial(
        { ...identityDecision, origin: "company_stage" },
        { shelf, boundary: null, policies: policiesOf(policy), contact },
      );
      expect(staged).toContain("Acme Ltd.は、選考のこの段階で氏名の共有を求めています。");
      expect(staged).toContain("この企業に氏名を含むプロフィール全体を共有します。");
      expect(staged).not.toContain("設定は「");
      expect(staged).not.toContain("自動では応じない設定のため");
      expect(staged).not.toContain("内定");
      expect(staged).toContain('data-testid="decision-material-share"');
      expect(staged).toContain('data-testid="decision-material-decline"');
    }
  });

  it("shows email and share or decline with source and policy reasons but no file or permanence warnings", () => {
    const emailDecision: CandidateMaterialDecision = {
      ...materialDecision,
      materialKind: "email",
      note: null,
      origin: "interview",
    };
    const interview = renderMaterial(emailDecision, {
      shelf,
      boundary: null,
      policies: policiesOf("on_match"),
      contact,
    });
    expect(interview.split('data-testid="decision-material-share"')[0]).toContain(
      "別の求人でもチャット終了後でも",
    );
    expect(interview).toContain("メールアドレス");
    expect(interview).toContain('data-testid="decision-material-value"');
    expect(interview).toContain("taro@example.com");
    expect(interview).toContain("Acme Ltd.との面談が確定しました。");
    expect(interview).toContain('data-testid="decision-material-share"');
    expect(interview).not.toMatch(/data-testid="decision-material-share"[^>]*disabled/);
    expect(interview).toContain('data-testid="decision-material-decline"');
    expect(interview).not.toContain('data-testid="decision-material-warnings"');
    expect(interview).not.toContain('data-testid="decision-material-consequence"');
    expect(interview).not.toContain('data-testid="decision-material-option-');
    expect(interview).not.toContain("戻");
    expect(interview).not.toContain("相手の手元に残ります");

    const staged = renderMaterial(
      { ...emailDecision, origin: "company_stage" },
      { shelf, boundary: null, policies: policiesOf("private"), contact },
    );
    expect(staged).toContain("Acme Ltd.は、選考のこの段階でこの連絡先の共有を求めています。");
    expect(staged).not.toContain("面談が確定しました");
    expect(staged).not.toContain("自動では応じない設定のため");
    expect(staged).toContain('data-testid="decision-material-decline"');

    const priv = renderMaterial(
      { ...emailDecision, origin: "adhoc" },
      {
        shelf,
        boundary: null,
        policies: { identity: "on_match", email: "private", phone: "on_scheduling" },
        contact,
      },
    );
    expect(priv).toContain("自動では応じない設定のため、ここで確認をお願いします。");
    const closed = renderMaterial(
      { ...emailDecision, origin: "adhoc" },
      { shelf, boundary: null, policies: policiesOf("on_match"), contact },
    );
    expect(closed).toContain(
      "設定は「日程調整開始後」です。この相手にはまだ共有されていないため、ここで確認をお願いします。",
    );
    expect(closed).not.toContain("まだ開いていない");
  });

  it("offers adding a missing number, registering an authentication-only number or sharing a contact number and always allows decline (D-041)", () => {
    const phoneDecision: CandidateMaterialDecision = {
      ...materialDecision,
      materialKind: "phone",
      note: null,
      origin: "interview",
    };
    const none = renderMaterial(phoneDecision, {
      shelf,
      boundary: null,
      policies: policiesOf("on_match"),
      contact: { email: "taro@example.com", phone: null },
    });
    expect(none).toContain("電話番号");
    expect(none).not.toContain('data-testid="decision-material-value"');
    expect(none).not.toContain('data-testid="decision-material-share"');
    expect(none).toMatch(/data-testid="decision-material-register-phone"[^>]*>電話番号を追加する</);
    // The registration's home over THIS page: the settings modal's account tab.
    expect(none).toContain('href="/?settings=account"');
    expect(none).toContain('data-testid="decision-material-decline"');

    const authOnly = renderMaterial(phoneDecision, {
      shelf,
      boundary: null,
      policies: policiesOf("on_match"),
      contact: {
        email: "taro@example.com",
        phone: { display: "+81 9012345678", contactUse: false },
      },
    });
    expect(authOnly).not.toContain('data-testid="decision-material-value"');
    expect(authOnly).not.toContain('data-testid="decision-material-share"');
    expect(authOnly).toMatch(
      /data-testid="decision-material-register-phone"[^>]*>連絡先として登録</,
    );

    const contactUse = renderMaterial(phoneDecision, {
      shelf,
      boundary: null,
      policies: policiesOf("on_match"),
      contact: {
        email: "taro@example.com",
        phone: { display: "+81 9012345678", contactUse: true },
      },
    });
    // The link's face is the standalone text link's (D-270): the wire colour
    // and underline `inline-link` draws, and a box `coarse-hit-target` can grow.
    for (const html of [none, authOnly]) {
      const tag = html.match(/<a\b[^>]*data-testid="decision-material-register-phone"[^>]*>/)?.[0];
      const classes = tag?.match(/class="([^"]*)"/)?.[1]?.split(/\s+/) ?? [];
      expect(classes).toEqual(
        expect.arrayContaining(["inline-link", "coarse-hit-target", "inline-flex", "text-meta"]),
      );
      expect(classes).not.toContain("text-link");
    }

    for (const html of [none, authOnly]) {
      expect(html.split('data-testid="decision-material-register-phone"')[0]).toContain(
        "登録だけではこの依頼に回答したことになりません",
      );
    }
    expect(contactUse.split('data-testid="decision-material-share"')[0]).toContain(
      "別の求人でもチャット終了後でも",
    );
    expect(contactUse).toContain("+81 9012345678");
    expect(contactUse).toContain('data-testid="decision-material-share"');
    expect(contactUse).not.toContain('data-testid="decision-material-register-phone"');
    expect(contactUse).not.toContain("戻");
  });

  it("shows the company note for ad hoc requests and a source statement for declarations", () => {
    const adhoc = renderMaterial(materialDecision, {
      shelf,
      boundary: null,
      policies: policiesOf("on_match"),
      contact,
    });
    expect(adhoc).toContain("会社からの一言: Please send the latest version");
    expect(adhoc).not.toContain("求人で提出を求めている書類の共有リクエストです。");
    const declared = renderMaterial(
      { ...materialDecision, origin: "declaration", note: null },
      { shelf, boundary: null, policies: policiesOf("on_match"), contact },
    );
    expect(declared).toContain("求人で提出を求めている書類の共有リクエストです。");
    expect(declared).not.toContain("会社からの一言");
  });

  it("shows kind, details and upload with library choices only when available", () => {
    const markup = renderMaterial(
      { ...materialDecision, materialKind: "other", detail: "Reference letter" },
      { shelf, boundary: null, policies: policiesOf("on_match"), contact },
    );
    expect(markup).toContain("その他 — Reference letter");
    expect(markup).toContain(
      'data-testid="decision-material-option-77777777-7777-4777-8777-777777777777"',
    );
    expect(markup).toContain("Resume.pdf");
    expect(markup).toContain("共有する資料を選んでください");
    expect(markup).toContain("新しいファイルをアップロードして共有");
    const emptyShelf = renderMaterial(materialDecision, {
      shelf: [],
      boundary: null,
      policies: policiesOf("on_match"),
      contact,
    });
    expect(emptyShelf).toContain("まだ資料がありません。ファイルをアップロードして共有できます。");
    expect(emptyShelf).not.toContain("共有する資料を選んでください");
    expect(emptyShelf).toContain('data-testid="decision-material-file"');
    // With a file input there is no door to the profile, whatever the shelf holds.
    for (const withFile of [markup, emptyShelf]) {
      expect(withFile).not.toContain('data-testid="decision-material-add-in-profile"');
      expect(withFile).not.toContain("共有できる資料がまだありません。");
    }
  });

  it("replaces disabled uploads with a profile link and shows library choices or an alternative heading", () => {
    const answer = {
      boundary: null,
      policies: policiesOf("on_match"),
      contact,
      canAnswerWithFile: false,
    };
    const withRows = renderMaterial(materialDecision, { ...answer, shelf });
    const noRows = renderMaterial(materialDecision, { ...answer, shelf: [] });
    for (const face of [withRows, noRows]) {
      expect(face).not.toContain('data-testid="decision-material-file"');
      expect(face).not.toContain('type="file"');
      expect(face).not.toContain("新しいファイルをアップロードして共有");
      expect(face).not.toContain("まだ資料がありません。ファイルをアップロードして共有できます。");
      expect(face).toMatch(
        /<a [^>]*data-testid="decision-material-add-in-profile" href="\/profile"[^>]*>プロフィールでテキストを貼り付けて資料を追加する<\/a>/,
      );
      expect(face).toContain('data-testid="decision-material-decline"');
    }
    expect(withRows).toContain("共有する資料を選んでください");
    expect(withRows).toContain(
      'data-testid="decision-material-option-77777777-7777-4777-8777-777777777777"',
    );
    expect(withRows).not.toContain("共有できる資料がまだありません。");
    expect(noRows).toContain("共有できる資料がまだありません。");
    expect(noRows).not.toContain("共有する資料を選んでください");
    expect(noRows).not.toContain('data-testid="decision-material-option-');
    expect(noRows).toMatch(/<button[^>]*disabled=""[^>]*data-testid="decision-material-share"/);
  });

  it("shows the file field without a profile link for both explicit and implicit upload support", () => {
    const answer = { shelf, boundary: null, policies: policiesOf("on_match"), contact };
    const absent = renderMaterial(materialDecision, answer);
    const stated = renderMaterial(materialDecision, { ...answer, canAnswerWithFile: true });
    expect(stated).toBe(absent);
    expect(stated).toContain('data-testid="decision-material-file"');
    expect(stated).not.toContain('data-testid="decision-material-add-in-profile"');
  });

  it.each(["identity", "email", "phone"] as const)(
    "omits both field and link on %s cards in either configuration",
    (materialKind) => {
      const answer = { shelf, boundary: null, policies: policiesOf("on_match"), contact };
      const subjectDecision = { ...materialDecision, materialKind };
      const withStore = renderMaterial(subjectDecision, { ...answer, canAnswerWithFile: true });
      const withoutStore = renderMaterial(subjectDecision, { ...answer, canAnswerWithFile: false });
      expect(withoutStore).toBe(withStore);
      expect(withoutStore).not.toContain('data-testid="decision-material-picker"');
      expect(withoutStore).not.toContain('data-testid="decision-material-file"');
      expect(withoutStore).not.toContain('data-testid="decision-material-add-in-profile"');
    },
  );

  it("always shows both file warnings from the profile namespace without a confirmation dialog", () => {
    const markup = renderMaterial(materialDecision, {
      shelf,
      boundary: null,
      policies: policiesOf("on_match"),
      contact,
    });
    expect(markup).toContain(
      "ファイルには項目ごとの共有設定が適用されません。住所・顔写真・現職名などもそのまま相手に見えます。",
    );
    expect(markup).toContain("ダウンロードされたファイルは取り戻せません。");
  });

  it("disables share until selection and allows immediate decline without a details link", () => {
    const markup = renderMaterial(materialDecision, {
      shelf,
      boundary: null,
      policies: policiesOf("on_match"),
      contact,
    });
    expect(markup).toContain('data-testid="decision-material-share"');
    expect(markup).toContain('data-testid="decision-material-decline"');
    // Nothing picked yet — the affirmative stays disabled.
    expect(markup).toMatch(/disabled=""[^>]*data-testid="decision-material-share"/);
    // The material card is self-contained: no detail door even when offered.
    expect(markup).not.toContain('data-testid="decision-detail-link"');
  });
});

function expectNoDisclosure(markup: string) {
  const bodyAt = markup.indexOf('data-testid="decision-proposal-body"');
  expect(bodyAt).toBeGreaterThan(-1);
  const body = markup.slice(bodyAt);
  expect(body).not.toContain("氏名");
  expect(body).not.toContain("mutual-opens");
}

describe("proposal cards (D-059, D-125)", () => {
  const ORG = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const OTHER_ORG = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const TERMS_ID = "abababab-abab-4bab-8bab-abababababab";
  const proposal: CandidateProposalDecision = {
    kind: "proposal",
    ref: ORG,
    waitingSince: INSTANT,
    subject: { companyName: "Acme Ltd.", jobTitle: null },
    terms: { agreementId: TERMS_ID, offeredAt: INSTANT, answer: null },
  };
  function renderProposal(decision: CandidateProposalDecision, mutualOpensName?: boolean): string {
    const Stub = createRoutesStub([
      {
        path: "/",
        Component: () => (
          <DecisionCard
            decision={decision}
            showKindChip
            availabilitySlots={[]}
            timeZone={null}
            leadTime={null}
            {...(mutualOpensName !== undefined && { mutualOpensName })}
          />
        ),
      },
    ]);
    return renderToStaticMarkup(
      <I18nextProvider i18n={jaTestInstance()}>
        <Stub initialEntries={["/"]} />
      </I18nextProvider>,
    );
  }

  it("shows one job-independent proposal per company with interest and decline actions and a panel link but no count, match or posting link", () => {
    const markup = renderProposal(proposal);
    expect(markup).toContain(`data-testid="decision-card-proposal-${ORG}"`);
    // Only the loader knows what the person has shared.
    expectNoDisclosure(markup);
    expect(jaDecisions.detail.hintProposal).not.toContain("氏名");
    expect(markup).toContain("Acme Ltd.");
    expect(markup).toContain('data-testid="decision-proposal-terms"');
    expect(markup).toContain("求人によらない条件で");
    expect(markup).not.toContain('data-testid="decision-proposal-count"');
    expect(markup).not.toContain('data-testid="decision-proposal-fit-');
    expect(markup).not.toContain('data-testid="decision-proposal-posting-');
    const interested = markup.match(
      /<button[^>]*data-testid="decision-proposal-interested-terms"[^>]*>/,
    )?.[0];
    expect(interested).toContain("border-amber");
    const pass = markup.match(/<button[^>]*data-testid="decision-proposal-pass-terms"[^>]*>/)?.[0];
    expect(pass).toBeDefined();
    expect(pass).not.toContain("border-amber");
    // A proposal answer carries no rationale box.
    expect(markup).not.toContain("<textarea");
    // Still open while the terms wait.
    expect(markup).not.toContain('data-testid="decision-proposal-answered-all"');
    expect(markup).toContain(hrefAttr(candidateDecisionDetailHref("proposal", ORG)));
  });

  it("shows the matched-job name disclosure below both actions only when explicitly enabled and unanswered (D-131)", () => {
    const LINE = 'data-testid="decision-proposal-mutual-opens"';
    const named = renderProposal(proposal, true);
    expect(named).toContain(LINE);
    // The same key as the match card — one sentence, one home (D-102).
    expect(named).toContain(jaDecisions.match.interestConsequenceMutualOpens);
    expect(named.match(/decision-proposal-mutual-opens/g)).toHaveLength(1);
    // Right after the hands, in the match card's face (text-fg-faint text-sub).
    const lineTag = /<p[^>]*data-testid="decision-proposal-mutual-opens"[^>]*>/.exec(named)?.[0];
    expect(lineTag).toContain("text-fg-faint");
    expect(lineTag).toContain("text-sub");
    expect(named.indexOf(LINE)).toBeGreaterThan(
      named.indexOf('data-testid="decision-proposal-pass-terms"'),
    );
    expect(renderProposal(proposal, false)).not.toContain("mutual-opens");
    expect(renderProposal(proposal)).not.toContain("mutual-opens");
    // Answered folds carry no hands and therefore no line, whatever the verdict.
    const THREAD = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    const answered = renderProposal(
      {
        ...proposal,
        terms: {
          agreementId: TERMS_ID,
          offeredAt: INSTANT,
          answer: { kind: "interested", at: INSTANT, threadId: THREAD },
        },
      },
      true,
    );
    expect(answered).not.toContain("mutual-opens");
    const passed = renderProposal(
      {
        ...proposal,
        terms: {
          agreementId: TERMS_ID,
          offeredAt: INSTANT,
          answer: { kind: "passed", at: INSTANT, threadId: null },
        },
      },
      true,
    );
    expect(passed).not.toContain("mutual-opens");
  });

  it("replaces actions with an answered row and either mutual interest with chat or the decline date", () => {
    const interested = renderProposal({
      ...proposal,
      terms: {
        agreementId: TERMS_ID,
        offeredAt: INSTANT,
        answer: {
          kind: "interested",
          at: INSTANT,
          threadId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
        },
      },
    });
    expect(interested).toContain('data-testid="decision-proposal-answered-terms"');
    expect(interested).toContain("チャットの話題が「合意した条件」になりました");
    expect(interested).toContain('data-testid="decision-proposal-chat-terms"');
    expect(classesByTestId(interested, "decision-proposal-chat-terms")).toEqual(
      expect.arrayContaining([...STANDALONE_LINK_BOX, "text-meta"]),
    );
    expect(interested).toContain('href="/conversations/eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee"');
    expect(interested).toContain('data-testid="decision-proposal-answered-all"');
    expect(interested).not.toContain('data-testid="decision-proposal-interested-');
    expect(interested).not.toContain('data-testid="decision-proposal-pass-');
    const passed = renderProposal({
      ...proposal,
      terms: {
        agreementId: TERMS_ID,
        offeredAt: INSTANT,
        answer: { kind: "passed", at: INSTANT, threadId: null },
      },
    });
    expect(passed).toContain('data-testid="decision-proposal-answered-terms"');
    expect(passed).toContain("に見送りました");
    expect(passed).toContain('data-testid="decision-proposal-answered-all"');
    expect(passed).not.toContain('data-testid="decision-proposal-chat-terms"');
    expect(passed).not.toContain('data-testid="decision-proposal-interested-');
    expect(passed).not.toContain('data-testid="decision-proposal-pass-');
  });

  it("uses the acknowledged threadId or decline date and retains the answered card until the next refresh (D-059)", () => {
    const THREAD = "99999999-9999-4999-8999-999999999999";
    const settled = settleProposal(
      proposal,
      { agreementId: TERMS_ID },
      { kind: "interested", threadId: THREAD },
    );
    expect(settled.terms).toMatchObject({
      agreementId: TERMS_ID,
      answer: { kind: "interested", threadId: THREAD },
    });
    // The settled item renders the answered fold with the chat door, nothing to press.
    const markup = renderProposal(settled);
    expect(markup).toContain('data-testid="decision-proposal-chat-terms"');
    expect(markup).toContain(`href="/conversations/${THREAD}"`);
    expect(markup).not.toContain('data-testid="decision-proposal-interested-terms"');
    // The pass settles the same item as the pass line: no door, no hands.
    const passed = settleProposal(proposal, { agreementId: TERMS_ID }, { kind: "passed" });
    expect(passed.terms).toMatchObject({
      agreementId: TERMS_ID,
      answer: { kind: "passed", threadId: null },
    });
    expect(passed.terms.answer?.at).toBeInstanceOf(Date);
    const passedMarkup = renderProposal(passed);
    expect(passedMarkup).toContain('data-testid="decision-proposal-answered-terms"');
    expect(passedMarkup).toContain("に見送りました");
    expect(passedMarkup).toContain('data-testid="decision-proposal-answered-all"');
    expect(passedMarkup).not.toContain('data-testid="decision-proposal-chat-terms"');
    expect(passedMarkup).not.toContain('data-testid="decision-proposal-interested-terms"');
    expect(passedMarkup).not.toContain('data-testid="decision-proposal-pass-terms"');
    // A row the item does not hold changes nothing, whichever the answer.
    const OTHER_ROW = { agreementId: "11111111-1111-4111-8111-111111111111" };
    expect(settleProposal(proposal, OTHER_ROW, { kind: "interested", threadId: THREAD })).toBe(
      proposal,
    );
    expect(settleProposal(proposal, OTHER_ROW, { kind: "passed" })).toBe(proposal);
    // The host's entries: the loader's carry wins while the seat stands; a
    // dropped seat is held after the loader's entries; nothing held = same array.
    expect(withSettledProposals([proposal], [settled])).toEqual([proposal]);
    expect(withSettledProposals([], [settled])).toEqual([settled]);
    const others: CandidateProposalDecision[] = [{ ...proposal, ref: OTHER_ORG }];
    expect(withSettledProposals(others, [settled])).toEqual([...others, settled]);
    expect(withSettledProposals(others, [])).toBe(others);
  });
});

describe("agreement cards (D-060)", () => {
  const AGREEMENT_ID = "99999999-9999-4999-8999-999999999999";
  const THREAD_ID = "ffffffff-ffff-4fff-8fff-ffffffffffff";
  const agreement: CandidateAgreementDecision = {
    kind: "agreement",
    ref: AGREEMENT_ID,
    waitingSince: INSTANT,
    subject: { companyName: "Acme Ltd.", jobTitle: null },
    threadId: THREAD_ID,
  };
  function renderAgreement(): string {
    const Stub = createRoutesStub([
      {
        path: "/",
        Component: () => (
          <DecisionCard
            decision={agreement}
            showKindChip
            availabilitySlots={[]}
            timeZone={null}
            leadTime={null}
          />
        ),
      },
    ]);
    return renderToStaticMarkup(
      <I18nextProvider i18n={jaTestInstance()}>
        <Stub initialEntries={["/"]} />
      </I18nextProvider>,
    );
  }

  it("shows one agreement per company record with company, record summary and chat link without inline terms or match chips", () => {
    const markup = renderAgreement();
    expect(markup).toContain(`data-testid="decision-card-agreement-${AGREEMENT_ID}"`);
    expect(markup).toContain('data-testid="decision-kind-chip"');
    expect(markup).toContain("Acme Ltd.");
    expect(markup).toContain("求人によらない条件で合意した、と先方が記録しました。");
    expect(markup).toContain("条件はチャットの中にあります。");
    expect(markup).toContain(`href="/conversations/${THREAD_ID}"`);
    expect(markup).toContain('data-testid="decision-agreement-chat"');
    expect(classesByTestId(markup, "decision-agreement-chat")).toEqual(
      expect.arrayContaining([...STANDALONE_LINK_BOX, "text-meta"]),
    );
    expect(markup).not.toContain("decision-proposal-fit-");
    expect(markup).not.toContain("<textarea");
    expect(markup).toContain(hrefAttr(candidateDecisionDetailHref("agreement", AGREEMENT_ID)));
  });

  it("uses amber only for proceeding with the agreement and keeps rejection neutral", () => {
    const markup = renderAgreement();
    const proceed = markup.match(/<button[^>]*data-testid="decision-agreement-proceed"[^>]*>/)?.[0];
    expect(proceed).toContain("border-amber");
    expect(markup).toContain("この合意で進める");
    expect(markup).toContain("進めない");
    const decline = markup.match(/<button[^>]*data-testid="decision-agreement-decline"[^>]*>/)?.[0];
    expect(decline).toBeDefined();
    expect(decline).not.toContain("border-amber");
  });
});

describe("profile fact cards", () => {
  const factDecision: CandidateFactDecision = {
    kind: "fact",
    ref: "proficiency:typescript",
    waitingSince: INSTANT,
    subject: { companyName: "", jobTitle: null },
    suggestion: {
      ruleKey: "skill_proficiency_missing",
      target: { sectionId: "proficiency" },
      factName: "TypeScript",
      sourceEvent: {
        occurredAt: INSTANT,
        jobId: "33333333-3333-4333-8333-333333333333",
        threadId: null,
        count: 2,
      },
      sourceRef: "proficiency:typescript",
    },
  };
  /** The self-introduction a company asked for in a chat: keyed on the section, sourced from the chat. */
  const questionDecision: CandidateFactDecision = {
    kind: "fact",
    ref: "basics",
    waitingSince: INSTANT,
    subject: { companyName: "", jobTitle: null },
    suggestion: {
      ruleKey: "question_unanswered",
      target: { sectionId: "basics" },
      factName: null,
      sourceEvent: {
        occurredAt: INSTANT,
        jobId: null,
        threadId: "22222222-2222-4222-8222-222222222222",
        count: 1,
      },
      sourceRef: "basics",
    },
  };

  function renderFact(
    decision: CandidateFactDecision,
    factAnswer?: Parameters<typeof DecisionCard>[0]["factAnswer"],
    detailHref?: string | null,
  ): string {
    const Stub = createRoutesStub([
      {
        path: "/",
        Component: () => (
          <DecisionCard
            decision={decision}
            showKindChip
            availabilitySlots={[]}
            timeZone={null}
            leadTime={null}
            factAnswer={factAnswer}
            detailHref={detailHref}
          />
        ),
      },
    ]);
    return renderToStaticMarkup(
      <I18nextProvider i18n={jaTestInstance()}>
        <Stub initialEntries={["/"]} />
      </I18nextProvider>,
    );
  }

  it("shows title, source, reason and three actions with an encoded direct link", () => {
    const markup = renderFact(factDecision, {
      sourceNames: {
        "33333333-3333-4333-8333-333333333333": {
          title: "Founding Engineer",
          companyName: "Acme Ltd.",
        },
      },
    });
    expect(markup).toContain('data-testid="decision-card-fact-proficiency:typescript"');
    // The kind chip reads the catalog label (the literal lives only there).
    expect(markup).toContain('data-testid="decision-kind-chip"');
    expect(markup).toContain("TypeScriptの習熟度が書かれていません");
    expect(markup).toContain('data-testid="decision-card-fact-proficiency:typescript-source"');
    expect(markup).toContain("matchwireが読んだ求人「Founding Engineer」ほか1本");
    expect(markup).toContain('data-testid="decision-card-fact-proficiency:typescript-reason"');
    // The three hands: a deep link for the structured section, none, later — none amber.
    expect(markup).toContain('data-testid="decision-card-fact-proficiency:typescript-yes"');
    expect(markup).toContain('href="/profile?focus=proficiency"');
    expect(markup).toContain('data-testid="decision-card-fact-proficiency:typescript-no"');
    expect(markup).toContain('data-testid="decision-card-fact-proficiency:typescript-later"');
    expect(markup).not.toContain("border-amber");
    // No counterpart: the empty-name subject prints nothing where a company would.
    expect(markup).not.toContain("decision-agreed-terms");
    // The seat door: the standalone page, ref encoded.
    expect(markup).toContain(
      hrefAttr(candidateDecisionDetailHref("fact", "proficiency:typescript")),
    );
    expect(markup).toContain('href="/decisions/fact/proficiency%3Atypescript"');
    expect(markup).toContain('data-testid="decision-detail-link"');
  });

  it("offers inline entry for basics or a draft link while retaining Later", () => {
    const inline = renderFact(questionDecision, { hasWorkEntry: true });
    const ref = "basics";
    expect(inline).toContain(`data-testid="decision-card-fact-${ref}-yes-inline"`);
    expect(inline).not.toContain(`data-testid="decision-card-fact-${ref}-yes"`);
    expect(inline).not.toContain(`data-testid="decision-card-fact-${ref}-open-draft"`);
    const drafted = renderFact(questionDecision, { hasWorkEntry: true, hasSummaryDraft: true });
    expect(drafted).toMatch(
      new RegExp(`data-testid="decision-card-fact-${ref}-open-draft"[^>]*href="/profile"`),
    );
    expect(drafted).toContain("下書きを見る");
    // The draft door wears the same bordered link face, and its coarse box (D-277).
    expect(classesByTestId(drafted, `decision-card-fact-${ref}-open-draft`)).toEqual(
      expect.arrayContaining(["coarse-hit-target", "no-underline"]),
    );
    expect(drafted).not.toContain(`data-testid="decision-card-fact-${ref}-yes-inline"`);
    expect(drafted).toContain(`data-testid="decision-card-fact-${ref}-later"`);
    // A standing draft never touches a non-basics ask: the work question keeps its inline path.
    const workQuestion: CandidateFactDecision = {
      ...questionDecision,
      suggestion: { ...questionDecision.suggestion, target: { sectionId: "work" } },
    };
    const work = renderFact(workQuestion, { hasWorkEntry: true, hasSummaryDraft: true });
    expect(work).toContain(`data-testid="decision-card-fact-${ref}-yes-inline"`);
    expect(work).not.toContain(`data-testid="decision-card-fact-${ref}-open-draft"`);
  });

  it("identifies who asked what, the missing fact and the dated chat source for company questions", () => {
    const named = renderFact(questionDecision, {
      sourceNames: { "22222222-2222-4222-8222-222222222222": { companyName: "Example Corp" } },
    });
    expect(named).toContain("Example Corpからのメッセージで自己紹介を聞かれています");
    expect(named).toContain("プロフィールに自己紹介が書かれていません。");
    expect(named).toMatch(/出所: [^<]* チャットのメッセージ</);
    // The company is named once: the title says it, the source line does not repeat it.
    expect(named.match(/Example Corp/g)).toHaveLength(1);
  });

  it("replaces actions with a single negative response or a badge and profile link after addition", () => {
    const none = renderFact(factDecision, { outcome: { kind: "none" } });
    expect(none).toContain('data-testid="decision-card-fact-proficiency:typescript-none"');
    expect(none).toContain("「ない」と記録しました");
    expect(none).not.toContain('data-testid="decision-card-fact-proficiency:typescript-no"');
    const added = renderFact(questionDecision, { outcome: { kind: "added", section: "basics" } });
    const ref = "basics";
    expect(added).toContain(`data-testid="decision-card-fact-${ref}-added"`);
    expect(added).toContain(`data-testid="decision-card-fact-${ref}-view"`);
  });

  it("omits the link for null detailHref and falls back to a generic source for unresolved names", () => {
    const markup = renderFact(factDecision, undefined, null);
    expect(markup).not.toContain('data-testid="decision-detail-link"');
    expect(markup).toContain("matchwireが求人を読んだとき");
  });
});

describe("matched job cards", () => {
  const matchDecision: CandidateMatchDecision = {
    kind: "match",
    ref: "77777777-7777-4777-8777-777777777777",
    waitingSince: INSTANT,
    subject: { companyName: "Aoba Instruments Ltd.", jobTitle: "SRE" },
    jobId: "77777777-7777-4777-8777-777777777777",
    organizationId: "88888888-8888-4888-8888-888888888888",
    origin: "round" as const,
    proposal: null,
    round: 1,
    position: 0,
    facts: { title: "SRE", summary: null, published: true },
    fit: { salary: "fit", workstyle: "none", occupation: "none", location: "none" },
    draft: null,
    cardId: "5c3a7d1e-2b4f-4a6c-8d9e-0f1a2b3c4d5e",
    saved: false,
  };

  it("reserves amber for expressing interest and leaves decline, box and star actions neutral", () => {
    const markup = render(null, matchDecision);
    const interest =
      /<button[^>]*data-testid="decision-match-interest"[^>]*>/.exec(markup)?.[0] ?? "";
    expect(interest).toContain("border-amber");
    const pass = /<button[^>]*data-testid="decision-match-pass"[^>]*>/.exec(markup)?.[0] ?? "";
    expect(pass).not.toContain("border-amber");
    const pill =
      new RegExp(
        `<button[^>]*data-testid="decision-card-match-${matchDecision.jobId}-polish"[^>]*>`,
      ).exec(markup)?.[0] ?? "";
    expect(pill).toContain("data-mode=");
    expect(pill).not.toContain("border-amber");
    const star =
      new RegExp(
        `<button[^>]*data-testid="decision-card-match-${matchDecision.jobId}-star"[^>]*>`,
      ).exec(markup)?.[0] ?? "";
    expect(star).not.toContain("amber");
    // No generic action row doubles the hands: exactly one door, after the hands.
    expect(markup.match(/data-testid="decision-detail-link"/g)).toHaveLength(1);
    // The job name and the door each stand alone on the card: the standalone box (D-212).
    for (const testId of ["decision-match-job-link", "decision-detail-link"]) {
      expect(classesByTestId(markup, testId), testId).toEqual(
        expect.arrayContaining([...STANDALONE_LINK_BOX, "text-meta"]),
      );
    }
  });

  it("uses the job page by default, the provided detailHref for a panel or no link for null", () => {
    const renderWith = (detailHref?: string | null): string => {
      const Stub = createRoutesStub([
        {
          path: "/",
          Component: () => (
            <DecisionCard
              decision={matchDecision}
              availabilitySlots={[]}
              timeZone={null}
              leadTime={null}
              {...(detailHref !== undefined && { detailHref })}
            />
          ),
        },
      ]);
      return renderToStaticMarkup(
        <I18nextProvider i18n={jaTestInstance()}>
          <Stub initialEntries={["/"]} />
        </I18nextProvider>,
      );
    };
    const door = (markup: string) =>
      /<a[^>]*data-testid="decision-detail-link"[^>]*>/.exec(markup)?.[0];
    expect(door(renderWith())).toContain(`href="/search/${matchDecision.jobId}"`);
    const panelDoor = `/?panel=match:${matchDecision.jobId}`;
    const redirected = renderWith(panelDoor);
    expect(door(redirected)).toContain(hrefAttr(panelDoor));
    expect(redirected.indexOf('data-testid="decision-match-pass"')).toBeLessThan(
      redirected.indexOf('data-testid="decision-detail-link"'),
    );
    const doorless = renderWith(null);
    expect(door(doorless)).toBeUndefined();
    // The hands and the job name's own link stay: only the door is removed.
    expect(doorless).toContain('data-testid="decision-match-interest"');
    expect(doorless).toContain('data-testid="decision-match-job-link"');
  });
});

describe("name disclosure on matched job cards (D-130)", () => {
  const JOB = "77777777-7777-4777-8777-777777777777";
  const matchDecision: CandidateMatchDecision = {
    kind: "match",
    ref: JOB,
    waitingSince: INSTANT,
    subject: { companyName: "Aoba Instruments Ltd.", jobTitle: "SRE" },
    jobId: JOB,
    organizationId: "88888888-8888-4888-8888-888888888888",
    origin: "round",
    proposal: null,
    round: 1,
    position: 0,
    facts: { title: "SRE", summary: null, published: true },
    fit: { salary: "fit", workstyle: "none", occupation: "none", location: "none" },
    draft: null,
    cardId: "5c3a7d1e-2b4f-4a6c-8d9e-0f1a2b3c4d5e",
    saved: false,
  };
  const proposed: CandidateMatchDecision = {
    ...matchDecision,
    origin: "proposal",
    proposal: { offeredAt: INSTANT },
    round: null,
    position: null,
  };
  const LINE_TEST_ID = `data-testid="decision-card-match-${JOB}-mutual-opens"`;
  const LINE = "両想いになったら氏名が開示されます。";

  function renderMatch(decision: CandidateMatchDecision, mutualOpensName?: boolean): string {
    const Stub = createRoutesStub([
      {
        path: "/",
        Component: () => (
          <DecisionCard
            decision={decision}
            availabilitySlots={[]}
            timeZone={null}
            leadTime={null}
            {...(mutualOpensName !== undefined && { mutualOpensName })}
          />
        ),
      },
    ]);
    return renderToStaticMarkup(
      <I18nextProvider i18n={jaTestInstance()}>
        <Stub initialEntries={["/"]} />
      </I18nextProvider>,
    );
  }

  it("mutualOpensName: true — the line stands right after the hands, in the job page's wording and face (AC1)", () => {
    const markup = renderMatch(matchDecision, true);
    const line = new RegExp(`<p[^>]*${LINE_TEST_ID.replace(/"/g, '\\"')}[^>]*>`).exec(markup)?.[0];
    expect(markup).toContain(LINE_TEST_ID);
    expect(markup).toContain(LINE);
    expect(line).toContain("text-fg-faint");
    expect(line).toContain("text-sub");
    // Position: after the hands row (interest, pass, door), before the card's action zone.
    const handsAt = markup.indexOf('data-testid="decision-match-pass"');
    const doorAt = markup.indexOf('data-testid="decision-detail-link"');
    const lineAt = markup.indexOf(LINE_TEST_ID);
    expect(handsAt).toBeGreaterThan(-1);
    expect(lineAt).toBeGreaterThan(doorAt);
    expect(doorAt).toBeGreaterThan(handsAt);
    // The one line, once.
    expect(markup.match(/mutual-opens/g)).toHaveLength(1);
  });

  it("the proposal chip changes nothing: a proposed job's card names it the same way (AC1)", () => {
    const markup = renderMatch(proposed, true);
    expect(markup).toContain(`data-testid="decision-card-match-${JOB}-proposal"`);
    expect(markup).toContain(LINE_TEST_ID);
    expect(markup).toContain(LINE);
  });

  it("mutualOpensName: false, or no prop — nothing is said (AC2)", () => {
    for (const markup of [
      renderMatch(matchDecision, false),
      renderMatch(matchDecision),
      renderMatch(proposed, false),
      renderMatch(proposed),
    ]) {
      expect(markup).not.toContain("mutual-opens");
      expect(markup).not.toContain(LINE);
      // The rest of the face stands as before; the box carries no note under it (D-144).
      expect(markup).not.toContain("この一言は、両想いの前に会社が読みます。");
      expect(markup).toContain('data-testid="decision-match-interest"');
    }
  });
});
