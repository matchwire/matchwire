import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { STANDALONE_LINK_BOX } from "../testing/tag-classes";
import { IntentFailureBanner } from "./profile-entry-form";

/** The refused save's summary: one line per field, a link to the field where the form names one. */
function renderSummary(fieldTargets: Readonly<Record<string, string>>): string {
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <IntentFailureBanner
        failure={{
          fieldErrors: [
            { path: "basics.name", message: "Enter your name." },
            { path: "basics.summary", message: "Summary too long." },
          ],
        }}
        testId="probe"
        fieldTargets={fieldTargets}
      />
    </I18nextProvider>,
  );
}

describe("IntentFailureBanner summary links", () => {
  it("gives field-specific links their own 44px row and leaves general errors as text (D-212)", () => {
    const markup = renderSummary({ name: "basics-name-input" });
    const links = markup.match(/<a [^>]*>/g) ?? [];
    expect(links).toHaveLength(1);
    expect(links[0]).toContain('href="#profile-invalid-basics-name-input"');
    const classes = /class="([^"]*)"/.exec(links[0] ?? "")?.[1]?.split(/\s+/);
    expect(classes).toEqual(expect.arrayContaining([...STANDALONE_LINK_BOX]));
    expect(markup).toContain("<li>Summary too long.</li>");
  });
});
