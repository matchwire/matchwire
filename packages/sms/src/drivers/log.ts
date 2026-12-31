import type { SendSmsInput, SmsSendResult } from "../types";

/**
 * The development/test driver — the mailpit of this tap: every send is fully
 * visible in the structured log line and always succeeds. Destination and
 * body are JSON-quoted so an externally controlled value cannot forge or
 * break the line.
 */
export function sendViaLog(input: SendSmsInput): SmsSendResult {
  console.info(
    `sms:log to=${JSON.stringify(input.to)} purpose=${input.purpose} body=${JSON.stringify(input.body)}`,
  );
  return { status: "sent", provider: "log" };
}
