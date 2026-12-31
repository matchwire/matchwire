import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { classesByTestId } from "../testing/tag-classes";
import { OnboardingConditionsFooter } from "./conditions";
import { OnboardingProfileFooter } from "./profile";

/**
 * A `disabled` or `aria-disabled` ATTRIBUTE on any tag. The shared Button
 * face carries `disabled:` variant classes, so the bare word is no longer
 * evidence of a disabled control.
 */
const DISABLED_ATTRIBUTE = /\s(?:aria-)?disabled(?:=|[\s>])/;

function render(node: React.ReactNode): string {
  const Stub = createRoutesStub([{ path: "/", Component: () => <>{node}</> }]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/"]} />
    </I18nextProvider>,
  );
}

describe("optional profile onboarding footer", () => {
  it("offers an active defer link to /conditions without a disabled button when structured entries are absent", () => {
    const markup = render(<OnboardingProfileFooter onboarded={false} hasProfileMaterial={false} />);
    expect(markup).toContain('data-testid="onboarding-profile-skip"');
    expect(markup).toContain('href="/conditions"');
    expect(markup).toContain("あとで書く");
    expect(markup).not.toMatch(DISABLED_ATTRIBUTE);
    expect(markup).not.toContain('data-testid="onboarding-profile-next"');
  });

  it("explains that one work or education entry suffices when materials are missing", () => {
    const markup = render(<OnboardingProfileFooter onboarded={false} hasProfileMaterial={false} />);
    expect(markup).toContain('data-testid="onboarding-profile-skip-note"');
    // Full-text pin of `onboarding:profileFooter.skipNote` (ja): the sentence
    // enumerates the material vocabulary by hand — see the identity pin in
    // packages/schema/src/candidate-profile-match-readiness.test.ts.
    expect(markup).toContain("職歴または学歴を書くと「次へ」に変わります。");
  });

  it("shows the primary next link with structured entries", () => {
    const markup = render(<OnboardingProfileFooter onboarded={false} hasProfileMaterial={true} />);
    expect(markup).toContain('data-testid="onboarding-profile-next"');
    expect(markup).toContain('href="/conditions"');
    expect(markup).toContain(">次へ<");
    expect(markup).not.toContain('data-testid="onboarding-profile-skip"');
    expect(markup).not.toContain("探し始めません");
    // Once material is in, say that it can be edited later, anytime.
    expect(markup).toContain("後からいつでも編集できます。");
  });

  it("omits the forward footer when editing after onboarding", () => {
    expect(render(<OnboardingProfileFooter onboarded={true} hasProfileMaterial={true} />)).toBe("");
    expect(render(<OnboardingProfileFooter onboarded={true} hasProfileMaterial={false} />)).toBe(
      "",
    );
  });
});

describe("optional preferences onboarding footer", () => {
  it("offers an active defer link to /ready without a disabled button when location is missing", () => {
    const markup = render(
      <OnboardingConditionsFooter onboarded={false} hasDesiredLocations={false} />,
    );
    expect(markup).toContain('data-testid="onboarding-conditions-skip"');
    expect(markup).toContain('data-testid="onboarding-conditions-skip-note"');
    expect(markup).toContain('href="/ready"');
    expect(markup).toContain("あとで設定する");
    expect(markup).toContain("勤務地を選ぶと「この内容ではじめる」に変わります。");
    expect(markup).not.toContain("後から設定できます。");
    expect(markup).not.toMatch(DISABLED_ATTRIBUTE);
    expect(markup).not.toContain('data-testid="onboarding-conditions-next"');
    expect(markup).not.toContain('data-testid="onboarding-conditions-note"');
    expect(markup).not.toContain("この内容ではじめる<");
    // The revised Japanese sentence contains the original as a substring, so
    // this assertion rules out both versions when no location is selected.
    expect(markup).not.toContain("いつでも編集できます。");
  });

  it("keeps the start link to /ready enabled with a location", () => {
    const markup = render(
      <OnboardingConditionsFooter onboarded={false} hasDesiredLocations={true} />,
    );
    expect(markup).toContain('data-testid="onboarding-conditions-next"');
    expect(markup).toContain('href="/ready"');
    expect(markup).toContain("この内容ではじめる");
    expect(markup).not.toMatch(DISABLED_ATTRIBUTE);
    expect(markup).not.toContain('data-testid="onboarding-conditions-skip"');
    expect(markup).not.toContain('data-testid="onboarding-conditions-skip-note"');
    expect(markup).not.toContain("あとで設定する");
  });

  it("uses exactly one sentence terminator for the missing-location note in all four locales", () => {
    const localesDir = join(dirname(fileURLToPath(import.meta.url)), "..", "locales");
    for (const locale of ["en", "ja", "zh-Hans", "zh-Hant"]) {
      const onboarding = JSON.parse(
        readFileSync(join(localesDir, locale, "onboarding.json"), "utf8"),
      ) as { conditionsFooter: { skipNote: string } };
      const note = onboarding.conditionsFooter.skipNote;
      expect(note.match(/[。.]/g)?.length, `${locale}:conditionsFooter.skipNote`).toBe(1);
      expect(/[。.]$/.test(note), `${locale}:conditionsFooter.skipNote ends the sentence`).toBe(
        true,
      );
    }
  });

  it("routes both paths to /ready with the 2FA branch immediately after initial consent", () => {
    for (const hasDesiredLocations of [false, true]) {
      const markup = render(
        <OnboardingConditionsFooter onboarded={false} hasDesiredLocations={hasDesiredLocations} />,
      );
      expect(markup).toContain('href="/ready"');
      expect(markup).not.toContain("security-setup");
    }
  });

  it("explains that settings can change later when a location is present", () => {
    const markup = render(
      <OnboardingConditionsFooter onboarded={false} hasDesiredLocations={true} />,
    );
    expect(markup).toContain('data-testid="onboarding-conditions-note"');
    expect(markup).toContain("後からいつでも編集できます。");
  });

  it("omits the footer after onboarding regardless of location", () => {
    expect(render(<OnboardingConditionsFooter onboarded={true} hasDesiredLocations={true} />)).toBe(
      "",
    );
    expect(
      render(<OnboardingConditionsFooter onboarded={true} hasDesiredLocations={false} />),
    ).toBe("");
  });
});

describe("validated destinations on all four forward links", () => {
  const JOB = "/search/0b5c0a52-6f0e-4a55-9f4e-0d2f6f3c9a11";
  const hrefOf = (markup: string, testid: string): string | null => {
    const at = markup.indexOf(`data-testid="${testid}"`);
    if (at === -1) return null;
    const tag = markup.slice(markup.lastIndexOf("<a", at), markup.indexOf(">", at));
    return /href="([^"]*)"/.exec(tag)?.[1] ?? null;
  };

  it("passes the same destination from both /profile links to /conditions and both /conditions links to /ready", () => {
    const encoded = encodeURIComponent(JOB);
    for (const [hasMaterial, testid] of [
      [true, "onboarding-profile-next"],
      [false, "onboarding-profile-skip"],
    ] as const) {
      const markup = render(
        <OnboardingProfileFooter
          onboarded={false}
          hasProfileMaterial={hasMaterial}
          returnTo={JOB}
        />,
      );
      expect(hrefOf(markup, testid)).toBe(`/conditions?returnTo=${encoded}`);
    }
    for (const [hasLocations, testid] of [
      [true, "onboarding-conditions-next"],
      [false, "onboarding-conditions-skip"],
    ] as const) {
      const markup = render(
        <OnboardingConditionsFooter
          onboarded={false}
          hasDesiredLocations={hasLocations}
          returnTo={JOB}
        />,
      );
      expect(hrefOf(markup, testid)).toBe(`/ready?returnTo=${encoded}`);
    }
  });

  it("uses plain hrefs for all four links when the loader returns a null destination", () => {
    for (const returnTo of [null, undefined]) {
      const extra = returnTo === undefined ? {} : { returnTo };
      expect(
        hrefOf(
          render(
            <OnboardingProfileFooter onboarded={false} hasProfileMaterial={true} {...extra} />,
          ),
          "onboarding-profile-next",
        ),
      ).toBe("/conditions");
      expect(
        hrefOf(
          render(
            <OnboardingProfileFooter onboarded={false} hasProfileMaterial={false} {...extra} />,
          ),
          "onboarding-profile-skip",
        ),
      ).toBe("/conditions");
      expect(
        hrefOf(
          render(
            <OnboardingConditionsFooter onboarded={false} hasDesiredLocations={true} {...extra} />,
          ),
          "onboarding-conditions-next",
        ),
      ).toBe("/ready");
      expect(
        hrefOf(
          render(
            <OnboardingConditionsFooter onboarded={false} hasDesiredLocations={false} {...extra} />,
          ),
          "onboarding-conditions-skip",
        ),
      ).toBe("/ready");
    }
  });
});

describe("uses shared button styling and coarse pointer targets in the onboarding bar (D-273)", () => {
  const SOLID = ["coarse-hit-height", "bg-wire-solid", "border-wire-solid", "text-wire-on-solid"];
  const OUTLINE = ["coarse-hit-height", "bg-surface", "border-border", "text-fg"];
  const cases = [
    [
      "onboarding-profile-next",
      <OnboardingProfileFooter key="a" onboarded={false} hasProfileMaterial={true} />,
      SOLID,
    ],
    [
      "onboarding-profile-skip",
      <OnboardingProfileFooter key="b" onboarded={false} hasProfileMaterial={false} />,
      OUTLINE,
    ],
    [
      "onboarding-conditions-next",
      <OnboardingConditionsFooter key="c" onboarded={false} hasDesiredLocations={true} />,
      SOLID,
    ],
    [
      "onboarding-conditions-skip",
      <OnboardingConditionsFooter key="d" onboarded={false} hasDesiredLocations={false} />,
      OUTLINE,
    ],
  ] as const;
  for (const [testId, node, face] of cases) {
    it(`${testId}`, () => {
      const markup = render(node);
      const classes = classesByTestId(markup, testId);
      for (const token of face) expect(classes).toContain(token);
      expect(markup).toMatch(new RegExp(`<a [^>]*data-testid="${testId}"`));
    });
  }
});
