// Names and shapes only, with no import: every module that speaks of a delivery world reads
// them here, and none of them is pulled into a process start graph by doing so.

/** The one https name a delivery world's webhook endpoint carries; `.test` never resolves. */
export const QUALITY_WEBHOOK_ORIGIN = "https://hook-quality.test";
/** The loopback sinks one delivery world owns, by port. */
export type QualityDelivery = { mailPort: number; webhookPort: number };
/**
 * The only product tasks a delivery world's worker runs: the three channel deliveries and
 * the two interview scans that publish through them. Pinned here by name.
 */
export const DELIVERY_TASKS = [
  "notifications:deliver_email",
  "notifications:deliver_person_webhook",
  "notifications:deliver_sms",
  "notifications:interview_reminder",
  "notifications:interview_slot_nudge",
] as const;
