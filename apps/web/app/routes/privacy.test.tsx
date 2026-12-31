import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { AMBER_BUTTON_CLASSES } from "../components/ui/button";
import { jaTestInstance } from "../i18n/test-instance";
import { classesByTestId, STANDALONE_LINK_BOX } from "../testing/tag-classes";
import type { PrivacyLedgerEntry } from "../privacy-ledger.server";
import type { Route } from "./+types/privacy";
import { SharedCompaniesSlimList } from "../components/settings/shared-companies-section";
import PrivacyPanel from "./privacy";

// The summary must reflect the same policies as the editable rows.
type LoaderData = Route.ComponentProps["loaderData"];

const EMPTY: LoaderData = {
  metaTitle: "Privacy — matchwire",
  sharedCompanies: [],
  identityPolicy: "on_match",
  emailPolicy: "on_scheduling",
  phonePolicy: "on_scheduling",
  phoneRowVisible: false,
  materialsSummary: [],
  autoSharedMaterials: [],
  ledger: { entries: [], total: 0, page: 1, pageCount: 1 },
  refusals: [],
  derivedRefusals: [],
  timeZone: null,
};

const POPULATED: LoaderData = {
  ...EMPTY,
  sharedCompanies: [
    {
      organizationId: "org-1",
      organizationName: "Company A",
      nameShared: true,
      contacts: ["email"],
      materials: [{ materialId: "m1", label: "Resume.pdf" }],
      candidacies: [
        { candidacyId: "c1", jobTitle: "Sign maker" },
        { candidacyId: "c2", jobTitle: "Assembly Engineer" },
      ],
      shareEnds: null,
    },
    {
      organizationId: "org-4",
      organizationName: "Company D",
      nameShared: true,
      contacts: [],
      materials: [],
      candidacies: [],
      shareEnds: null,
    },
  ],
  materialsSummary: [
    {
      materialId: "m1",
      label: "Resume.pdf",
      kind: "file_document",
      policy: "on_interview_passed",
      openOrganizationCount: 1,
      openOrganizations: [{ organizationId: "org-1", organizationName: "Company A" }],
      thumbnailUrl: "https://store.example.com/thumb-m1.jpg?sig=abc",
      hasFile: true,
    },
    {
      // A pasted text: no stored original, so no preview and no download.
      materialId: "m2",
      label: "Portfolio",
      kind: "pasted_text",
      policy: "private",
      openOrganizationCount: 0,
      openOrganizations: [],
      thumbnailUrl: null,
      hasFile: false,
    },
  ],
  autoSharedMaterials: [
    { materialId: "m1", label: "Resume.pdf", policy: "on_interview_passed" },
    { materialId: "m2", label: "Portfolio", policy: "private" },
  ],
  refusals: [
    // A pick whose live official name still reads as the person's words.
    { id: "ref-3", companyName: "Company C", officialName: "Company C" },
    // A bound row whose org has since RENAMED — the quiet annotation case.
    { id: "ref-5", companyName: "Company E", officialName: "E Ltd." },
    // A name-only row: nothing to annotate.
    { id: "ref-6", companyName: "Unregistered Trading", officialName: null },
  ],
};

// 2026-08-01T10:00:00Z = 2026-08-01 19:00 JST.
const INSTANT = "2026-08-01T10:00:00.000Z";

/** The loader's served page: the rail's slice plus the total the door says. */
const ledgerOf = (entries: PrivacyLedgerEntry[], total = entries.length): LoaderData["ledger"] => ({
  entries,
  total,
  page: 1,
  pageCount: Math.max(1, Math.ceil(total / 3)),
});

const consentEntry = (
  id: string,
  entry: Partial<Extract<PrivacyLedgerEntry, { type: "consent" }>["entry"]>,
): PrivacyLedgerEntry => ({
  type: "consent",
  entry: {
    id,
    organizationName: "Company A",
    kind: "granted",
    level: "anonymous",
    grantTrigger: null,
    endTrigger: null,
    occurredAt: INSTANT,
    ...entry,
  },
});

const HISTORY = ledgerOf([consentEntry("h1", {})]);

function render(
  overrides: Partial<LoaderData> = {},
  actionData?: Route.ComponentProps["actionData"],
): string {
  const loaderData: LoaderData = { ...EMPTY, ...overrides };
  const Stub = createRoutesStub([
    {
      path: "/privacy",
      Component: () => (
        <PrivacyPanel {...({ loaderData, actionData } as unknown as Route.ComponentProps)} />
      ),
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/privacy"]} />
    </I18nextProvider>,
  );
}

describe("three sections and a rail without opening actions (AC1/AC2)", () => {
  it("orders sections 1 through 3 with two rail cards, one main and a name row even without materials", () => {
    const markup = render();
    const order = [
      'data-testid="privacy-section-materials"',
      'data-testid="privacy-section-shared"',
      'data-testid="privacy-section-refusals"',
      'data-testid="privacy-rail-auto-shared"',
      'data-testid="privacy-rail-record"',
    ];
    const positions = order.map((needle) => markup.indexOf(needle));
    for (const position of positions) expect(position).toBeGreaterThan(-1);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    expect(markup.match(/<main/g)).toHaveLength(1);
    expect(markup).toContain('data-testid="privacy-identity-row"');
    expect(markup).not.toContain('data-testid="privacy-materials-shelf-link"');
    expect(markup).not.toContain('data-testid="privacy-material-');
  });

  it("uses the privacy page title without a PageHeader description", () => {
    const markup = render();
    expect(markup).toContain(">プライバシー</h1>");
    // The one-sentence description slot stays unrendered — the retired
    // privacy.sub has no successor.
    const headerBlock = markup.split("</h1>")[1]?.slice(0, 200) ?? "";
    expect(headerBlock).not.toContain("コントロール");
  });

  it("leaves export, deletion and security controls to the modal", () => {
    const markup = render();
    for (const section of ["export", "delete", "security"]) {
      expect(markup).not.toContain(`data-testid="privacy-section-${section}"`);
    }
    expect(markup).not.toContain('data-testid="privacy-export-link"');
    expect(markup).not.toContain('data-testid="delete-start"');
    expect(markup).not.toContain('data-testid="security-password-current"');
  });
});

/** One material row's markup (its `<li>`), or "" when the row is absent. */
function materialRow(markup: string, materialId: string): string {
  return markup.split(`data-testid="privacy-material-${materialId}"`)[1]?.split("</li>")[0] ?? "";
}

describe("automatic sharing settings in section 1 (AC4)", () => {
  it("orders native material options from closed to earliest release with only the current policy selected and hidden action and material ID (R1)", () => {
    const markup = render({ materialsSummary: POPULATED.materialsSummary });
    const section = markup.split('data-testid="privacy-section-materials"')[1] ?? "";
    expect(section).toContain("自動共有の設定");
    const row = materialRow(markup, "m1");
    expect(row).toContain("Resume.pdf");
    expect(row.match(/<select/g)).toHaveLength(1);
    expect(row).toContain('name="policy"');
    expect(row).toContain('name="_action" value="set-material-policy"');
    expect(row).toContain('name="sourceId" value="m1"');
    const order = ["private", "on_interview_passed", "on_scheduling", "on_match"];
    const positions = order.map((stage) => row.indexOf(`<option value="${stage}"`));
    for (const position of positions) expect(position).toBeGreaterThan(-1);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    expect(row).toContain('<option value="on_interview_passed" selected="">面接通過後</option>');
    expect(row.match(/selected=""/g)).toHaveLength(1);
    // The stage names alone — the section title says the rest.
    expect(row).not.toContain("は求めに自動で応じる");
    expect(row).toContain('aria-label="Resume.pdfの自動共有の設定"');
  });

  it("includes a noscript submit button in the same form (R1)", () => {
    const row = materialRow(render(POPULATED), "m1");
    const noscript = row.split("<noscript>")[1]?.split("</noscript>")[0] ?? "";
    expect(noscript).toContain('type="submit"');
    expect(noscript).toContain("変更する");
  });

  it("omits recipient chips, introductory copy and shelf links", () => {
    const markup = render(POPULATED);
    const section = markup.split('data-testid="privacy-section-materials"')[1] ?? "";
    expect(section).not.toContain('data-testid="privacy-materials-shelf-link"');
    expect(section).not.toContain("privacy-material-open-count-");
    expect(section).not.toContain("開放先");
    expect(section).not.toContain("資料棚");
    expect(section).not.toContain("設定の変更は資料棚で行います");
  });

  it("uses the material name as a closed Disclosure trigger with the shelf card preview layout for originals (R3)", () => {
    const row = materialRow(render(POPULATED), "m1");
    const toggle =
      row.split('data-testid="privacy-material-preview-toggle-m1"')[0]?.split("<button").pop() ??
      "";
    expect(toggle).toContain('aria-expanded="false"');
    expect(toggle).toContain('type="button"');
    // The preview sits in the row's DOM closed (details parity): the visual
    // opens the original out of the tab order, the download is underlined.
    const contentTag =
      row.split('data-testid="privacy-material-preview-m1"')[0]?.split("<div").pop() ?? "";
    expect(contentTag).toContain('data-state="closed"');
    const preview = row.split('data-testid="privacy-material-preview-m1"')[1] ?? "";
    const open =
      preview.split('data-testid="privacy-material-open-m1"')[0]?.split("<a").pop() ?? "";
    expect(open).toContain('href="/profile/materials/m1/file"');
    expect(open).toContain('target="_blank"');
    expect(open).toContain('rel="noopener noreferrer"');
    expect(open).toContain('tabindex="-1"');
    // The thumbnail is hidden from assistive technology, so its link needs a name.
    expect(open).toContain('aria-label="Resume.pdf"');
    expect(preview).toContain('data-testid="material-thumbnail"');
    expect(preview).toContain('src="https://store.example.com/thumb-m1.jpg?sig=abc"');
    const download =
      preview.split('data-testid="privacy-material-download-m1"')[0]?.split("<a").pop() ?? "";
    expect(download).toContain('href="/profile/materials/m1/file?download=1"');
    expect(download).toContain("inline-link");
    // Alone under the preview: the standalone box (D-212).
    expect(classesByTestId(preview, "privacy-material-download-m1")).toEqual(
      expect.arrayContaining([...STANDALONE_LINK_BOX, "self-start", "text-meta"]),
    );
    expect(preview).toContain("ダウンロード");
    // The shelf's JSON Resume badge face never rides into the settings surface.
    expect(preview).not.toContain("material-json-face");
  });

  it("renders an icon without an image for originals without thumbnails (R3)", () => {
    const [first, second] = POPULATED.materialsSummary;
    if (first === undefined || second === undefined) throw new Error("fixture missing");
    const row = materialRow(
      render({ materialsSummary: [{ ...first, thumbnailUrl: null }, second] }),
      "m1",
    );
    const preview = row.split('data-testid="privacy-material-preview-m1"')[1] ?? "";
    expect(preview).toContain('data-testid="material-icon"');
    expect(preview).not.toContain("<img");
  });

  it("renders plain text without preview, download or trigger when the original is missing (R3)", () => {
    const row = materialRow(render(POPULATED), "m2");
    expect(row).toContain("Portfolio");
    expect(row).toContain('<option value="private" selected="">');
    expect(row).not.toContain("privacy-material-preview-toggle-m2");
    expect(row).not.toContain("privacy-material-preview-m2");
    expect(row).not.toContain("/profile/materials/m2/file");
    expect(row).not.toContain("ダウンロード");
    expect(row).not.toContain("aria-expanded");
  });

  /** One subject row's markup (its `<li>`), or "" when the row is absent. */
  function subjectRow(markup: string, subject: string): string {
    return markup.split(`data-testid="privacy-${subject}-row"`)[1]?.split("</li>")[0] ?? "";
  }

  it("orders native name options from closed to earliest release with only the current policy selected and hidden action and subject (D-113)", () => {
    const row = subjectRow(render({ identityPolicy: "on_scheduling" }), "identity");
    expect(row).toContain("氏名");
    expect(row.match(/<select/g)).toHaveLength(1);
    expect(row).toContain('name="policy"');
    expect(row).toContain('data-testid="privacy-identity-policy"');
    expect(row).toContain('name="_action" value="set-disclosure-policy"');
    expect(row).toContain('name="subject" value="identity"');
    const order = ["private", "on_interview_passed", "on_scheduling", "on_match"];
    const positions = order.map((stage) => row.indexOf(`<option value="${stage}"`));
    for (const position of positions) expect(position).toBeGreaterThan(-1);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    expect(row).toContain('<option value="on_scheduling" selected="">日程調整開始後</option>');
    expect(row.match(/selected=""/g)).toHaveLength(1);
    expect(row).toContain("自動で共有しない");
    expect(row).toContain("両想い後");
    expect(row).toContain('aria-label="氏名の自動共有の設定"');
    // No open-count chip on this row.
    expect(row).not.toContain("開放先");
  });

  it("omits aria-pressed chips and keeps the name submit button inside noscript (D-113)", () => {
    const row = subjectRow(render(), "identity");
    expect(row).not.toContain("aria-pressed");
    const outsideNoscript = row.replace(/<noscript>[\s\S]*?<\/noscript>/g, "");
    expect(outsideNoscript).not.toContain("<button");
    const noscript = row.split("<noscript>")[1]?.split("</noscript>")[0] ?? "";
    expect(noscript).toContain('type="submit"');
    expect(noscript).toContain("変更する");
  });

  it("always shows the email policy select without carrying the email value even with no materials (D-005, D-028)", () => {
    const row = subjectRow(render(), "email");
    expect(row).toContain("メールアドレス");
    expect(row.match(/<select/g)).toHaveLength(1);
    expect(row.split('data-testid="privacy-email-policy"')[0]).toContain(
      "設定を変えても許可は取り消せません",
    );
    expect(row).toContain('data-testid="privacy-email-policy"');
    expect(row).toContain('<option value="on_scheduling" selected="">');
    expect(row.match(/selected=""/g)).toHaveLength(1);
    expect(row).toContain('name="subject" value="email"');
    expect(row).toContain('aria-label="メールアドレスの自動共有の設定"');
    expect(row).not.toContain("aria-pressed");
    // No live value on the row (D-028): no @-bearing address anywhere.
    expect(row).not.toContain("@");
  });

  it("shows the phone row only for verified contact numbers (D-014)", () => {
    expect(render()).not.toContain('data-testid="privacy-phone-row"');
    const row = subjectRow(render({ phoneRowVisible: true, phonePolicy: "private" }), "phone");
    expect(row).toContain("電話番号");
    expect(row).toContain('data-testid="privacy-phone-policy"');
    expect(row).toContain('<option value="private" selected="">');
    expect(row.match(/selected=""/g)).toHaveLength(1);
    expect(row).toContain('name="subject" value="phone"');
    expect(row).not.toContain("aria-pressed");
    // No live value on the row (D-028): no digits of a number.
    expect(row).not.toMatch(/\+81|0\d{2,}/);
  });
});

describe("companies with shared data in section 2 (AC5-9)", () => {
  it("shows company, access and active application headers, a company count and name and material chips", () => {
    const markup = render(POPULATED);
    const section = markup.split('data-testid="privacy-section-shared"')[1] ?? "";
    expect(section).toContain("共有中の企業");
    const count = section.split('data-testid="shared-companies-count"')[1] ?? "";
    expect(count.slice(0, 30)).toContain("2社");
    for (const column of ["企業", "共有項目と閲覧権限", "現在の選考"]) {
      expect(section).toContain(column);
    }
    expect(section).toContain('data-testid="shared-name-chip-org-1"');
    expect(section).toContain('data-testid="shared-contact-chip-email-org-1"');
    expect(section).toContain("メールアドレス");
    expect(section).toContain('data-testid="shared-material-chip-m1"');
    expect(section).toContain("Resume.pdf");
  });

  it("splits content equally between two minmax(0,1fr) tracks without auto tracks", () => {
    const markup = render(POPULATED);
    const rows = markup.split('data-testid="shared-companies-rows"')[1]?.split(">")[0] ?? "";
    // Identity pin on the ONE inherited variable: an `auto` third track is
    // sized to the candidacy links' max-content and starves the info column
    // to zero width, so the links paint over the chips.
    expect(rows).toContain("--shared-row-cols:minmax(9rem,14rem) minmax(0,1fr) minmax(0,1fr)");
    expect(rows).not.toContain("auto");
  });

  it("uses @container width for @xl three-column layout, headings and right alignment", () => {
    const markup = render(POPULATED);
    expect(classesByTestId(markup, "shared-companies-rows")).toContain("@container");
    const row = classesByTestId(markup, "shared-company-org-1") ?? [];
    expect(row).toContain("grid-cols-1");
    expect(row).toContain("@xl:grid-cols-(--shared-row-cols)");
    // The container's own subtree: from its tag to the next section's.
    const rows =
      markup
        .split('data-testid="shared-companies-rows"')[1]
        ?.split('data-testid="privacy-section-refusals"')[0] ?? "";
    const tags = rows.match(/<[a-z][^>]*>/g) ?? [];
    expect(tags.length).toBeGreaterThan(0);
    const classesOf = (tag: string | undefined): string[] =>
      /class="([^"]*)"/.exec(tag ?? "")?.[1]?.split(/\s+/) ?? [];
    // The header row is the first element inside the container: hidden while
    // stacked, a grid on the same template once the container is 36rem wide.
    const header = classesOf(tags.find((tag) => tag.includes('aria-hidden="true"')));
    expect(header).toContain("hidden");
    expect(header).toContain("@xl:grid");
    expect(header).toContain("@xl:grid-cols-(--shared-row-cols)");
    // The third header cell and each row's candidacy cell end-align only in
    // the three-column shape.
    expect(tags.filter((tag) => classesOf(tag).includes("@xl:justify-self-end"))).toHaveLength(
      1 + POPULATED.sharedCompanies.length,
    );
    // No viewport variant is left anywhere in the rows — a breakpoint name
    // or a bracketed min/max width, bare or negated; `@xl` is the container's.
    const viewportVariant = /^(?:not-)?(?:(?:min-|max-)?(?:sm|md|lg|xl|2xl)|(?:min|max)-\[.*\])$/;
    for (const tag of tags) {
      expect(
        classesOf(tag).filter((name) =>
          name
            .split(":")
            .slice(0, -1)
            .some((variant) => viewportVariant.test(variant)),
        ),
      ).toEqual([]);
    }
  });

  // One row carrying all four kinds of chip: Name, both contact channels, a material.
  const ALL_CHIPS: LoaderData["sharedCompanies"] = [
    {
      organizationId: "org-9",
      organizationName: "Company I",
      nameShared: true,
      contacts: ["email", "phone"],
      materials: [{ materialId: "m1", label: "Resume.pdf" }],
      candidacies: [],
      shareEnds: null,
    },
  ];

  it("wraps name, contact and material chips within columns and breaks material names anywhere", () => {
    const markup = render({ sharedCompanies: ALL_CHIPS });
    // Fixed copy wraps too: a translation or a typeface may outgrow the
    // column, and the chip then breaks inside it instead of leaving it.
    for (const chip of [
      "shared-name-chip-org-9",
      "shared-contact-chip-email-org-9",
      "shared-contact-chip-phone-org-9",
      "shared-material-chip-m1",
    ]) {
      const classes = classesByTestId(markup, chip);
      expect(classes, chip).toContain("max-w-full");
      expect(classes, chip).toContain("whitespace-normal");
      expect(classes, chip).not.toContain("whitespace-nowrap");
    }
    // A file name may hold no break opportunity at all.
    expect(classesByTestId(markup, "shared-material-chip-m1")).toContain("wrap-anywhere");
    expect(classesByTestId(markup, "shared-name-chip-org-9")).not.toContain("wrap-anywhere");
  });

  it("wraps all three chip types and breaks material names anywhere in the history rail", () => {
    const markup = renderToStaticMarkup(
      <I18nextProvider i18n={jaTestInstance()}>
        <SharedCompaniesSlimList rows={ALL_CHIPS} />
      </I18nextProvider>,
    );
    const chips = (markup.match(/<span class="[^"]*rounded-full[^"]*">[^<]*/g) ?? []).map(
      (tag) => ({
        label: tag.split(">")[1] ?? "",
        classes: /class="([^"]*)"/.exec(tag)?.[1]?.split(/\s+/) ?? [],
      }),
    );
    expect(chips.map((chip) => chip.label)).toEqual([
      "氏名",
      "メールアドレスの閲覧権限",
      "電話番号の閲覧権限",
      "Resume.pdf",
    ]);
    for (const chip of chips) {
      expect(chip.classes, chip.label).toContain("max-w-full");
      expect(chip.classes, chip.label).toContain("whitespace-normal");
      expect(chip.classes, chip.label).not.toContain("whitespace-nowrap");
      expect(chip.classes.includes("wrap-anywhere"), chip.label).toBe(chip.label === "Resume.pdf");
    }
  });

  it("includes contact-only companies and omits revocation actions on all rows (D-010)", () => {
    const markup = render({
      sharedCompanies: [
        {
          organizationId: "org-7",
          organizationName: "Company G",
          nameShared: false,
          contacts: ["email", "phone"],
          materials: [],
          candidacies: [],
          shareEnds: null,
        },
      ],
    });
    expect(markup).toContain('data-testid="shared-company-org-7"');
    expect(markup).toContain('data-testid="shared-contact-chip-phone-org-7"');
    expect(markup).toContain("電話番号の閲覧権限");
    expect(markup).not.toContain('data-testid="consent-withdraw-org-7"');
  });

  it("shows one button-style job link per active candidacy without underlines and leaves empty cells blank", () => {
    const markup = render(POPULATED);
    const row =
      markup.split('data-testid="shared-company-org-1"')[1]?.split("shared-company-org-4")[0] ?? "";
    expect(row).toContain('href="/applications/c1"');
    expect(row).toContain('href="/applications/c2"');
    expect(row).toContain("Sign maker");
    expect(row).toContain("Assembly Engineer");
    // Button-face links carry no inline-link underline utility.
    const link = row.split('data-testid="shared-candidacy-link-c1"')[0]?.split("<a").pop() ?? "";
    expect(link).not.toContain("inline-link");
    // The candidacy-less row renders no link.
    const bare = markup.split('data-testid="shared-company-org-4"')[1] ?? "";
    expect(bare.split("</div>")[0]).not.toContain("/applications/");
  });

  it("omits dates, stages and status labels from rows", () => {
    const markup = render(POPULATED);
    const section =
      markup
        .split('data-testid="privacy-section-shared"')[1]
        ?.split("privacy-section-refusals")[0] ?? "";
    // No dates …
    expect(section).not.toMatch(/\d{4}[/年]\d{1,2}[/月]/);
    // The countdown appears only when every engagement with the company has ended.
    for (const banned of ["応募済み", "書類通過", "面接中", "内定", "選考中", "共有はあと"]) {
      expect(section).not.toContain(banned);
    }
  });

  it("links the days left to the chat when the selection that ended last was on agreed terms", () => {
    const markup = render({
      sharedCompanies: [
        {
          organizationId: "org-9",
          organizationName: "Company H",
          nameShared: true,
          contacts: [],
          materials: [],
          candidacies: [],
          shareEnds: { daysLeft: 4, href: "/conversations/7c511111-1111-4111-8111-111111111111" },
        },
      ],
    });
    const row = markup.split('data-testid="shared-company-org-9"')[1] ?? "";
    expect(row).toContain("氏名・資料の共有はあと4日");
    expect(row).toMatch(
      /href="\/conversations\/7c511111-1111-4111-8111-111111111111"[^>]*data-testid="shared-ended-link-org-9"|data-testid="shared-ended-link-org-9"[^>]*href="\/conversations\/7c511111-1111-4111-8111-111111111111"/,
    );
    expect(row).not.toContain("/engagements/");
  });

  it("shows the days left without a link when agreed terms name no chat", () => {
    const markup = render({
      sharedCompanies: [
        {
          organizationId: "org-9",
          organizationName: "Company H",
          nameShared: true,
          contacts: [],
          materials: [],
          candidacies: [],
          shareEnds: { daysLeft: 4, href: null },
        },
      ],
    });
    const row = markup.split('data-testid="shared-company-org-9"')[1] ?? "";
    expect(row).toContain('data-testid="shared-grace-org-9"');
    expect(row).not.toContain('data-testid="shared-ended-link-org-9"');
  });

  it("shows remaining sharing days and the post-selection link only when all candidacies have ended", () => {
    const markup = render({
      sharedCompanies: [
        {
          organizationId: "org-9",
          organizationName: "Company H",
          nameShared: true,
          contacts: [],
          materials: [],
          candidacies: [],
          shareEnds: { daysLeft: 9, href: "/engagements/3a411111-1111-4111-8111-111111111111" },
        },
        // Partially ended: another engagement is still ACTIVE, so no grace line.
        {
          organizationId: "org-1",
          organizationName: "Company A",
          nameShared: true,
          contacts: [],
          materials: [],
          candidacies: [{ candidacyId: "c1", jobTitle: "Sign maker" }],
          shareEnds: null,
        },
      ],
    });
    const graced =
      markup.split('data-testid="shared-company-org-9"')[1]?.split("shared-company-org-1")[0] ?? "";
    expect(graced).toContain('data-testid="shared-grace-org-9"');
    expect(graced).toContain("氏名・資料の共有はあと9日");
    expect(graced).toContain('href="/engagements/3a411111-1111-4111-8111-111111111111"');
    expect(graced).toContain('data-testid="shared-ended-link-org-9"');
    // The door after the day count has no words of its sentence beside it: the standalone box (D-212).
    expect(classesByTestId(graced, "shared-ended-link-org-9")).toEqual(
      expect.arrayContaining([...STANDALONE_LINK_BOX]),
    );
    // The VRT mask keys on the `shared-grace-` PREFIX (ADR-0194): the fixed
    // link copy must NOT share it, or the mask swallows copy under test.
    expect(graced).not.toContain('data-testid="shared-grace-link-org-9"');
    const active = markup.split('data-testid="shared-company-org-1"')[1] ?? "";
    expect(active).not.toContain("共有はあと");
    expect(active).not.toContain("shared-grace-org-1");
  });

  it("shows an EmptyState with one fact and one promise without an opening action", () => {
    const markup = render();
    const empty = markup.split('data-testid="shared-companies-empty"')[1] ?? "";
    expect(empty).toContain("まだありません。");
    expect(empty).toContain("企業ごとに、共有した氏名や資料と、連絡先の閲覧権限がここに並びます。");
  });
});

describe("excluded companies in section 3 (AC10)", () => {
  it("keys rows by ID with one add field and two-step removal", () => {
    const markup = render(POPULATED);
    const section = markup.split('data-testid="privacy-section-refusals"')[1] ?? "";
    expect(section).toContain("マッチングしない企業");
    expect(markup).not.toContain("この会社お断り");
    expect(section).toContain('data-testid="refusals-row-ref-3"');
    expect(section).toContain('data-testid="refusals-picker-input"');
    expect(section).toContain('data-testid="refusals-revoke-ref-3"');
  });

  it("limits the lead to the assurance of no notification or display to the other party", () => {
    const section = render(POPULATED).split('data-testid="privacy-section-refusals"')[1] ?? "";
    expect(section).toContain("相手に通知や表示は一切ありません。");
    expect(section).not.toContain("どちらの向きでも");
    expect(section).not.toContain("先に登録の削除");
  });

  it("names the add form from its h3 and matches the search field and add button heights", () => {
    const section = render(POPULATED).split('data-testid="privacy-section-refusals"')[1] ?? "";
    expect(section).toContain('id="refusals-add-heading"');
    expect(section).toContain('aria-labelledby="refusals-add-heading"');
    const button = section.split('data-testid="refusals-add"')[1]?.split("</button>")[0] ?? "";
    expect(button).toBe(">追加");
    expect(button).not.toContain("お断りに追加");
    const [beforeAdd] = section.split('data-testid="refusals-add"');
    const buttonTag = beforeAdd?.split("<button").at(-1) ?? "";
    expect(buttonTag).toContain("h-control");
    const inputTag =
      section.split('data-testid="refusals-picker-input"')[0]?.split("<input").at(-1) ?? "";
    expect(inputTag).toContain("h-control");
    expect(inputTag).toContain("text-meta");
    expect(inputTag).not.toContain("text-body");
  });

  it("shows personal wording first and adds a differing official name only for linked rows", () => {
    const markup = render(POPULATED);
    const section = markup.split('data-testid="privacy-section-refusals"')[1] ?? "";
    // The renamed bound row: words lead, the live official name annotates.
    const renamed = section.split('data-testid="refusals-row-ref-5"')[1]?.split("</li>")[0] ?? "";
    expect(renamed).toContain("Company E");
    expect(renamed).toContain('data-testid="refusals-official-ref-5"');
    expect(renamed).toContain("E Ltd.");
    // Identical strings annotate nothing — no duplicated name.
    const samename = section.split('data-testid="refusals-row-ref-3"')[1]?.split("</li>")[0] ?? "";
    expect(samename).not.toContain("refusals-official-ref-3");
    expect(samename.match(/Company C/g)).toHaveLength(1);
    // A name-only row has no official name to annotate.
    const nameOnly = section.split('data-testid="refusals-row-ref-6"')[1]?.split("</li>")[0] ?? "";
    expect(nameOnly).toContain("Unregistered Trading");
    expect(nameOnly).not.toContain("refusals-official-ref-6");
  });

  it("lists derived rows before manual rows in the person's own words without removal controls", () => {
    const markup = render({
      ...POPULATED,
      derivedRefusals: ["Current Trading", "Current Employer Ltd."],
    });
    const section = markup.split('data-testid="privacy-section-refusals"')[1] ?? "";
    // Loader order preserved; BOTH derived rows precede the first manual row.
    const positions = [
      section.indexOf('data-testid="refusals-derived-Current Trading"'),
      section.indexOf('data-testid="refusals-derived-Current Employer Ltd."'),
      section.indexOf('data-testid="refusals-row-ref-3"'),
    ];
    for (const position of positions) expect(position).toBeGreaterThan(-1);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    // Name only: no annotation, no revoke trigger, no revoke form fields.
    const derivedRow =
      section.split('data-testid="refusals-derived-Current Employer Ltd."')[1]?.split("</li>")[0] ??
      "";
    expect(derivedRow).toContain("Current Employer Ltd.");
    expect(derivedRow).not.toContain("refusals-official");
    expect(derivedRow).not.toContain("refusals-revoke");
    expect(derivedRow).not.toContain('value="revoke-refusal"');
  });

  it("suppresses the empty state for even one derived row", () => {
    const markup = render({ derivedRefusals: ["Current Employer Ltd."] });
    expect(markup).not.toContain('data-testid="refusals-empty"');
    expect(markup).toContain('data-testid="refusals-derived-Current Employer Ltd."');
    // Manual rows absent: the one derived row is the whole list.
    expect(markup).not.toContain('data-testid="refusals-revoke-');
    // …and with neither kind, the empty state still stands (unchanged).
    expect(render()).toContain('data-testid="refusals-empty"');
  });

  describe("company identification suggestions", () => {
    // A name-only row with three near registrations — one of them through a
    // declared known name.
    const SUGGESTED: LoaderData["refusals"][number] = {
      id: "ref-7",
      companyName: "Hoge",
      officialName: null,
      suggestions: [
        { organizationId: "org-a", officialName: "Hoge Inc." },
        { organizationId: "org-b", officialName: "Hoge Ltd." },
        { organizationId: "org-c", officialName: "Example Ltd.", matchedName: "Hoge Japan" },
      ],
    };

    it("shows one question for suggested name-only rows with official names, both _action values and aliases only for alias matches", () => {
      const markup = render({ ...POPULATED, refusals: [...POPULATED.refusals, SUGGESTED] });
      const section = markup.split('data-testid="privacy-section-refusals"')[1] ?? "";
      expect(section).toContain('data-testid="refusals-suggest-ref-7"');
      expect(section.match(/この会社のことですか\?/g)).toHaveLength(1);
      expect(section.match(/data-testid="refusals-suggest-org-ref-7-/g)).toHaveLength(3);
      for (const org of ["org-a", "org-b", "org-c"]) {
        expect(section).toContain(`data-testid="refusals-suggest-yes-ref-7-${org}"`);
        expect(section).toContain(`data-testid="refusals-suggest-no-ref-7-${org}"`);
      }
      expect(section).toContain("Hoge Inc.");
      expect(section).toContain("Hoge Ltd.");
      // The declared-name aside sits on the one org it explains, nowhere else.
      expect(section).toContain('data-testid="refusals-suggest-known-ref-7-org-c"');
      expect(section).toContain("Hoge Japanとして");
      expect(section).not.toContain("refusals-suggest-known-ref-7-org-a");
      expect(section).not.toContain("refusals-suggest-known-ref-7-org-b");
      // Both answers post through the existing rail's discriminator.
      expect(section).toContain('value="confirm-suggestion"');
      expect(section).toContain('value="dismiss-suggestion"');
      // The other rows — bound, renamed-bound, name-only without a
      // suggestion — carry no block.
      for (const row of ["ref-3", "ref-5", "ref-6"]) {
        expect(section).not.toContain(`refusals-suggest-${row}`);
      }
      // The person's words still lead the row; the revoke door is unchanged.
      expect(section).toContain('data-testid="refusals-revoke-ref-7"');
    });

    it("omits suggestion markup and actions for unsuggested, linked and derived rows even if linked rows receive suggestions", () => {
      const markup = render({ ...POPULATED, derivedRefusals: ["Current Employer Ltd."] });
      expect(markup).not.toContain("refusals-suggest-");
      expect(markup).not.toContain('value="confirm-suggestion"');
      expect(markup).not.toContain('value="dismiss-suggestion"');
      expect(markup).not.toContain("この会社のことですか");
      // The loader never hands a bound row suggestions; the component is the
      // second guard on the same rule.
      const bound = render({
        refusals: [
          {
            id: "ref-8",
            companyName: "Company C",
            officialName: "Company C",
            suggestions: SUGGESTED.suggestions,
          },
        ],
      });
      expect(bound).not.toContain("refusals-suggest-");
    });

    it("keeps both choices neutral without amber, danger or solid styles (AC13)", () => {
      const markup = render({ ...POPULATED, refusals: [SUGGESTED] });
      const block =
        markup
          .split('data-testid="refusals-suggest-ref-7"')[1]
          ?.split('data-testid="refusals-picker')[0] ?? "";
      expect(block).toContain("refusals-suggest-yes-ref-7-org-a");
      for (const amber of AMBER_BUTTON_CLASSES) expect(block).not.toContain(amber);
      expect(block).not.toMatch(/danger/);
      expect(block).not.toContain("bg-wire-solid");
    });
  });

  it("uses only section 3 without a separate interest privacy section", () => {
    const markup = render(POPULATED);
    expect(markup.match(/data-testid="privacy-section-refusals"/g)).toHaveLength(1);
  });
});

function expectNameRowAtZeroMaterials() {
  const bare = render();
  const bareRail = bare.split('data-testid="privacy-rail-auto-shared"')[1]?.split("</dl>")[0] ?? "";
  expect(bareRail).toContain("両想い後");
  expect(bareRail).toContain("氏名");
}

describe("automatic sharing rail (AC11)", () => {
  it("groups names by effective policy and materials by saved policy and omits private materials", () => {
    const markup = render(POPULATED);
    const rail = markup.split('data-testid="privacy-rail-auto-shared"')[1]?.split("</dl>")[0] ?? "";
    const matchRow = rail.split("両想い後")[1]?.split("面接通過後")[0] ?? "";
    expect(matchRow).toContain("氏名");
    expect(rail).toContain("面接通過後");
    // The private material appears NOWHERE in the rail.
    expect(rail).not.toContain("Portfolio");
    // The default on_match rule supplies a name row even without materials.
    expectNameRowAtZeroMaterials();
  });

  it("moves the name to the configured stage and explicitly labels private names as never shared automatically", () => {
    const deferred = render({ identityPolicy: "on_interview_passed" });
    const deferredRail =
      deferred.split('data-testid="privacy-rail-auto-shared"')[1]?.split("</dl>")[0] ?? "";
    expect(deferredRail).not.toContain("両想い後");
    const passedRow = deferredRail.split("面接通過後")[1] ?? "";
    expect(passedRow).toContain("氏名");

    const closed = render({ identityPolicy: "private" });
    const closedRail =
      closed.split('data-testid="privacy-rail-auto-shared"')[1]?.split("</dl>")[0] ?? "";
    expect(closedRail).toContain('data-testid="rail-name-private"');
    expect(closedRail).toContain("氏名");
    expect(closedRail).toContain("自動では共有されません");
    expect(closedRail).not.toContain("両想い後");
  });

  it("groups email and phone by effective policy and includes phone only when present", () => {
    // The default: email sits on after scheduling begins; no phone line without a number.
    const markup = render();
    const rail = markup.split('data-testid="privacy-rail-auto-shared"')[1]?.split("</dl>")[0] ?? "";
    const schedulingRow = rail.split("日程調整開始後")[1]?.split("両想い後")[0] ?? "";
    expect(schedulingRow).toContain("メールアドレス");
    expect(rail).not.toContain("電話番号");

    // With a contact-use number, the phone joins its own stage's line — and a
    // private contact says so in words, never by omission.
    const withPhone = render({ phoneRowVisible: true, phonePolicy: "private" });
    const phoneRail =
      withPhone.split('data-testid="privacy-rail-auto-shared"')[1]?.split("</dl>")[0] ?? "";
    expect(phoneRail).toContain('data-testid="rail-phone-private"');
    expect(phoneRail).toContain("電話番号");
    expect(phoneRail).toContain("自動では共有されません");
  });

  it("opens originals in a new tab via underlined inline-link material names", () => {
    const markup = render(POPULATED);
    const link = markup.split('data-testid="rail-material-link-m1"')[0]?.split("<a").pop() ?? "";
    expect(link).toContain("inline-link");
    expect(link).toContain('href="/profile/materials/m1/file"');
    // A name in a row of names joined by marks, never by words: the standalone box (D-212).
    expect(classesByTestId(markup, "rail-material-link-m1")).toEqual(
      expect.arrayContaining([...STANDALONE_LINK_BOX]),
    );
    expect(link).toContain('target="_blank"');
  });

  it("keeps rows horizontal with stage labels wrapping within half the row above minimum width and values and links contained", () => {
    const markup = render({
      ...POPULATED,
      phoneRowVisible: true,
      phonePolicy: "private",
    });
    const rail = markup.split('data-testid="privacy-rail-auto-shared"')[1]?.split("</dl>")[0] ?? "";
    const classesOf = (tag: string) =>
      [...rail.matchAll(new RegExp(`<${tag} class="([^"]*)"`, "g"))].map(
        (match) => match[1]?.split(/\s+/) ?? [],
      );
    // The private line and the stage lines share one term and one row.
    const terms = classesOf("dt");
    expect(terms.length).toBeGreaterThanOrEqual(3);
    for (const term of terms) {
      expect(term).toEqual(
        expect.arrayContaining(["min-w-28", "max-w-1/2", "shrink-0", "wrap-break-word"]),
      );
      expect(term).not.toContain("whitespace-nowrap");
    }
    const values = classesOf("dd");
    expect(values).toHaveLength(terms.length);
    for (const value of values) {
      expect(value).toEqual(expect.arrayContaining(["min-w-0", "wrap-anywhere"]));
    }
    const rows = [...rail.matchAll(/<div[^>]*class="([^"]*)"[^>]*><dt/g)].map((match) =>
      match[1]?.split(/\s+/),
    );
    expect(rows).toHaveLength(terms.length);
    for (const row of rows) {
      expect(row).toEqual(expect.arrayContaining(["flex", "items-baseline", "gap-2"]));
      expect(row).not.toContain("flex-col");
    }
    // The material keeps its own box (D-212), held to the value's column.
    expect(classesByTestId(markup, "rail-material-link-m1")).toEqual(
      expect.arrayContaining([...STANDALONE_LINK_BOX, "min-w-0", "max-w-full"]),
    );
    const linkAt = rail.indexOf('data-testid="rail-material-link-m1"');
    // First in its line, so no join mark sits between the wrapper and the link.
    const wrapper = rail.slice(0, linkAt).split("<span").pop() ?? "";
    expect(wrapper.split("<a")[0]).toContain("max-w-full");
  });
});

describe("history rail (AC12)", () => {
  const entries = (count: number): PrivacyLedgerEntry[] =>
    Array.from({ length: count }, (_, index) =>
      consentEntry(`h${index}`, {
        organizationName: `Company ${index}`,
        occurredAt: `2026-08-0${(index % 9) + 1}T10:00:00.000Z`,
      }),
    );

  it("renders three loader entries and links to /privacy/history with the total only above three", () => {
    const markup = render({ ledger: ledgerOf(entries(3), 4) });
    const rail = markup.split('data-testid="privacy-rail-record"')[1] ?? "";
    expect(rail.match(/data-testid="consent-history-item"/g)).toHaveLength(3);
    expect(rail).toContain("すべて見る(4件)");
    // A ledger of 57 shows the same three rows and says 57.
    const many = render({ ledger: ledgerOf(entries(3), 57) });
    expect(many.split('data-testid="privacy-rail-record"')[1] ?? "").toContain("すべて見る(57件)");
    // One anchor carries the class, the testid, and the door's href (the
    // attribute order is the renderer's, so assert the pieces on the tag).
    const seeAll = rail.split('data-testid="privacy-record-see-all"');
    expect(seeAll.length).toBe(2);
    expect(seeAll[0]?.split("<a").pop() ?? "").toContain("inline-link");
    expect(classesByTestId(rail, "privacy-record-see-all")).toEqual(
      expect.arrayContaining([...STANDALONE_LINK_BOX, "ml-auto", "font-normal", "text-sub"]),
    );
    expect(seeAll[1]?.split(">")[0] ?? "").toContain('href="/privacy/history"');
    // Three or fewer items need no link to a full list.
    const three = render({ ledger: ledgerOf(entries(3), 3) });
    expect(three).not.toContain('data-testid="privacy-record-see-all"');
  });

  it("shows one fact and one promise for zero entries", () => {
    const markup = render();
    const empty = markup.split('data-testid="privacy-record-empty"')[1] ?? "";
    expect(empty.slice(0, 200)).toContain("まだありません。");
    expect(empty.slice(0, 200)).toContain("共有のできごとが、ここに時系列で残ります。");
  });

  it("states the trigger and only the item name in one contact grant sentence", () => {
    const markup = render({
      ledger: ledgerOf([
        {
          type: "contact",
          entry: {
            id: "cs1",
            organizationName: "Company A",
            subject: "email",
            grantTrigger: "scheduling",
            occurredAt: "2026-08-02T10:00:00.000Z",
          },
        },
        {
          type: "contact",
          entry: {
            id: "cs2",
            organizationName: "Company B",
            subject: "phone",
            grantTrigger: "interview_passed",
            occurredAt: "2026-08-01T10:00:00.000Z",
          },
        },
        {
          type: "contact",
          entry: {
            id: "cs3",
            organizationName: "Company C",
            subject: "phone",
            grantTrigger: "request",
            occurredAt: "2026-07-31T10:00:00.000Z",
          },
        },
      ]),
    });
    const rail = markup.split('data-testid="privacy-rail-record"')[1] ?? "";
    expect(rail.match(/data-testid="contact-history-item"/g)).toHaveLength(3);
    expect(rail).toContain("日程調整の開始で「Company A」にメールアドレスの閲覧権限を共有");
    expect(rail).toContain("面接通過により「Company B」に電話番号の閲覧権限を共有");
    expect(rail).toContain("共有リクエストに応じて「Company C」に電話番号の閲覧権限を共有");
    expect(rail).not.toContain("+81");
  });
});

describe("ledger display in the effective time zone", () => {
  it("renders occurredAt as 19:00 in saved Asia/Tokyo time without showing 10:00 UTC", () => {
    const markup = render({ ledger: HISTORY, timeZone: "Asia/Tokyo" });
    const rail = markup.split('data-testid="privacy-rail-record"')[1] ?? "";
    expect(rail).toContain("19:00");
    expect(rail).not.toContain("10:00");
  });

  it("uses 10:00 UTC for server rendering without a saved zone", () => {
    const markup = render({ ledger: HISTORY, timeZone: null });
    const rail = markup.split('data-testid="privacy-rail-record"')[1] ?? "";
    expect(rail).toContain("10:00");
  });
});

/** The class set one element wears — the tag that carries `data-testid`. */
function classSetOf(markup: string, testId: string): Set<string> {
  const at = markup.indexOf(`data-testid="${testId}"`);
  if (at === -1) throw new Error(`no element carries ${testId}`);
  // The attribute order is the component's own — read the whole opening tag.
  const tag = markup.slice(markup.lastIndexOf("<", at), markup.indexOf(">", at));
  const match = /class="([^"]*)"/.exec(tag);
  if (match?.[1] === undefined) throw new Error(`no classed element carries ${testId}`);
  return new Set(match[1].split(/\s+/).filter((token) => token !== ""));
}

/** Every `<li>` class attribute directly under the list that carries `testId`. */
function rowClassSets(markup: string, testId: string): Set<string>[] {
  const start = markup.indexOf(`data-testid="${testId}"`);
  if (start === -1) throw new Error(`list ${testId} missing`);
  const end = markup.indexOf("</ul>", start);
  const list = markup.slice(start, end);
  // The list's own rows by their testid families — a nested suggestion list,
  // if any, carries other names and is left out.
  const families = [
    "privacy-identity-row",
    "privacy-email-row",
    "privacy-phone-row",
    "privacy-material-",
    "refusals-derived-",
    "refusals-row-",
  ];
  return [...list.matchAll(/<li class="([^"]*)" data-testid="([^"]*)"/g)]
    .filter((row) => families.some((family) => (row[2] ?? "").startsWith(family)))
    .map((row) => new Set((row[1] ?? "").split(/\s+/).filter((token) => token !== "")));
}

describe("section cards with internal headings and bordered rows (D-110/D-111)", () => {
  it("matches all three section classes to rail cards except scroll margins and the section 3 outline", () => {
    const markup = render(POPULATED);
    const rail = classSetOf(markup, "privacy-rail-auto-shared");
    expect(rail.size).toBeGreaterThan(0);
    for (const section of ["materials", "shared", "refusals"]) {
      const own = classSetOf(markup, `privacy-section-${section}`);
      const shared = [...own].filter((token) => rail.has(token));
      expect(shared.sort()).toEqual([...rail].sort());
      // Where a jump lands under the shell bar is read in the browser (`page-bars.axe.spec.ts`).
      // ③ is also a frame a focus lands on (D-420): no control, so it draws no ring.
      const extra = [...own].filter((token) => !rail.has(token)).sort();
      expect(extra).toEqual(
        section === "refusals" ? ["outline-none", "page-jump-target"] : ["page-jump-target"],
      );
    }
  });

  it("starts each section with the same text-title font-bold h2 as /conditions and /reports and omits text-section", () => {
    const markup = render(POPULATED);
    for (const section of ["materials", "shared", "refusals"]) {
      const opening = new RegExp(
        `<section[^>]*data-testid="privacy-section-${section}"><h2 class="([^"]*)"`,
      ).exec(markup);
      expect(opening, `${section}: h2 must open the card`).not.toBeNull();
      const heading = new Set(opening?.[1]?.split(/\s+/));
      expect(heading.has("text-title")).toBe(true);
      expect(heading.has("font-bold")).toBe(true);
      expect(heading.has("mb-2.5")).toBe(true);
    }
    expect(markup).not.toContain("text-section");
  });

  it("uses bordered rows inside sections 1 and 3 with first:border-t-0", () => {
    const markup = render(POPULATED);
    const materials = rowClassSets(markup, "privacy-materials-rows");
    const refusals = rowClassSets(markup, "refusals-rows");
    expect(materials).toHaveLength(4); // Name, email and two materials. No phone number.
    expect(refusals).toHaveLength(3);
    for (const row of [...materials, ...refusals]) {
      expect(row.has("rounded-card")).toBe(false);
      expect(row.has("p-5")).toBe(false);
      expect(row.has("border-t")).toBe(true);
      expect(row.has("first:border-t-0")).toBe(true);
    }
  });

  it("keeps 10px below error banners independently of card spacing", () => {
    const markup = render(POPULATED, {
      error: "Could not save",
      surface: "identity",
    });
    const banner = classSetOf(markup, "identity-error");
    expect(banner.has("mb-2.5")).toBe(true);
  });

  it("uses text-body font-bold for the section 3 add heading and gap for vertical spacing without space-y", () => {
    const markup = render(POPULATED);
    expect(markup).toMatch(
      /<h3 id="refusals-add-heading" class="m-0 font-bold text-body text-fg">会社を追加<\/h3>/,
    );
    expect(markup).not.toMatch(/class="[^"]*\bspace-y-/);
  });
});
