import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

/**
 * /org/signup is unauthenticated and `/api/companies` requires a session, so
 * the signup company-name field stays a plain input: wiring the typeahead
 * there would open the candidate-derived aggregate anonymously.
 */
it("keeps company name as a plain input without typeahead search on registration (AC6)", () => {
  const source = readFileSync(new URL("./org-signup.tsx", import.meta.url), "utf8");
  expect(source).not.toContain("searchPath");
  expect(source).not.toContain("TermCombobox");
  // Anti-vacuity: the scan read the real signup form, not an empty file.
  expect(source).toContain('name="companyName"');
});
