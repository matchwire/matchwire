/**
 * An interest record's door: which chat the person's interest in a job leads
 * to. One chat per candidate–company pair (product canon §3 6.) — every job the
 * chat has had as a topic, current or earlier, points at the SAME thread, so
 * a record on an earlier topic keeps its door after the chat has moved
 * on. The copy on the entry (`jobId`) is the current topic and rides along
 * for a chat whose history has not been written yet.
 */
export function interestThreadDoors(
  inbox: readonly {
    threadId: string;
    jobId: string | null;
    topic: Topic | null;
    earlierTopics: readonly Topic[];
  }[],
): Record<string, string> {
  return Object.fromEntries(
    inbox.flatMap((entry) =>
      [entry.jobId, jobOf(entry.topic), ...entry.earlierTopics.map(jobOf)]
        .filter((jobId): jobId is string => typeof jobId === "string")
        .map((jobId) => [jobId, entry.threadId] as const),
    ),
  );
}

/** A chat's topic: a job, or the agreed terms (which name no job — ADR-0229). */
type Topic = { kind?: "job"; jobId: string } | { kind: "agreement" };

function jobOf(topic: Topic | null): string | null {
  return topic === null || topic.kind === "agreement" ? null : topic.jobId;
}
