import type { TFunction } from "i18next";
import { jobGoneLabel } from "./message-labels";

/** A job as the chat's topic, as both inboxes carry it (`ThreadJobTopicView` of the read model, serialized). */
export interface TopicLike {
  kind?: "job";
  jobId: string;
  jobTitle: string | null;
  jobPublished: boolean;
}

/**
 * Any topic of a chat as the read model carries it (`ThreadTopicView`,
 * serialized): a job, or the agreed terms (ADR-0229). The rows below word
 * job topics; the agreed-terms wording is the chat layer's.
 */
export type TopicViewLike = TopicLike | { kind: "agreement"; agreementId: string };

/** The job topic, or null when the topic is not a job. */
export function jobTopicOf(topic: TopicViewLike | null | undefined): TopicLike | null {
  return topic == null || topic.kind === "agreement" ? null : topic;
}

/** The namespace whose `thread.topic.*` keys word the row: the candidate room or the employer thread. */
export type TopicNamespace = "interestRoom" | "messages";

/** The name a topic goes by in a line: the job's title (or the gone-job placeholder), or Agreed terms (ADR-0229). */
function topicName(t: TFunction, ns: TopicNamespace, topic: TopicViewLike): string {
  return topic.kind === "agreement"
    ? t(`${ns}:thread.topicAgreedTerms`)
    : (topic.jobTitle ?? jobGoneLabel(t));
}

/** Topic: {topic} — the current topic: the job, the gone-job placeholder, or the agreed terms. */
export function topicTitle(t: TFunction, ns: TopicNamespace, topic: TopicViewLike): string {
  return t(`${ns}:thread.topic.current`, { title: topicName(t, ns, topic) });
}

/**
 * Show earlier topics newest first using the separator for the current locale.
 * Return an empty string when there are none so the caller can omit the line.
 */
export function earlierTopicsLine(
  t: TFunction,
  ns: TopicNamespace,
  topics: readonly TopicViewLike[],
): string {
  if (topics.length === 0) return "";
  // The separator is copy too (the interpunct in Japanese, a comma in
  // English), so it rides the catalog with the line it joins. The agreed
  // terms are one entry like any job (Previously: Agreed terms).
  return t(`${ns}:thread.topic.earlier`, {
    titles: topics.map((topic) => topicName(t, ns, topic)).join(t(`${ns}:thread.topic.joiner`)),
  });
}

/**
 * The topic an inbox entry shows: its folded `topic` (a job, or the agreed
 * terms), or — for a row that predates the topic history (a raw seed, an
 * old fixture) — the copy on the row itself. A subjectless chat (no topic,
 * no job axis) is `null`: no row at all.
 */
export function topicOf(entry: {
  jobId: string | null;
  jobTitle: string | null;
  jobPublished: boolean;
  topic?: TopicViewLike | null;
}): TopicViewLike | null {
  if (entry.topic != null) return entry.topic;
  if (entry.jobId === null) return null;
  return { jobId: entry.jobId, jobTitle: entry.jobTitle, jobPublished: entry.jobPublished };
}
