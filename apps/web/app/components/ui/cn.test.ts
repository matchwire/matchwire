import { describe, expect, it } from "vitest";
import { cn, FOCUS_RING, STANDALONE_LINK_CLASSES } from "./cn";

/**
 * cn() must understand the @theme vocabulary; the §10 type-scale
 * steps are font sizes (never conflict with text colors) and the §2 radius
 * bands merge as radii. A misclassification here silently drops classes in
 * every primitive, so the merge table is pinned.
 */
describe("cn", () => {
  it("keeps a text color and a type-scale step side by side", () => {
    expect(cn("text-fg", "text-body")).toBe("text-fg text-body");
    expect(cn("text-body", "text-fg-muted")).toBe("text-body text-fg-muted");
  });

  it("merges conflicting type-scale steps to the last one", () => {
    expect(cn("text-body", "text-meta")).toBe("text-meta");
  });

  it("merges conflicting text colors to the last one", () => {
    expect(cn("text-fg", "text-error-text")).toBe("text-error-text");
  });

  it("merges the §2 radius bands as one group", () => {
    expect(cn("rounded-card", "rounded-input")).toBe("rounded-input");
  });

  it("merges conflicting surfaces to the last one", () => {
    expect(cn("bg-surface", "bg-ink-tint")).toBe("bg-ink-tint");
  });

  it("passes clsx conditionals through", () => {
    expect(cn("border", undefined, false, "bg-surface")).toBe("border bg-surface");
  });
});

/**
 * The one home of a standalone text link's hit box (D-212): the face
 * utility, the coarse 44 class, the box that lets the min-size take, the
 * radius the focus ring rounds to, and the ring itself — every class, so a
 * consumer that adds a size step keeps all of them.
 */
describe("STANDALONE_LINK_CLASSES", () => {
  it("carries the inline-link face, the coarse hit box, inline-flex centring, the input radius and the focus ring", () => {
    const classes = STANDALONE_LINK_CLASSES.split(" ");
    for (const needed of [
      "inline-link",
      "coarse-hit-target",
      "inline-flex",
      "items-center",
      "rounded-input",
      ...FOCUS_RING.split(" "),
    ])
      expect(classes).toContain(needed);
  });

  it("keeps every class when a consumer appends a type-scale step", () => {
    const withStep = cn(STANDALONE_LINK_CLASSES, "text-meta").split(" ");
    for (const kept of STANDALONE_LINK_CLASSES.split(" ")) expect(withStep).toContain(kept);
    expect(withStep).toContain("text-meta");
  });
});
