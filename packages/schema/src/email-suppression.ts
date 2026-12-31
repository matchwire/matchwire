import { z } from "zod";

/**
 * Email-suppression vocabulary (ADR-0124): why an address is on the
 * suppression ledger. Only DEFINITIVE provider verdicts join — a permanent
 * (hard) bounce or a recipient spam complaint. Transient failures never
 * suppress; they stay with the delivery-time retry machinery (ADR-0106).
 */
export const emailSuppressionReasonSchema = z
  .enum(["hard_bounce", "complaint"])
  .describe(
    'Why the address is suppressed: "hard_bounce" (provider-reported permanent ' +
      'delivery failure) or "complaint" (recipient reported the mail as spam).',
  );
export type EmailSuppressionReason = z.infer<typeof emailSuppressionReasonSchema>;
