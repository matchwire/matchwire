import { deleteSmsRecordEnvelope } from "@matchwire/schema";
import { deleteSmsRecord } from "@matchwire/sms";
import type { Task } from "graphile-worker";

/**
 * Delete one message's record at the SMS provider (`sms:delete_provider_record`,
 * ADR-0092): the erasure of a person, or the closing of a candidate account,
 * enqueued this job in its own transaction. Every failure throws — a missing
 * permission and an unset provider too — so Graphile's backoff tries again
 * and a spent budget stays in the queue for `queue:exhausted_jobs` to count: a
 * request to delete never goes stale the way a send does. The task reads no
 * row: the id in the payload is all that is left of the message here.
 */
export const deleteSmsRecordTask: Task = async (rawPayload) => {
  const { providerMessageId } = deleteSmsRecordEnvelope.parse(rawPayload);
  await deleteSmsRecord(providerMessageId);
};
