import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { TopicRow } from "./thread-topic-row";

/**
 * Under the chat heading, show “Topic: {title}” as a Tier1 chip (D-057).
 * Show “Earlier: A · B” only after a change of topic, nothing at
 * all for a subjectless chat, the gone-job placeholder for a topic whose
 * job row is gone, and the row's own copy as the topic for an entry that
 * predates the topic history.
 */

const render = (element: React.ReactElement) =>
  renderToStaticMarkup(<I18nextProvider i18n={jaTestInstance()}>{element}</I18nextProvider>);

const topic = (jobId: string, jobTitle: string | null) => ({
  kind: "job" as const,
  jobId,
  jobTitle,
  jobPublished: true,
  openedAt: "2026-07-09T00:00:00Z",
});

describe("TopicRow", () => {
  it("shows a topic chip and prior topics newest first separated by middle dots", () => {
    const markup = render(
      <TopicRow
        ns="interestRoom"
        entry={{
          jobId: "b",
          jobTitle: "B",
          jobPublished: true,
          topic: topic("b", "B"),
          earlierTopics: [topic("c", "C"), topic("a", "A")],
        }}
        testIdPrefix="conversation"
      />,
    );
    expect(markup).toMatch(/data-testid="conversation-topic"[^>]*>話題: B</);
    expect(markup).toMatch(/data-testid="conversation-earlier-topics"[^>]*>これまで: C・A</);
  });

  it("omits the history line without prior topics", () => {
    const markup = render(
      <TopicRow
        ns="messages"
        entry={{
          jobId: "b",
          jobTitle: "B",
          jobPublished: true,
          topic: topic("b", "B"),
          earlierTopics: [],
        }}
        testIdPrefix="thread"
      />,
    );
    expect(markup).toContain('data-testid="thread-topic"');
    expect(markup).not.toContain("thread-earlier-topics");
  });

  it("omits the entire topic row for conversations without a subject", () => {
    const markup = render(
      <TopicRow
        ns="messages"
        entry={{ jobId: null, jobTitle: null, jobPublished: false, topic: null, earlierTopics: [] }}
        testIdPrefix="thread"
      />,
    );
    expect(markup).toBe("");
  });

  it("uses the fallback for removed jobs and derives topics from snapshots without history", () => {
    expect(
      render(
        <TopicRow
          ns="interestRoom"
          entry={{ jobId: "x", jobTitle: null, jobPublished: false, topic: topic("x", null) }}
          testIdPrefix="conversation"
        />,
      ),
    ).toContain("話題: 求人情報なし");
    expect(
      render(
        <TopicRow
          ns="interestRoom"
          entry={{ jobId: "y", jobTitle: "Y", jobPublished: true }}
          testIdPrefix="conversation"
        />,
      ),
    ).toContain("話題: Y");
  });
});

describe("TopicRow — the agreed terms as a topic (ADR-0229)", () => {
  const agreement = {
    kind: "agreement" as const,
    agreementId: "ag-1",
    openedAt: "2026-07-10T00:00:00Z",
  };

  it("shows agreed terms as the topic even with null jobId", () => {
    const markup = render(
      <TopicRow
        ns="messages"
        entry={{
          jobId: null,
          jobTitle: null,
          jobPublished: false,
          topic: agreement,
          earlierTopics: [topic("a", "A")],
        }}
        testIdPrefix="thread"
      />,
    );
    expect(markup).toMatch(/data-testid="thread-topic"[^>]*>話題: 合意した条件</);
    expect(markup).toMatch(/data-testid="thread-earlier-topics"[^>]*>これまで: A</);
  });

  it("includes previous agreed terms after switching to a job topic", () => {
    const markup = render(
      <TopicRow
        ns="interestRoom"
        entry={{
          jobId: "b",
          jobTitle: "B",
          jobPublished: true,
          topic: topic("b", "B"),
          earlierTopics: [agreement, topic("a", "A")],
        }}
        testIdPrefix="conversation"
      />,
    );
    expect(markup).toMatch(/data-testid="conversation-topic"[^>]*>話題: B</);
    expect(markup).toMatch(
      /data-testid="conversation-earlier-topics"[^>]*>これまで: 合意した条件・A</,
    );
  });
});
