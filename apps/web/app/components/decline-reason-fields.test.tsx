import { describe, expect, it } from "vitest";
import { renderJa } from "./ui/i18n.test-helper";
import { DeclineReasonFields, EMPTY_DECLINE_REASON } from "./decline-reason-fields";

describe("DeclineReasonFields", () => {
  it("links the reason note to a persistent hint with aria-describedby independently of its placeholder", () => {
    const markup = renderJa(
      <DeclineReasonFields value={EMPTY_DECLINE_REASON} onChange={() => undefined} />,
    );
    const textarea = markup.match(/<textarea[^>]*data-testid="decision-decline-note"[^>]*>/)?.[0];
    const describedBy = textarea?.match(/aria-describedby="([^"]+)"/)?.[1];
    expect(describedBy).toBeDefined();
    expect(markup).toContain(`id="${describedBy}"`);
    expect(markup).toContain("判断の根拠を具体的に残してください");
  });
});
