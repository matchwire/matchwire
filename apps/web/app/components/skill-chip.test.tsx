import { skillProficiencyTierLabel } from "@matchwire/schema";
import type { i18n } from "i18next";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { describe, expect, it } from "vitest";
import { enTestInstance, jaTestInstance } from "../i18n/test-instance";
import { SkillChip } from "./skill-chip";

function render(instance: i18n, props: Parameters<typeof SkillChip>[0]): string {
  return renderToStaticMarkup(
    <I18nextProvider i18n={instance}>
      <SkillChip {...props} />
    </I18nextProvider>,
  );
}

function textOf(markup: string): string {
  return markup.replace(/<[^>]+>/g, "");
}

describe("SkillChip", () => {
  it("looks up localized schema labels for level 4 in Japanese and English (AC3)", () => {
    const ja = render(jaTestInstance(), {
      name: "TypeScript",
      proficiencyLevel: 6,
      tierTestId: "tier",
    });
    expect(ja).toContain('data-testid="tier"');
    expect(ja).toContain(skillProficiencyTierLabel(6, "ja"));
    expect(ja).toContain("4 — 主導・助言");
    const en = render(enTestInstance(), {
      name: "TypeScript",
      proficiencyLevel: 6,
      tierTestId: "tier",
    });
    expect(en).toContain(skillProficiencyTierLabel(6, "en"));
    expect(en).toContain("4 — Lead and advise");
    expect(en).not.toContain("主導");
  });

  it("places name, keywords and muted level in one wrapping flex chip", () => {
    const markup = render(jaTestInstance(), {
      name: "TypeScript",
      keywords: ["React", "Node.js"],
      proficiencyLevel: 6,
      tierTestId: "tier",
    });
    expect(textOf(markup)).toBe("TypeScript（React・Node.js）4 — 主導・助言");
    // D-259: the chip folds between its items (`flex-wrap`), and the tier span
    // wears no `shrink-0` — it drops to the next line whole instead of shrinking.
    expect(markup).toMatch(/<span class="text-fg-muted" data-testid="tier">4 — 主導・助言<\/span>/);
    expect(markup).not.toContain("shrink-0");
    expect(markup).toContain("bg-ink-tint");
    expect(markup).toContain("flex-wrap");
    expect(markup).toContain("whitespace-normal");
    expect(markup).toContain("max-w-full");
    expect(markup).not.toContain("whitespace-nowrap");
    // D-310: the name and keywords fold anywhere inside their own element, ahead
    // of the tier in the DOM; the tier's span never wears the class.
    expect(markup).toMatch(
      /^<span class="[^"]*"><span class="wrap-anywhere">TypeScript（React・Node\.js）<\/span><span class="text-fg-muted" data-testid="tier">/,
    );
    expect(markup.match(/wrap-anywhere/g)).toHaveLength(1);
  });

  it("wraps names without a level using wrap-anywhere without the level span or flex-wrap (D-310)", () => {
    const markup = render(jaTestInstance(), { name: "PostgreSQL", tierTestId: "tier" });
    expect(markup).toBe(
      '<span class="inline-flex items-center gap-chip rounded-full px-2.5 py-px text-meta max-w-full whitespace-normal bg-ink-tint text-fg"><span class="wrap-anywhere">PostgreSQL</span></span>',
    );
    expect(markup).not.toContain("flex-wrap");
    expect(markup).not.toContain("whitespace-nowrap");
    const withKeywords = render(jaTestInstance(), { name: "PostgreSQL", keywords: ["PL/pgSQL"] });
    expect(withKeywords).toContain('<span class="wrap-anywhere">PostgreSQL（PL/pgSQL）</span>');
  });

  it("maps mw7 levels 1 through 7 to 1,2,3,3,4,4,5 with localized labels for 2 and 7", () => {
    expect(textOf(render(jaTestInstance(), { name: "Go", proficiencyLevel: 2 }))).toBe(
      "Go2 — 指示のもとで遂行",
    );
    expect(textOf(render(jaTestInstance(), { name: "Go", proficiencyLevel: 7 }))).toBe(
      "Go5 — 推進・指導",
    );
  });
});
