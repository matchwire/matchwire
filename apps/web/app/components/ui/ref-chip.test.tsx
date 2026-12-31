import { describe, expect, it } from "vitest";
import { FOCUS_RING } from "./cn";
import { renderJa } from "./i18n.test-helper";
import { JobRefChip, PersonRefChip } from "./ref-chip";

describe("ref-chip", () => {
  const focusToken = FOCUS_RING.split(" ").find((c) => c.startsWith("focus-visible:"));

  it("PersonRefChip renders a button with the name, the initials avatar and the open label", () => {
    const markup = renderJa(<PersonRefChip name="Taro Candidate" avatarUrl={null} />);
    expect(markup).toContain('type="button"');
    expect(markup).toContain('aria-label="Taro Candidateさんのくわしい情報を開く"');
    expect(markup).toContain('data-testid="person-chip-initial"');
    expect(markup).toContain("Taro Candidate");
    expect(focusToken).toBeDefined();
    expect(markup).toContain(focusToken as string);
  });

  it("PersonRefChip renders the avatar image when a URL is given", () => {
    const markup = renderJa(
      <PersonRefChip name="Taro Candidate" avatarUrl="https://cdn.example/avatar.png" />,
    );
    expect(markup).toContain('data-testid="person-chip-image"');
    expect(markup).not.toContain('data-testid="person-chip-initial"');
  });

  /** The class list of the first tag named `tag` in `markup` (so `border-0` never reads as `border`). */
  const classesOf = (markup: string, tag: string, from = 0): string[] => {
    const at = markup.indexOf(`<${tag}`, from);
    const open = markup.slice(at, markup.indexOf(">", at));
    return (open.match(/class="([^"]*)"/)?.[1] ?? "").split(" ");
  };

  it("the button is the coarse target and the pill is a span inside it (D-207)", () => {
    const markup = renderJa(
      <PersonRefChip name="Taro Candidate" avatarUrl={null} className="caller-class" />,
    );
    const button = classesOf(markup, "button");
    expect(button).toContain("coarse-hit-target");
    expect(button).toContain("group");
    expect(button).toContain("p-0");
    expect(button).toContain("caller-class");
    expect(button).toContain(focusToken as string);
    for (const face of ["border", "border-border", "bg-surface", "py-0.5", "pr-2.5", "pl-1"]) {
      expect(button, face).not.toContain(face);
    }
    const buttonOpen = markup.slice(0, markup.indexOf(">"));
    expect(buttonOpen).toContain('aria-label="Taro Candidateさんのくわしい情報を開く"');
    expect(buttonOpen).toContain('data-testid="person-ref-chip"');
    const pill = classesOf(markup, "span", markup.indexOf(">"));
    for (const face of [
      "rounded-full",
      "border",
      "border-border",
      "bg-surface",
      "py-0.5",
      "pr-2.5",
      "pl-1",
      "group-hover:border-wire",
    ]) {
      expect(pill, face).toContain(face);
    }
    expect(pill).not.toContain("coarse-hit-target");
    expect(pill).not.toContain(focusToken as string);
  });

  it("JobRefChip keeps its wider left padding on the pill, not the button", () => {
    const markup = renderJa(<JobRefChip title="Backend Engineer" />);
    expect(classesOf(markup, "button")).not.toContain("pl-2.5");
    expect(classesOf(markup, "span", markup.indexOf(">"))).toContain("pl-2.5");
  });

  it("JobRefChip renders a button with the title and the open label", () => {
    const markup = renderJa(<JobRefChip title="Backend Engineer" />);
    expect(markup).toContain('type="button"');
    expect(markup).toContain('aria-label="Backend Engineerのくわしい情報を開く"');
    expect(markup).toContain("Backend Engineer");
    expect(markup).toContain(focusToken as string);
  });
});
