import type { AvailabilitySlotOutput } from "@matchwire/schema";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import type { Route } from "./+types/calendar";
import AvailabilityPanel from "./calendar";

/**
 * The SSR pass is the frame's skeleton (the calendar measures its viewport
 * and mounts post-hydration only): intro copy + placeholder blocks, and
 * nothing of the retired no-JS form. Integration tests cover the loader and
 * action; the interaction tests cover the calendar.
 */

const slot = (overrides: Partial<AvailabilitySlotOutput> = {}): AvailabilitySlotOutput => ({
  id: "11111111-1111-4111-8111-111111111111",
  personId: "22222222-2222-4222-8222-222222222222",
  startsAt: new Date("2026-07-16T10:00:00Z"),
  endsAt: new Date("2026-07-16T12:00:00Z"),
  source: "manual",
  createdAt: new Date("2026-07-13T00:00:00Z"),
  ...overrides,
});

function renderAvailability(loaderData: {
  slots: AvailabilitySlotOutput[];
  timeZone: string | null;
}): string {
  const data = {
    metaTitle: "Calendar — matchwire",
    leadTime: null,
    interviews: [],
    calendar: { configured: false, live: false, expired: false },
    ...loaderData,
  };
  const Stub = createRoutesStub([
    {
      path: "/availability",
      Component: () => (
        <AvailabilityPanel {...({ loaderData: data } as unknown as Route.ComponentProps)} />
      ),
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/availability"]} />
    </I18nextProvider>,
  );
}

describe("/availability SSR (the pre-hydration skeleton)", () => {
  it("renders the concise agent intro and the frame skeleton — no page subtitle or legacy form", () => {
    const markup = renderAvailability({ slots: [], timeZone: "Asia/Tokyo" });
    expect(markup).not.toContain("実際に空いている日時を登録します。");
    expect(markup).toContain("空いている日時を登録すれば、面談の日程はその中で調整されます。");
    expect(markup).toContain('data-testid="availability-skeleton"');
    // The calendar is hydration-only; SSR carries none of it.
    expect(markup).not.toContain('data-testid="availability-calendar"');
    expect(markup).not.toContain('data-testid="availability-slots"');
  });

  it("slots do not change the SSR pass — the skeleton stands regardless of data", () => {
    const markup = renderAvailability({ slots: [slot()], timeZone: "Asia/Tokyo" });
    expect(markup).toContain('data-testid="availability-skeleton"');
    expect(markup).not.toContain("availability-slot-1");
    expect(markup).not.toContain("削除する");
  });
});
