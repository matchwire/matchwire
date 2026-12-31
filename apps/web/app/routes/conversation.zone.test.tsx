import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import type { Route } from "./+types/conversation";
import ConversationPage from "./conversation";

/**
 * Scout message timestamps intentionally use the device zone and current locale.
 * This test pins Asia/Tokyo; the base render suite retains the SSR UTC fallback.
 */

vi.mock("../lib/use-device-time-zone", () => ({
  useDeviceTimeZone: () => "Asia/Tokyo",
}));

const THREAD_ID = "44444444-4444-4444-8444-444444444444";
// 2026-08-01T10:00:00Z = 8/1 19:00 JST.
const INSTANT = "2026-08-01T10:00:00.000Z";

function renderRoom(): string {
  const loaderData = {
    metaTitle: "Chat — matchwire",
    detail: {
      threadId: THREAD_ID,
      jobId: null,
      jobTitle: null,
      jobPublished: false,
      counterpartName: "Acme Recruiter",
      companyName: "Acme Ltd.",
      messageCount: 1,
      latestMessageAt: INSTANT,
      snippet: null,
      receivedAt: INSTANT,
      triage: { mine: {}, employerInterested: false, mutual: false },
      triageState: "none",
      messages: [
        {
          id: "55555555-5555-4555-8555-000000000001",
          senderPersonId: "11111111-1111-4111-8111-111111111111",
          origin: "human" as const,
          body: "I reviewed your background.",
          createdAt: INSTANT,
          senderName: "Acme Recruiter",
          senderRole: "employer" as const,
        },
      ],
    },
    events: [],
    job: null,
    engagement: null,
    shareEndsAt: null,
    slotDecisionRef: null,
    confirmDecisionRef: null,
  };
  const Stub = createRoutesStub([
    {
      path: "/conversations/:threadId",
      Component: () => (
        <ConversationPage {...({ loaderData } as unknown as Route.ComponentProps)} />
      ),
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={[`/conversations/${THREAD_ID}`]} />
    </I18nextProvider>,
  );
}

describe("scout room message times in the device zone", () => {
  it("shows 19:00 in Asia/Tokyo instead of 10:00 UTC", () => {
    const markup = renderRoom();
    expect(markup).toContain("2026/08/01 19:00");
    expect(markup).not.toContain("2026/08/01 10:00");
  });
});
