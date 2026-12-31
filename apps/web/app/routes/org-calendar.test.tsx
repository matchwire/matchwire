import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import type { Route } from "./+types/org-calendar";
import OrgCalendarPage from "./org-calendar";

/**
 * The SSR pass is the frame's skeleton (the calendar measures its viewport
 * and mounts post-hydration only): page chrome + placeholder blocks, and
 * nothing of the retired form page (slot list, date/time inputs, copy-week,
 * the 340px usage rail). Integration tests cover the loader and action; the
 * interaction tests cover the calendar and the team view.
 */

type LoaderData = Route.ComponentProps["loaderData"];

function renderOrgCalendar(overrides: Partial<LoaderData> = {}): string {
  const data: LoaderData = {
    metaTitle: "Calendar — matchwire",
    slots: [],
    timeZone: "Asia/Tokyo",
    interviews: [],
    team: { members: [], interviews: [] },
    calendar: { configured: false, live: false, expired: false },
    ...overrides,
  } as LoaderData;
  const Stub = createRoutesStub([
    {
      path: "/org/calendar",
      Component: () => (
        <OrgCalendarPage {...({ loaderData: data } as unknown as Route.ComponentProps)} />
      ),
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/org/calendar"]} />
    </I18nextProvider>,
  );
}

describe("/org/calendar SSR (the pre-hydration skeleton)", () => {
  it("renders the page chrome and the frame skeleton — no calendar, no retired form", () => {
    const markup = renderOrgCalendar();
    expect(markup).toContain("カレンダー");
    expect(markup).toContain("空き時間を登録すると、面接の枠の提案に使われます。");
    expect(markup).toContain(
      "候補者の合意した枠とこの空きを突き合わせて、面接の枠の候補を示します。",
    );
    expect(markup).toContain('data-testid="availability-skeleton"');
    // The calendar is hydration-only; SSR carries none of it.
    expect(markup).not.toContain('data-testid="availability-calendar"');
  });

  it("the one-column canvas is the candidate calendar's (no 340px rail grid)", () => {
    const markup = renderOrgCalendar();
    expect(markup).toContain('class="mx-auto w-full max-w-shell"');
    expect(markup).not.toContain("340px");
  });

  it("data does not change the SSR pass — the skeleton stands regardless", () => {
    const markup = renderOrgCalendar({
      team: {
        members: [
          {
            personId: "22222222-2222-4222-8222-222222222222",
            name: "Minoru Kotani",
            avatarUrl: null,
          },
        ],
        interviews: [],
      },
    });
    expect(markup).toContain('data-testid="availability-skeleton"');
    // The team view is a post-hydration face; SSR never carries the table.
    expect(markup).not.toContain('data-testid="org-calendar-team-table"');
  });
});
