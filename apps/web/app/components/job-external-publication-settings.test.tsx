import {
  JOB_EXTERNAL_PUBLICATION_ITEM_IDS,
  type JobExternalPublicationItemId,
} from "@matchwire/schema";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import {
  externalPublicationFace,
  JobExternalPublicationSettings,
  type JobExternalPublicationSettingsView,
} from "./job-external-publication-settings";

/**
 * The section's faces are ONE pure derivation over three independent
 * switches (permission × readiness × market publication), pinned here state
 * by state; the static renders pin what each face draws — the status line,
 * the blockers, the URL string, the expired sentence, the two-step withdrawal
 * — so the e2e walk can concentrate on the fetcher flows and focus.
 */

const JOB_ID = "00000000-0000-4000-8000-000000000101";

function readiness(unmet: readonly JobExternalPublicationItemId[] = []) {
  return {
    ready: unmet.length === 0,
    items: JOB_EXTERNAL_PUBLICATION_ITEM_IDS.map((id) => ({ id, met: !unmet.includes(id) })),
  };
}

function view(
  overrides: Partial<JobExternalPublicationSettingsView> & {
    permission?: Partial<JobExternalPublicationSettingsView["permission"]>;
  } = {},
): JobExternalPublicationSettingsView {
  return {
    ...{
      readiness: readiness(),
      postingVersion: 3,
      publishedAt: "2026-09-01T00:00:00.000Z",
      publicUrl: `https://app.matchwire.example/public/jobs/${JOB_ID}`,
    },
    ...overrides,
    permission: {
      version: 0,
      permissionStatus: "not-permitted",
      originalPublishedAt: null,
      validThrough: null,
      ...overrides.permission,
    },
  };
}

function render(current: JobExternalPublicationSettingsView): string {
  const Stub = createRoutesStub([
    {
      path: "/jobs/:jobId/brief",
      Component: () => (
        <JobExternalPublicationSettings
          jobId={JOB_ID}
          view={current}
          postingWrites={{ busy: false, isBusy: () => false }}
        />
      ),
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={[`/jobs/${JOB_ID}/brief`]} />
    </I18nextProvider>,
  );
}

describe("externalPublicationFace — the three switches", () => {
  it("shows an eligible unpublished state for a ready market listing without permission", () => {
    expect(
      externalPublicationFace({
        permissionStatus: "not-permitted",
        readiness: readiness(),
        publishedAt: "2026-09-01T00:00:00.000Z",
      }),
    ).toEqual({
      face: "unlisted",
      eligible: true,
      expired: false,
      marketUnpublished: false,
      missing: [],
    });
  });

  it("identifies the missing address and blocks an unpublished listing without permission", () => {
    expect(
      externalPublicationFace({
        permissionStatus: "not-permitted",
        readiness: readiness(["employer_address"]),
        publishedAt: "2026-09-01T00:00:00.000Z",
      }),
    ).toMatchObject({ face: "unlisted", eligible: false, missing: ["employer_address"] });
  });

  it("blocks an unpublished listing without permission solely because market publication is off", () => {
    expect(
      externalPublicationFace({
        permissionStatus: "not-permitted",
        readiness: readiness(),
        publishedAt: null,
      }),
    ).toMatchObject({ face: "unlisted", eligible: false, marketUnpublished: true, missing: [] });
  });

  it("shows an active listing when permitted, ready and published", () => {
    expect(
      externalPublicationFace({
        permissionStatus: "permitted",
        readiness: readiness(),
        publishedAt: "2026-09-01T00:00:00.000Z",
      }),
    ).toMatchObject({ face: "listed", eligible: true, expired: false });
  });

  it("pauses permitted listings with incomplete content or suspended market publication", () => {
    expect(
      externalPublicationFace({
        permissionStatus: "permitted",
        readiness: readiness(["employer_contact"]),
        publishedAt: "2026-09-01T00:00:00.000Z",
      }),
    ).toMatchObject({ face: "paused", missing: ["employer_contact"] });
    expect(
      externalPublicationFace({
        permissionStatus: "permitted",
        readiness: readiness(),
        publishedAt: null,
      }),
    ).toMatchObject({ face: "paused", marketUnpublished: true });
  });

  it("pauses expired listings even when ready and published", () => {
    expect(
      externalPublicationFace({
        permissionStatus: "expired",
        readiness: readiness(),
        publishedAt: "2026-09-01T00:00:00.000Z",
      }),
    ).toMatchObject({ face: "paused", eligible: true, expired: true });
  });
});

describe("JobExternalPublicationSettings — what each face draws", () => {
  it("shows the focusable publication-status heading, status, preview, two dates and enabled primary action before listing", () => {
    const markup = render(view());
    expect(markup).toContain('id="publication-status"');
    expect(markup).toContain('tabindex="-1"');
    expect(markup).toContain("インターネットへの掲載");
    expect(markup).toContain('data-testid="external-publication-status">− 未掲載</p>');
    expect(markup).toContain("検索エンジンや公開URLから、登録していない人にも求人が届きます。");
    expect(markup).toContain(`href="/jobs/${JOB_ID}/public-preview"`);
    expect(markup).toContain("公開される姿を見る");
    expect(markup).toContain('data-testid="external-valid-through"');
    expect(markup).toContain('data-testid="external-original-published-at"');
    expect(markup).toContain('name="expectedPermissionVersion" value="0"');
    expect(markup).toContain('name="expectedPostingVersion" value="3"');
    expect(markup).toMatch(/data-testid="external-publish"[^>]*>インターネットに掲載する/);
    expect(markup).not.toMatch(/disabled=""[^>]*data-testid="external-publish"/);
    expect(markup).not.toContain('data-testid="external-publication-blockers"');
    expect(markup).not.toContain('data-testid="external-withdraw-start"');
  });

  it("disables publication for missing data and separates the address link, field labels and market explanation", () => {
    const markup = render(
      view({
        readiness: readiness(["employer_address", "employer_contact"]),
        publishedAt: null,
      }),
    );
    expect(markup).toMatch(/disabled=""[^>]*data-testid="external-publish"/);
    expect(markup).toContain("掲載には次の項目が必要です。");
    expect(markup).toContain('href="#posting-hiring-organization-address"');
    expect(markup).toContain("募集主の住所を入力する");
    expect(markup).toContain(
      'data-testid="external-publication-missing-employer_contact">問い合わせ先</li>',
    );
    expect(markup).toContain(
      'data-testid="external-publication-market-note">市場に公開すると掲載できます。</p>',
    );
  });

  it("gives the standalone address link a coarse pointer target when information is missing (D-212)", () => {
    const markup = render(
      view({ readiness: readiness(["employer_address", "employer_contact"]), publishedAt: null }),
    );
    const tag =
      /<a[^>]*data-testid="external-publication-address-link"[^>]*>/.exec(markup)?.[0] ?? "";
    expect(tag).toContain('href="#posting-hiring-organization-address"');
    expect(tag).toMatch(/class="[^"]*\binline-link\b/);
    expect(tag).toMatch(/class="[^"]*\bcoarse-hit-target\b/);
    expect(tag).toMatch(/class="[^"]*\binline-flex\b/);
  });

  it("shows URL, open, copy, deadline and withdrawal without a grant form for active listings", () => {
    const markup = render(
      view({
        permission: {
          version: 2,
          permissionStatus: "permitted",
          originalPublishedAt: "2026-08-31T15:00:00.000000Z",
          validThrough: "2027-03-31T14:59:59.999000Z",
        },
      }),
    );
    expect(markup).toContain('data-testid="external-publication-status">○ 掲載中</p>');
    expect(markup).toContain(
      `data-testid="external-public-url">https://app.matchwire.example/public/jobs/${JOB_ID}</p>`,
    );
    expect(markup).toContain(`href="https://app.matchwire.example/public/jobs/${JOB_ID}"`);
    expect(markup).toContain("公開URLを開く");
    expect(markup).toContain('data-testid="external-publication-copy"');
    expect(markup).toContain('data-testid="external-valid-through-stored"');
    expect(markup).toContain('data-testid="external-withdraw-start"');
    expect(markup).not.toContain('data-testid="external-grant-form"');
    // The confirmation question exists only once armed — idle markup carries no danger face.
    expect(markup).not.toContain("外部サイトの控えはすぐには消えません");
  });

  it("explains expiry and offers withdrawal and relisting with the original date", () => {
    const markup = render(
      view({
        permission: {
          version: 1,
          permissionStatus: "expired",
          originalPublishedAt: "2026-08-31T15:00:00.000000Z",
          validThrough: "2026-09-10T14:59:59.999000Z",
        },
      }),
    );
    expect(markup).toContain('data-testid="external-publication-status">− 掲載休止中</p>');
    expect(markup).toContain("募集期限を過ぎました。期限を更新して再び掲載できます。");
    expect(markup).toContain('data-testid="external-grant-form"');
    expect(markup).toContain('data-testid="external-original-published-at-stored"');
    expect(markup).toContain('name="originalPublishedAt" value="2026-08-31T15:00:00.000000Z"');
    expect(markup).not.toContain('data-testid="external-original-published-at"');
    expect(markup).toContain('data-testid="external-withdraw-start"');
    expect(markup).not.toContain('data-testid="external-public-url"');
  });

  it("shows blockers and withdrawal with the primary action disabled for incomplete suspended listings", () => {
    const markup = render(
      view({
        readiness: readiness(["wage"]),
        permission: {
          version: 1,
          permissionStatus: "permitted",
          originalPublishedAt: "2026-08-31T15:00:00.000000Z",
          validThrough: "2027-03-31T14:59:59.999000Z",
        },
      }),
    );
    expect(markup).toContain('data-face="paused"');
    expect(markup).toContain('data-testid="external-publication-missing-wage">賃金</li>');
    expect(markup).toMatch(/disabled=""[^>]*data-testid="external-publish"/);
    expect(markup).toContain('data-testid="external-withdraw-start"');
  });
});
