import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import type { PrivacyLedgerEntry } from "../privacy-ledger.server";
import type { Route } from "./+types/privacy-history";
import PrivacyHistoryPage from "./privacy-history";

type LoaderData = Route.ComponentProps["loaderData"];

const ledgerOf = (
  entries: PrivacyLedgerEntry[],
  total = entries.length,
  page = 1,
): LoaderData["ledger"] => ({
  entries,
  total,
  page,
  pageCount: Math.max(1, Math.ceil(total / 50)),
});

// 2026-08-01T10:00:00Z = 2026-08-01 19:00 JST.
const INSTANT = "2026-08-01T10:00:00.000Z";

const BASE: LoaderData = {
  metaTitle: "Record — matchwire",
  sharedCompanies: [
    {
      organizationId: "org-1",
      organizationName: "Company A",
      nameShared: true,
      contacts: ["email"],
      materials: [{ materialId: "m1", label: "Resume.pdf" }],
      candidacies: [{ candidacyId: "c1", jobTitle: "Sign maker" }],
      shareEnds: null,
    },
  ],
  identityPolicy: "on_match",
  emailPolicy: "on_scheduling",
  phonePolicy: "on_scheduling",
  phoneRowVisible: false,
  autoSharedMaterials: [{ materialId: "m1", label: "Resume.pdf", policy: "on_interview_passed" }],
  ledger: ledgerOf(
    Array.from({ length: 5 }, (_, index) => ({
      type: "consent" as const,
      entry: {
        id: `h${index}`,
        organizationName: `Company ${index}`,
        kind: "granted" as const,
        level: "anonymous" as const,
        grantTrigger: null,
        endTrigger: null,
        occurredAt: `2026-08-0${index + 1}T10:00:00.000Z`,
      },
    })),
  ),
  timeZone: null,
};

function render(overrides: Partial<LoaderData> = {}): string {
  const loaderData: LoaderData = { ...BASE, ...overrides };
  const Stub = createRoutesStub([
    {
      path: "/privacy/history",
      Component: () => (
        <PrivacyHistoryPage {...({ loaderData } as unknown as Route.ComponentProps)} />
      ),
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/privacy/history"]} />
    </I18nextProvider>,
  );
}

describe("full history page", () => {
  it("shows the history title, privacy breadcrumb and full ledger beyond the three rail entries", () => {
    const markup = render();
    expect(markup).toContain(">記録</h1>");
    const crumb = markup.split('data-testid="privacy-history-crumb"')[0]?.split("<a").pop() ?? "";
    expect(crumb).toContain('href="/privacy"');
    expect(markup).toContain("プライバシー");
    expect(markup.match(/data-testid="consent-history-item"/g)).toHaveLength(5);
    expect(markup.match(/<main/g)).toHaveLength(1);
  });

  it("lists automatic sharing and compact company names with chips and no links in the rail", () => {
    const markup = render();
    expect(markup).toContain('data-testid="privacy-rail-auto-shared"');
    const companies = markup.split('data-testid="privacy-rail-companies"')[1] ?? "";
    expect(companies).toContain("Company A");
    expect(companies).toContain("氏名");
    expect(companies).toContain("メールアドレスの閲覧権限");
    expect(companies).toContain("Resume.pdf");
    // Slim = facts only: no candidacy links, no withdraw verb.
    expect(companies).not.toContain("/applications/");
    expect(companies).not.toContain("非公開に戻す");
  });

  it("shows pagination and the current page below the ledger only for multiple pages", () => {
    const rows = BASE.ledger.entries;
    const paged = render({ ledger: ledgerOf(rows, 51, 2) });
    const body = paged.split('data-testid="privacy-history-list"')[1] ?? "";
    expect(body).toContain('aria-label="ページ送り"');
    expect(body).toContain('href="/privacy/history?page=1"');
    // The current page is marked, not linked away from.
    expect(body).toContain('aria-current="page"');
    expect(body.match(/<a[^>]*aria-current="page"[^>]*>/)?.[0] ?? "").toContain(
      'href="/privacy/history?page=2"',
    );
    // No count heading rides the body — the door on /privacy says the number.
    expect(paged.split("<main")[1]?.split("<h1")[1]?.split("</h1>")[0] ?? "").not.toContain("51");
    const single = render({ ledger: ledgerOf(rows, 5) });
    expect(single).not.toContain('aria-label="ページ送り"');
  });

  it("shows ranges above the ledger for 1–3 of 3 and 51–100 of 120", () => {
    const three = render({ ledger: ledgerOf(BASE.ledger.entries.slice(0, 3), 3) });
    expect(three).toContain('data-testid="pagination-range"');
    expect(three).toContain("3件中1〜3件");
    expect(three.indexOf('data-testid="pagination-range"')).toBeLessThan(
      three.indexOf('data-testid="privacy-history-list"'),
    );
    expect(three).not.toContain('aria-label="ページ送り"');
    expect(three.split("<main")[1]?.split("<h1")[1]?.split("</h1>")[0] ?? "").not.toContain("3");
    const fifty: PrivacyLedgerEntry[] = Array.from({ length: 50 }, (_, index) => ({
      type: "consent" as const,
      entry: {
        id: `h-page2-${index}`,
        organizationName: `Company ${index}`,
        kind: "granted" as const,
        level: "anonymous" as const,
        grantTrigger: null,
        endTrigger: null,
        occurredAt: INSTANT,
      },
    }));
    const second = render({ ledger: ledgerOf(fifty, 120, 2) });
    expect(second).toContain("120件中51〜100件");
    expect(second).toContain('aria-label="ページ送り"');
    const empty = render({ ledger: ledgerOf([]) });
    expect(empty).not.toContain('data-testid="pagination-range"');
  });

  it("shows an EmptyState with one fact and one promise for zero entries", () => {
    const markup = render({ ledger: ledgerOf([]) });
    const empty = markup.split('data-testid="privacy-history-empty"')[1] ?? "";
    expect(empty).toContain("まだ同意はありません");
    expect(markup).not.toContain('data-testid="privacy-history-list"');
  });
});

describe("row wording quotes companies, leaves material names bare and states one fact per sentence", () => {
  const rows = (markup: string) =>
    (markup.split('data-testid="privacy-history-list"')[1] ?? "")
      .split("</ul>")[0]!
      .split("<li")
      .slice(1)
      .map((li) => li.split(">").slice(1).join(">").split("</li>")[0] ?? "");

  it("name sharing covers four triggers, missing reasons, legacy anonymity and manual stops, and expiry", () => {
    const consent = (
      id: string,
      overrides: Partial<Extract<PrivacyLedgerEntry, { type: "consent" }>["entry"]>,
    ) => ({
      type: "consent" as const,
      entry: {
        id,
        organizationName: "Company A",
        kind: "granted" as const,
        level: "full" as const,
        grantTrigger: null,
        endTrigger: null,
        occurredAt: INSTANT,
        ...overrides,
      },
    });
    const markup = render({
      timeZone: "Asia/Tokyo",
      ledger: ledgerOf([
        consent("c1", { grantTrigger: "application" }),
        consent("c2", { grantTrigger: "mutual_interest" }),
        consent("c3", { grantTrigger: "scheduling" }),
        consent("c4", { grantTrigger: "interview_passed" }),
        consent("c5", {}),
        consent("c6", { level: "anonymous" }),
        consent("c7", { kind: "withdrawn", level: null }),
        consent("c8", { kind: "withdrawn", level: null, endTrigger: "engagement_ended" }),
      ]),
    });
    expect(rows(markup)).toEqual([
      "2026/08/01 19:00応募により「Company A」に氏名を共有",
      "2026/08/01 19:00両想いの成立で「Company A」に氏名を共有",
      "2026/08/01 19:00日程調整の開始で「Company A」に氏名を共有",
      "2026/08/01 19:00面接通過により「Company A」に氏名を共有",
      "2026/08/01 19:00「Company A」に氏名を共有",
      // Regression pins: the retired verbs keep their old shape.
      "2026/08/01 19:00・Company A: 公開を許可（匿名で公開）",
      "2026/08/01 19:00・Company A: 公開を停止",
      "2026/08/01 19:00チャットが閉じ、「Company A」への氏名・資料の共有が終了",
    ]);
  });

  it("materials cover reasons, request responses, missing reasons, stops, release, views, downloads and deletion", () => {
    const material = (
      id: string,
      overrides: Partial<Extract<PrivacyLedgerEntry, { type: "material" }>["entry"]>,
    ) => ({
      type: "material" as const,
      entry: {
        id,
        verb: "company_granted" as const,
        organizationName: "Company A",
        materialLabel: "Resume.pdf",
        grantTrigger: null,
        occurredAt: INSTANT,
        ...overrides,
      },
    });
    const markup = render({
      timeZone: "Asia/Tokyo",
      ledger: ledgerOf([
        material("m1", { grantTrigger: "interview_passed" }),
        material("m2", { grantTrigger: "request" }),
        material("m3", {}),
        material("m4", { verb: "company_withdrawn" }),
        material("m5", { verb: "opened" }),
        material("m6", { verb: "viewed" }),
        material("m7", { verb: "downloaded", materialLabel: null }),
      ]),
    });
    expect(rows(markup)).toEqual([
      "2026/08/01 19:00面接通過により「Company A」にResume.pdfを共有",
      "2026/08/01 19:00共有リクエストに応じて「Company A」にResume.pdfを共有",
      "2026/08/01 19:00「Company A」にResume.pdfを共有",
      "2026/08/01 19:00「Company A」へのResume.pdfの共有を停止",
      "2026/08/01 19:00「Company A」にResume.pdfが開放",
      "2026/08/01 19:00「Company A」がResume.pdfを閲覧",
      "2026/08/01 19:00「Company A」が削除済みの資料をダウンロード",
    ]);
    expect(markup.match(/data-testid="material-history-item"/g)).toHaveLength(7);
  });

  it("preserves user wording for directives and quotes only company names across six request messages and contact rows", () => {
    const request = (
      id: string,
      verb: Extract<PrivacyLedgerEntry, { type: "request" }>["entry"]["verb"],
    ) => ({
      type: "request" as const,
      entry: {
        id,
        verb,
        kind: "resume" as const,
        detail: null,
        organizationName: "Company A",
        jobId: "job-1",
        agreementId: null,
        jobTitle: "Sign maker",
        occurredAt: INSTANT,
      },
    });
    const markup = render({
      timeZone: "Asia/Tokyo",
      ledger: ledgerOf([
        {
          type: "refusal",
          entry: { id: "r1", companyName: "Unregistered Trading", occurredAt: INSTANT },
        },
        {
          type: "contact",
          entry: {
            id: "s1",
            organizationName: "Company A",
            subject: "phone",
            grantTrigger: "request",
            occurredAt: INSTANT,
          },
        },
        request("q1:filed", "requested_adhoc"),
        request("q2:filed", "requested_declared"),
        request("q3:filed", "requested_offer"),
        request("q4:filed", "requested_interview"),
        request("q6:filed", "requested_company_stage"),
        request("q1:resolved", "declined"),
        request("q5:resolved", "auto_answered"),
      ]),
    });
    // The kind label is the material-requests catalog's own word.
    const kind = jaTestInstance().t("materialRequests:materialKind.resume");
    expect(rows(markup)).toEqual([
      "2026/08/01 19:00「Unregistered Trading」をマッチングしない企業に指定",
      "2026/08/01 19:00共有リクエストに応じて「Company A」に電話番号の閲覧権限を共有",
      `2026/08/01 19:00「Company A」が「Sign maker」で${kind}の共有をリクエストしました`,
      `2026/08/01 19:00「Sign maker」(Company A)で提出を求めているため、${kind}の共有がリクエストされました`,
      `2026/08/01 19:00「Sign maker」(Company A)の内定に伴い${kind}の共有がリクエストされました`,
      `2026/08/01 19:00「Sign maker」(Company A)の面談確定に伴い${kind}の共有がリクエストされました`,
      `2026/08/01 19:00「Sign maker」(Company A)で、企業が決めた選考の段階に達したため${kind}の共有がリクエストされました`,
      `2026/08/01 19:00「Company A」の${kind}の共有リクエストを断りました`,
      `2026/08/01 19:00「Company A」の${kind}の共有リクエストに、すでに共有中のため自動で応じました`,
    ]);
    expect(markup).toContain('data-testid="refusal-history-item"');
    // The value never rides (D-028) — the item does.
    expect(markup).not.toContain("+81");
  });

  it("uses agreed terms for a null jobTitle with agreementId and preserves the job request template and testid", () => {
    const markup = render({
      timeZone: "Asia/Tokyo",
      ledger: ledgerOf([
        {
          type: "request",
          entry: {
            id: "q9:filed",
            verb: "requested_offer",
            kind: "resume",
            detail: null,
            organizationName: "Company A",
            jobId: null,
            agreementId: "agreement-1",
            jobTitle: null,
            occurredAt: INSTANT,
          },
        },
      ]),
    });
    const kind = jaTestInstance().t("materialRequests:materialKind.resume");
    const topic = jaTestInstance().t("messages:thread.topicAgreedTerms");
    expect(topic).toBe("合意した条件");
    expect(rows(markup)).toEqual([
      `2026/08/01 19:00「${topic}」(Company A)の内定に伴い${kind}の共有がリクエストされました`,
    ]);
    expect(markup.match(/data-testid="request-history-item"/g)).toHaveLength(1);
  });
});

/** The opening tag of the element carrying `testid`, attributes included. */
function openingTagOf(markup: string, testid: string): string {
  const at = markup.indexOf(`data-testid="${testid}"`);
  expect(at, testid).toBeGreaterThan(-1);
  return markup.slice(markup.lastIndexOf("<", at), markup.indexOf(">", at) + 1);
}

describe("history rows wrap within their bounds", () => {
  it("applies wrap-anywhere to all five li types for unbroken material, company and job names", () => {
    const markup = render({
      timeZone: "Asia/Tokyo",
      ledger: ledgerOf([
        {
          type: "consent",
          entry: {
            id: "c1",
            organizationName: "Company A",
            kind: "granted",
            level: "full",
            grantTrigger: null,
            endTrigger: null,
            occurredAt: INSTANT,
          },
        },
        {
          type: "material",
          entry: {
            id: "m1",
            verb: "company_granted",
            organizationName: "Company A",
            materialLabel: "resume_2026_final_submission_version3_for_matchwire_agent.pdf",
            grantTrigger: null,
            occurredAt: INSTANT,
          },
        },
        {
          type: "request",
          entry: {
            id: "q1:filed",
            verb: "requested_adhoc",
            kind: "resume",
            detail: null,
            organizationName: "Company A",
            jobId: "job-1",
            agreementId: null,
            jobTitle: "Sign maker",
            occurredAt: INSTANT,
          },
        },
        {
          type: "contact",
          entry: {
            id: "s1",
            organizationName: "Company A",
            subject: "email",
            grantTrigger: "request",
            occurredAt: INSTANT,
          },
        },
        {
          type: "refusal",
          entry: { id: "r1", companyName: "Unregistered Trading", occurredAt: INSTANT },
        },
      ]),
    });
    const rows = [...markup.matchAll(/<li class="([^"]*)" data-testid="(\w+)-history-item"/g)];
    expect(rows.map((row) => row[2]).sort()).toEqual([
      "consent",
      "contact",
      "material",
      "refusal",
      "request",
    ]);
    for (const row of rows) expect(row[1]?.split(" ")).toContain("wrap-anywhere");
  });
});

describe("inline progress container (D-242)", () => {
  it("wraps range, ledger and pager in one idle non-relative privacy-history-lens with aria-busy=false, no tab-pending and an external rail", () => {
    const markup = render({ ledger: ledgerOf(BASE.ledger.entries, 51, 2) });
    expect(markup.match(/data-testid="privacy-history-lens"/g)).toHaveLength(1);
    const lensTag = openingTagOf(markup, "privacy-history-lens");
    expect(lensTag).toContain('aria-busy="false"');
    expect(lensTag).not.toMatch(/\brelative\b/);
    const lensAt = markup.indexOf('data-testid="privacy-history-lens"');
    const sectionEnd = markup.indexOf("</section>", lensAt);
    const inside = markup.slice(lensAt, sectionEnd);
    expect(inside).toContain('data-testid="pagination-range"');
    expect(inside).toContain('data-testid="privacy-history-list"');
    expect(inside).toContain('aria-label="ページ送り"');
    // The rail states the present and is not part of the wait.
    expect(markup.indexOf('data-testid="privacy-rail-auto-shared"')).toBeGreaterThan(sectionEnd);
    expect(markup).not.toContain('data-testid="tab-pending"');
    // The pager's links carry neither `aria-busy` nor `disabled`; the nav itself is not busy.
    const nav = inside.slice(inside.indexOf("<nav"), inside.indexOf("</nav>"));
    expect(nav.slice(0, nav.indexOf(">"))).not.toContain("aria-busy");
    for (const anchor of nav.match(/<a [^>]*>/g) ?? []) {
      expect(anchor).not.toContain("aria-busy");
      expect(anchor).not.toContain("disabled");
    }
    expect(nav.match(/<a [^>]*>/g)?.length).toBeGreaterThan(0);
  });

  it("renders the empty state inside the same container with aria-busy=false", () => {
    const markup = render({ ledger: ledgerOf([], 0, 1) });
    expect(markup.match(/data-testid="privacy-history-lens"/g)).toHaveLength(1);
    expect(openingTagOf(markup, "privacy-history-lens")).toContain('aria-busy="false"');
    const lensAt = markup.indexOf('data-testid="privacy-history-lens"');
    const sectionEnd = markup.indexOf("</section>", lensAt);
    expect(markup.slice(lensAt, sectionEnd)).toContain('data-testid="privacy-history-empty"');
    expect(markup).not.toContain('data-testid="tab-pending"');
  });
});
