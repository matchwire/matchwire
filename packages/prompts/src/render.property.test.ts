import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { renderPrompt } from "./render";

// Valid `{{word}}` keys, and values that don't themselves contain placeholders.
const keyArb = fc.stringMatching(/^[a-z][a-z0-9_]{0,10}$/);

function hasNoPlaceholder(s: string) {
  return !s.includes("{{") && !s.includes("}}");
}

const valueArb = fc.string().filter((s) => hasNoPlaceholder(s));

describe("renderPrompt (properties)", () => {
  it("substitutes every referenced key and leaves no placeholder behind", () => {
    fc.assert(
      fc.property(fc.dictionary(keyArb, valueArb), (vars) => {
        const template = Object.keys(vars)
          .map((k) => `{{${k}}}`)
          .join("|");
        const out = renderPrompt(template, vars);
        expect(out).not.toMatch(/\{\{\s*\w+\s*\}\}/);
        for (const value of Object.values(vars)) expect(out.includes(value)).toBe(true);
      }),
    );
  });

  it("throws when any referenced key is absent from vars", () => {
    fc.assert(
      fc.property(keyArb, (key) => {
        expect(() => renderPrompt(`{{${key}}}`, {})).toThrow(/missing variable/);
      }),
    );
  });
});
