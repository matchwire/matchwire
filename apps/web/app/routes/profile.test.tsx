import { CANDIDATE_PROFILE_VERSION, type CandidateProfile } from "@matchwire/schema";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { ENTRY_CLASSES, ENTRY_VERBS_CLASSES } from "../components/entry-list-parts";
import { LINK_ROW_CLASSES } from "../components/link-row-parts";
import { jaTestInstance } from "../i18n/test-instance";
import ProfilePage from "./profile";
import type { Route } from "./+types/profile";

/**
 * The import rail precedes the document in DOM order so it stacks above the
 * content on narrow screens, while wide screens use a flexible document and a
 * 380px rail. The page exposes section-level status and editing rather than a
 * whole-document save or completeness meter.
 */

const profile: CandidateProfile = {
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Hana Smith" },
};

const loaderData = {
  metaTitle: "Profile — matchwire",
  profile,
  version: 1,
  hasProfileMaterial: false,
  draftSections: [] as string[],
  verification: {},
  // The read-only contact projection: the sign-in email always exists.
  contacts: { email: "hanako@example.com", phone: null },
  importTray: {
    sources: [],
    review: null,
    reviewCounts: { drafts: 0, conflicts: 0 },
    hasPending: false,
    storageConfigured: false,
  },
};

function renderPage(entry = "/profile", data = loaderData): string {
  const Stub = createRoutesStub([
    {
      path: "/profile",
      Component: () => (
        <ProfilePage {...({ loaderData: data } as unknown as Route.ComponentProps)} />
      ),
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={[entry]} />
    </I18nextProvider>,
  );
}

describe("/profile workspace grid", () => {
  it("the basics card mirrors the loader's contacts read-only", () => {
    const markup = renderPage();
    expect(markup).toContain('data-testid="basics-contacts"');
    expect(markup).toContain("hanako@example.com");
  });

  it("the rail slot precedes the document column in DOM order", () => {
    const markup = renderPage();
    const rail = markup.indexOf('data-testid="import-rail-slot"');
    const basics = markup.indexOf('data-testid="section-basics"');
    expect(rail).toBeGreaterThan(-1);
    expect(basics).toBeGreaterThan(-1);
    expect(rail).toBeLessThan(basics);
  });

  it("keeps the main grid track at minmax(0,1fr) and the rail at 380px on wide screens", () => {
    const markup = renderPage();
    expect(markup).toContain("min-[1000px]:grid-cols-(--profile-workspace-cols)");
    expect(markup).toContain("--profile-workspace-cols:minmax(0,1fr) 380px");
    expect(markup).toContain("min-[1000px]:order-last");
  });
});

describe("/profile heading and removed links", () => {
  it("shows only the profile title without a redundant subtitle", () => {
    const markup = renderPage();
    expect(markup).toContain("プロフィール");
    expect(markup).not.toContain("登録した内容はいつでも自分の手で直せます。");
  });
});

describe("/profile section status chips, empty states and distinct labels", () => {
  it("marks basics applied and work and education empty with distinct add labels on an empty profile", () => {
    const markup = renderPage();
    expect(markup).toContain('data-testid="section-basics-status"');
    expect(markup).toContain("反映済み");
    expect(markup).toContain('data-testid="section-work-status"');
    expect(markup).toContain('data-testid="section-education-status"');
    expect(markup).toContain("まだ空");
    expect(markup).not.toContain(
      "まだ空です。手で書くか、ファイル・URLの取り込みからまとめて渡してください。",
    );
    expect(markup).not.toContain("まだ空です。検索するか、そのまま入力して新規登録できます。");
    expect(markup).toContain("手で書く");
    expect(markup).toContain("スキルを追加");
    expect(markup).toContain("資格を追加");
    expect(markup).toContain("語学を追加");
  });

  it("shows a draft chip for sections identified by draftSections", () => {
    const markup = renderPage("/profile", { ...loaderData, draftSections: ["work"] });
    expect(markup).toContain("下書きあり");
  });

  it("marks work applied with an add work button for one or more entries", () => {
    const withWork: CandidateProfile = {
      ...profile,
      work: [{ name: "Acme", position: "Engineer", provenance: "provided" }],
    };
    const markup = renderPage("/profile", {
      ...loaderData,
      profile: withWork,
      hasProfileMaterial: true,
    });
    expect(markup).toContain("職歴を追加");
    expect(markup).not.toContain(
      "まだ空です。手で書くか、ファイル・URLの取り込みからまとめて渡してください。",
    );
  });

  it("shows a ghost button for empty awards and reveals the section with data", () => {
    const markup = renderPage();
    expect(markup).toContain('data-testid="add-section-awards"');
    expect(markup).toContain("＋ 受賞歴");
    expect(markup).not.toContain('id="section-awards"');
    const withAward: CandidateProfile = {
      ...profile,
      awards: [{ title: "President Award", provenance: "provided" }],
    };
    const awarded = renderPage("/profile", { ...loaderData, profile: withAward });
    expect(awarded).toContain('id="section-awards"');
    expect(awarded).toContain("President Award");
    expect(awarded).not.toContain('data-testid="add-section-awards"');
  });
});

describe("shared credential styling on /profile", () => {
  it("preserves container, action row, edit, remove and add classes for one credential", () => {
    const withCertificate: CandidateProfile = {
      ...profile,
      certificates: [{ name: "IT Fundamentals", date: "2020", provenance: "provided" }],
    };
    const markup = renderPage("/profile", { ...loaderData, profile: withCertificate });
    const box = markup.match(/class="([^"]*)" data-testid="certificates-entry-0"/)?.[1];
    expect(box).toBe(ENTRY_CLASSES);
    const entry = markup.slice(
      markup.indexOf('data-testid="certificates-entry-0"'),
      markup.indexOf('data-testid="certificates-add"'),
    );
    // The verb row is the first div after the display row and wears one class.
    expect(entry).toContain(`<div class="${ENTRY_VERBS_CLASSES}">`);
    for (const testId of ["certificates-edit-0", "certificates-remove-0", "certificates-add"]) {
      const face = markup.match(new RegExp(`class="([^"]*)"[^>]*data-testid="${testId}"`))?.[1];
      const tokens = face?.split(" ") ?? [];
      // outline sm: the default variant at size sm, never ghost.
      expect(tokens).toEqual(
        expect.arrayContaining(["border-border", "bg-surface", "px-3.5", "py-1.5", "text-meta"]),
      );
      expect(tokens).not.toContain("border-transparent");
    }
    // The add button sits in a plain block wrapper, as before the extraction.
    expect(markup).toMatch(/<div><button type="button"[^>]*data-testid="certificates-add"/);
  });
});

describe("shared link row styling on /profile", () => {
  it("preserves row classes for one link with an outline sm remove button on the right", () => {
    const withLink: CandidateProfile = {
      ...profile,
      basics: { ...profile.basics, url: "https://hanako.example.com/" },
    };
    const markup = renderPage("/profile", { ...loaderData, profile: withLink });
    const row = markup.match(/class="([^"]*)" data-testid="links-basics-url"/)?.[1];
    expect(row).toBe(LINK_ROW_CLASSES);
    expect(markup).toContain('src="/api/favicon?domain=hanako.example.com"');
    const face = markup.match(/class="([^"]*)"[^>]*data-testid="links-basics-url-remove"/)?.[1];
    const tokens = face?.split(" ") ?? [];
    expect(tokens).toEqual(
      expect.arrayContaining([
        "border-border",
        "bg-surface",
        "px-3.5",
        "py-1.5",
        "text-meta",
        "ml-auto",
      ]),
    );
    expect(tokens).not.toContain("border-transparent");
  });
});

describe("/profile skill chips", () => {
  it("shows skills as editable removable chips without proficiency in the row", () => {
    const withSkills: CandidateProfile = {
      ...profile,
      skills: [
        { name: "TypeScript", provenance: "provided", proficiency: { scale: "mw7", level: 3 } },
        { name: "Go", provenance: "provided" },
      ],
    };
    const markup = renderPage("/profile", { ...loaderData, profile: withSkills });
    expect(markup).toContain('data-testid="skills-entry-0"');
    expect(markup).toContain("TypeScript");
    expect(markup).toContain('aria-label="TypeScriptを外す"');
    expect(markup).toContain('aria-label="TypeScriptを編集"');
    // Proficiency appears only in the editor, not in the normal summary row.
    expect(markup).not.toContain("3 — 自律的に適用");
  });
});

describe("/profile?focus= deep link", () => {
  const withWork: CandidateProfile = {
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: { name: "Hana Smith" },
    work: [
      {
        name: "Acme",
        position: "Engineer",
        summary: "Led an order management overhaul.",
        provenance: "provided" as const,
      },
      { name: "Beta", position: "PM", provenance: "provided" as const },
    ],
  };
  const workData = {
    ...loaderData,
    profile: withWork,
    hasProfileMaterial: true,
  };

  it("a garbage or legacy entry focus is a no-op — nothing opens", () => {
    // focus=work.<index> was the removed rewrite card's edit-mode deep link
    // (ADR-0160); it degrades like any unknown focus value.
    for (const entry of [
      "/profile?focus=work.0",
      "/profile?focus=work.9",
      "/profile?focus=nonsense",
    ]) {
      const markup = renderPage(entry, workData);
      expect(markup).not.toContain('data-testid="work-form-summary"');
      expect(markup).toContain('data-testid="work-edit-0"');
    }
  });

  it("sections carry the focus anchor ids", () => {
    const markup = renderPage("/profile", workData);
    for (const id of ["section-basics", "section-work", "section-education", "section-skills"]) {
      expect(markup).toContain(`id="${id}"`);
    }
  });
});
