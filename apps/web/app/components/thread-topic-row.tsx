import { useTranslation } from "react-i18next";
import {
  earlierTopicsLine,
  type TopicNamespace,
  type TopicViewLike,
  topicOf,
  topicTitle,
} from "./thread-topic-labels";
import { Chip } from "./ui/chip";

/**
 * The topic row under a chat's heading, shared by both realms: Topic: {topic}
 * as a Tier1 chip (the job is an opportunity attribute) and, only when the
 * chat has been elsewhere, a muted list of previous topics. A subjectless
 * chat renders nothing — no "Topic: —". Design ledger D-057.
 */
export function TopicRow({
  ns,
  entry,
  testIdPrefix,
}: {
  ns: TopicNamespace;
  /** The inbox entry (candidate room or employer thread); its topic fold, or the row's copy. */
  entry: Parameters<typeof topicOf>[0] & { earlierTopics?: readonly TopicViewLike[] };
  /** `conversation` → `conversation-topic` / `conversation-earlier-topics`. */
  testIdPrefix: string;
}) {
  const { t } = useTranslation(ns);
  const topic = topicOf(entry);
  if (topic === null) return null;
  const earlier = entry.earlierTopics ?? [];
  return (
    <div
      className="flex flex-wrap items-center gap-x-2 gap-y-1"
      data-testid={`${testIdPrefix}-topic-row`}
    >
      <Chip tier={1} wrap className="wrap-anywhere" data-testid={`${testIdPrefix}-topic`}>
        {topicTitle(t, ns, topic)}
      </Chip>
      {earlier.length > 0 ? (
        <span
          className="wrap-anywhere text-fg-faint text-meta"
          data-testid={`${testIdPrefix}-earlier-topics`}
        >
          {earlierTopicsLine(t, ns, earlier)}
        </span>
      ) : null}
    </div>
  );
}
