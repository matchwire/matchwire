import { getDb, staffAuthUsers } from "@matchwire/db";
import { eq } from "drizzle-orm";
import {
  assertLegalNoticeConfigured,
  legalRevisionActionResult,
  legalRevisionLoaderData,
} from "../auth/legal-revision-route.server";
import {
  LegalRevisionCard,
  LegalRevisionSignOutForm,
} from "../components/auth/legal-revision-card";
import { requireStaffSession } from "../staff-session.server";
import type { Route } from "./+types/org-legal-notice";
import { isTransportFailed, guardTransport } from "../lib/transport-failure";

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: loaderData?.metaTitle ?? "matchwire" }];
}

/**
 * The staff face of the legal consent interstitial: the
 * `requireStaffSession` legal gate's redirect target, and that gate stands
 * ahead of the two account-state gates. Shell-less like `/org/onboarding`.
 * This route IS the legal gate's completion surface, hence `skipLegalGate`,
 * and it must render BEFORE any account setup — a pending forced password
 * change or TOTP registration waits until the person has consented — hence
 * the two account-state skips as well. `/org/onboarding` keeps the legal
 * gate live in return, so the two faces never redirect at each other:
 * consent first, then the setup the destination's gate still asks for.
 * The face shows nothing a not-yet-set-up account may not see: the account
 * row (name, email) and the operator's document links. A person with no
 * ledger row at all — an IdP-provisioned one included — meets the
 * first-consent arm here on their first page load. 404 in unconfigured
 * deployments. The same card as the candidate face — no
 * staff-specific copy, no job context.
 */
export async function loader({ request, context }: Route.LoaderArgs) {
  // Unconfigured = the face does not exist: 404 before the session gate (AC3).
  assertLegalNoticeConfigured();
  const session = await requireStaffSession(request, {
    skipLegalGate: true,
    skipPasswordChangeGate: true,
    skipTwoFactorGate: true,
  });
  // The account row's name: the staff auth user's own name, the
  // org-oauth-consent derivation.
  const [staffUser] = await getDb()
    .select({ name: staffAuthUsers.name })
    .from(staffAuthUsers)
    .where(eq(staffAuthUsers.id, session.authUserId))
    .limit(1);
  return await legalRevisionLoaderData(
    "staff",
    { ...session, name: staffUser?.name ?? null },
    request,
    context,
  );
}

export async function action({ request, context }: Route.ActionArgs) {
  assertLegalNoticeConfigured();
  const session = await requireStaffSession(request, {
    skipLegalGate: true,
    skipPasswordChangeGate: true,
    skipTwoFactorGate: true,
  });
  return await legalRevisionActionResult("staff", session, request, context);
}

export default function OrgLegalNotice({ loaderData, actionData }: Route.ComponentProps) {
  const refused = actionData !== undefined && "error" in actionData ? actionData : null;
  return (
    <LegalRevisionCard
      data={loaderData}
      error={refused?.error ?? null}
      cause={refused?.cause ?? null}
      // An acceptance cut off before the verdict speaks in the card's own
      // seat — never through `error`, which draws only by its `cause`; the
      // pressed button is the retry (D-248).
      sendFailed={isTransportFailed(actionData) ? actionData : null}
      // The "do not agree" exit (design:check rule 8 licenses this file).
      signOut={
        <LegalRevisionSignOutForm
          action="/org/signout"
          testId="org-legal-notice-signout"
          lead={loaderData.mode === "consent"}
        />
      }
      testIdPrefix="org-legal-notice"
    />
  );
}

/** A send cut off before the server's verdict stays in the face (D-248). */
export async function clientAction({ serverAction }: Route.ClientActionArgs) {
  return guardTransport(serverAction);
}
