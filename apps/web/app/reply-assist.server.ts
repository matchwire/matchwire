import {
  getDb,
  grantReplyAssistConsent,
  hasReplyAssistConsent,
  ReplyAssistConsentRefusedError,
  withdrawReplyAssistConsent,
} from "@matchwire/db";

/**
 * Server-side access to the person's consent to reply assistance (ADR-0281):
 * consenting and stopping are the person's acts on the screen, and this module
 * is the settings' road to both. The reply box's draft request grants through
 * the same choke point (`redraftConversationReply` in `conversations.server.ts`)
 * when the person agrees at the chat's notice. The person is always the
 * SESSION person, resolved by the route (`requireCandidateSession`), never a
 * form value.
 */

/** Whether the session person's consent stands for the notice in force. */
export async function loadReplyAssistConsent(personId: string): Promise<boolean> {
  return await hasReplyAssistConsent(getDb(), personId);
}

/**
 * Turn reply assistance on or off. Turning it on records the consent to the
 * notice whose version the request carries, and answers `stale_notice` —
 * writing nothing — when that is not the notice in force: the screen the
 * person read is older than the notice, and they must read the new one.
 */
export async function saveReplyAssistForPerson(
  input: { personId: string } & ({ enabled: true; noticeVersion: string } | { enabled: false }),
): Promise<{ ok: true } | { refused: "stale_notice" }> {
  if (!input.enabled) {
    await withdrawReplyAssistConsent(getDb(), { personId: input.personId });
    return { ok: true };
  }
  try {
    await grantReplyAssistConsent(getDb(), {
      personId: input.personId,
      noticeVersion: input.noticeVersion,
    });
  } catch (error) {
    if (error instanceof ReplyAssistConsentRefusedError && error.reason === "stale_notice") {
      return { refused: "stale_notice" };
    }
    throw error;
  }
  return { ok: true };
}
