import { z } from "zod";

/**
 * The agreement vocabulary (ADR-0229): a candidate and a company agreed on
 * terms independently of any job posting. The company records the FACT in
 * the pair's chat; the person answers in Decisions; a "proceed" turns the
 * chat's topic into the agreement. Nothing of the terms is ever recorded —
 * matchwire does not read or judge the discussion (product canon §2, §3 6.).
 * The `agreements` row is mutable current state (the answer is written once,
 * in place), not capture; both value sets below are persisted and extend
 * additively (the column CHECKs move with them). The stored answer holds one
 * more value that is never the person's and never on a wire — `lapsed`, the
 * sharing-end clock's, `packages/db`'s `AgreementRecordAnswer`.
 */

/**
 * Where an agreement record came from. `chat` = the company's move in the
 * pair's chat (the record answers "proceed" / "decline" in Decisions);
 * `proposal` = the company's proposal of terms independent of any job
 * posting. The person answers in Decisions. Interest opens a chat or
 * changes the topic of the existing chat to the agreed terms.
 */
export const AGREEMENT_ORIGINS = ["chat", "proposal"] as const;
export const agreementOriginSchema = z
  .enum(AGREEMENT_ORIGINS)
  .describe(
    'Where the record came from: "chat" (the company recorded it in the pair\'s chat) or "proposal" (the company proposed terms independent of any job posting with or without an open chat).',
  );
export type AgreementOrigin = z.infer<typeof agreementOriginSchema>;

/**
 * The person's answer: `proceed` (the chat's topic becomes the agreed terms;
 * history keeps the one sentence that the agreement is independent of any
 * posting) or `decline` (records nothing in history).
 */
export const AGREEMENT_ANSWERS = ["proceed", "decline"] as const;
export const agreementAnswerSchema = z
  .enum(AGREEMENT_ANSWERS)
  .describe(
    'The person\'s answer: "proceed" (the chat\'s topic becomes the agreed terms; history keeps only the sentence that the agreement is independent of any job posting) or "decline" (adds nothing to history).',
  );
export type AgreementAnswer = z.infer<typeof agreementAnswerSchema>;
