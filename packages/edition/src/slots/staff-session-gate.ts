import { getExtension, hasExtension } from "../registry";
import { declareExtensionSlot, type ExtensionSlot } from "./slot";

/**
 * The one question the core asks before it issues a staff session OUTSIDE an
 * SSO callback: may this organization's staff member get a session that did
 * not come through the organization's identity provider? The core asks and
 * reads the answer; WHY an organization would say no — the policy, its table,
 * its words — is the loaded module's to know (docs/decisions/0037).
 *
 * The question carries the organization alone. The staff member's role is
 * not in it on purpose: the core's call order exempts `admin`, and `admin`
 * alone, BEFORE it asks, so a module that always refuses still cannot lock
 * an administrator out.
 */

export interface StaffNonSsoSessionQuestion {
  readonly organizationId: string;
}

/**
 * Why issuance is refused, in the module's own word: a stable code the
 * module chooses. The core carries it through verbatim and interprets it
 * nowhere; the sentence for it is asked of the web fragment point
 * `org-signin.refusal` (./web-fragments.ts).
 */
export interface StaffNonSsoSessionRefusal {
  readonly code: string;
}

export type StaffNonSsoSessionAnswer =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly refusal: StaffNonSsoSessionRefusal };

/**
 * What a loaded module registers. A function PROPERTY on purpose (the hooks'
 * and the relationship gate's reason): a method signature is checked
 * bivariantly, which would let an implementation that needs more than the
 * question register without a type error.
 */
export interface StaffNonSsoSessionGate {
  readonly allowNonSsoIssuance: (
    question: StaffNonSsoSessionQuestion,
  ) => Promise<StaffNonSsoSessionAnswer>;
}

/**
 * Staff non-SSO session gate slot. Unregistered (community): every non-SSO
 * staff session is issued — the reader below answers so without consulting
 * anything, and the organization IdP login itself stays core either way.
 * Registered: the module's answer is handed back as given, and a module that
 * throws rejects the reader too; whether an answer the module cannot produce
 * means "allow" or "refuse" is the module's own rule, kept inside its
 * implementation, never in the core.
 */
export const staffNonSsoSessionGateSlot: ExtensionSlot<StaffNonSsoSessionGate> =
  declareExtensionSlot("staff-non-sso-session-gate");

/** Ask the one question. Community allows; a registered module answers. */
export async function allowsNonSsoStaffSession(
  question: StaffNonSsoSessionQuestion,
): Promise<StaffNonSsoSessionAnswer> {
  if (!hasExtension(staffNonSsoSessionGateSlot)) return { allowed: true };
  return await getExtension(staffNonSsoSessionGateSlot).allowNonSsoIssuance(question);
}
