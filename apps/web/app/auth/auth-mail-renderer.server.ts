import { renderMailHtml, toSingleLine } from "@matchwire/mail";
import type { SupportedLocale } from "@matchwire/schema";
import type { TFunction } from "i18next";
import { getFixedTForLocale } from "../i18n/i18next.server";

export const AUTH_MAIL_KINDS = [
  "candidate_email_verification",
  "candidate_existing_account",
  "candidate_magic_link",
  "candidate_password_reset",
  "org_signup_verification",
  "staff_invitation",
] as const;

export type AuthMailKind = (typeof AUTH_MAIL_KINDS)[number];

/**
 * Per-kind copy variables beyond `url`. A proper name enters a mail only as a
 * trust anchor (ADR-0164): the organization a stranger is invited into, the
 * company whose registration is being acknowledged.
 */
export interface AuthMailVariables {
  candidate_email_verification: Record<never, never>;
  candidate_existing_account: Record<never, never>;
  candidate_magic_link: Record<never, never>;
  candidate_password_reset: Record<never, never>;
  org_signup_verification: { companyName: string };
  staff_invitation: { orgName: string };
}

type MailVars = { url: string } & Record<string, string>;
type MailRenderer = (t: TFunction, vars: MailVars) => { subject: string; text: string };

// Full literal keys are deliberate: i18next-cli must statically extract every
// catalog reference while this table keeps the closed kind coverage typed.
const MAIL_RENDERERS = {
  candidate_email_verification: (t, vars) => ({
    subject: t("auth:email.candidateEmailVerification.subject"),
    text: t("auth:email.candidateEmailVerification.body", vars),
  }),
  candidate_existing_account: (t, vars) => ({
    subject: t("auth:email.candidateExistingAccount.subject"),
    text: t("auth:email.candidateExistingAccount.body", vars),
  }),
  candidate_magic_link: (t, vars) => ({
    subject: t("auth:email.candidateMagicLink.subject"),
    text: t("auth:email.candidateMagicLink.body", vars),
  }),
  candidate_password_reset: (t, vars) => ({
    subject: t("auth:email.candidatePasswordReset.subject"),
    text: t("auth:email.candidatePasswordReset.body", vars),
  }),
  org_signup_verification: (t, vars) => ({
    subject: t("auth:email.orgSignupVerification.subject"),
    text: t("auth:email.orgSignupVerification.body", vars),
  }),
  staff_invitation: (t, vars) => ({
    subject: t("auth:email.staffInvitation.subject", vars),
    text: t("auth:email.staffInvitation.body", vars),
  }),
} satisfies Record<AuthMailKind, MailRenderer>;

/**
 * Web-owned renderer. The text part is the canonical mail — URLs stay
 * literal plain text there — and the HTML part is derived from it (a button
 * with the verbatim URL right below, never HTML-only content). Bodies follow
 * the one grammar of ADR-0164 — receipt, one action and one link, expiry and
 * restart, the request to discard if unexpected.
 */
export function renderAuthMail<K extends AuthMailKind>(
  kind: K,
  input: { locale: SupportedLocale; url: string } & AuthMailVariables[K],
): { subject: string; text: string; html: string } {
  const t = getFixedTForLocale(input.locale);
  const { locale, url, ...names } = input;
  const vars: MailVars = {
    url,
    ...Object.fromEntries(
      // A user-supplied name (organization, company) is a single line of
      // copy, in the body and in an interpolated subject. The `url` variable
      // is system-built and stays verbatim.
      Object.entries(names).map(([key, value]) => [key, toSingleLine(String(value))]),
    ),
  };
  const mail = MAIL_RENDERERS[kind](t, vars);
  if (/\r|\n/.test(mail.subject)) {
    throw new Error(`auth mail subject contains a newline (${kind})`);
  }
  return { ...mail, html: renderMailHtml({ text: mail.text, locale, actionUrl: url }) };
}
