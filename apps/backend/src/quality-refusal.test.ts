import { expect, it } from "vitest";
import { typedRefusal } from "./testing/quality-refusal-checks";

/** An error result as the wire carries it: the envelope rides the last content block. */
const errorResult = (envelope: unknown, isError?: boolean) => ({
  isError,
  content: [
    { type: "text", text: "synthetic prose" },
    { type: "text", text: JSON.stringify(envelope) },
  ],
});

it("requires an explicit typed refusal, not error presence or successful partial notification", () => {
  for (const code of ["refused", "forbidden", "not_found"])
    expect(
      typedRefusal(errorResult({ error: { code, reason: "synthetic", details: {} } }, true)),
    ).toBe(true);
  for (const envelope of [
    {},
    { error: null },
    { error: { code: "internal" } },
    { error: { code: "unavailable" } },
    { error: { code: "unknown" } },
    { error: { code: "refused", reason: 1 } },
    { error: { code: "refused", details: [] } },
    { notificationsPublished: false },
  ])
    expect(typedRefusal(errorResult(envelope, true))).toBe(false);
  for (const isError of [false, undefined])
    expect(typedRefusal(errorResult({ error: { code: "refused" } }, isError))).toBe(false);
  // The envelope is read off the content, never off a structured payload.
  expect(
    typedRefusal({ isError: true, content: [], structuredContent: { error: { code: "refused" } } }),
  ).toBe(false);
});
