import { jobContinuationFor } from "../auth/job-continuation.server";
import {
  assertLegalNoticeConfigured,
  legalNoticeSignInLocation,
  legalRevisionActionResult,
  legalRevisionLoaderData,
} from "../auth/legal-revision-route.server";
import {
  LegalRevisionCard,
  LegalRevisionSignOutForm,
} from "../components/auth/legal-revision-card";
import { sanitizeRealmReturnTo } from "../auth/return-to.server";
import { guardTransport, isTransportFailed } from "../lib/transport-failure";
import { loadProfile } from "../profile.server";
import { requireCandidateSession } from "../session.server";
import type { Route } from "./+types/legal-notice";

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: loaderData?.metaTitle ?? "matchwire" }];
}

/**
 * Use the session gate's standalone destination for stale documents. Rendering the usual
 * shell here would redirect back to the same gate.
 */
export async function loader({ request, context }: Route.LoaderArgs) {
  // Unconfigured = the face does not exist: 404 before the session gate (AC3).
  assertLegalNoticeConfigured();
  const session = await requireCandidateSession(request, noticeGate(request));
  // The account row's name is the profile's manual display name,
  // the oauth-consent derivation; a nameless account shows its email alone.
  const profile = await loadProfile(session.personId);
  const view = await legalRevisionLoaderData(
    "candidate",
    { ...session, name: profile?.resume.basics?.name ?? null },
    request,
    context,
  );
  // The job context (D-082) resolves from the face's own VALIDATED returnTo —
  // the same value the ceremony resumes to — never from the raw URL.
  const jobContinuation = await jobContinuationFor(
    sanitizeRealmReturnTo("candidate", new URL(request.url).searchParams.get("returnTo")),
  );
  return { ...view, jobContinuation };
}

export async function action({ request, context }: Route.ActionArgs) {
  assertLegalNoticeConfigured();
  const session = await requireCandidateSession(request, noticeGate(request));
  return await legalRevisionActionResult("candidate", session, request, context);
}

/**
 * This face IS the legal gate's completion surface (`skipLegalGate`), and a
 * signed-out request goes to the entrance carrying the INNER returnTo — the one thing the
 * generic entrance location cannot keep,
 * since the face's own URL is never a restorable destination.
 */
function noticeGate(request: Request) {
  return {
    skipLegalGate: true,
    signedOutLocation: legalNoticeSignInLocation("candidate", request),
  };
}

export default function LegalNotice({ loaderData, actionData }: Route.ComponentProps) {
  const refused = actionData !== undefined && "error" in actionData ? actionData : null;
  return (
    <LegalRevisionCard
      data={loaderData}
      error={refused?.error ?? null}
      cause={refused?.cause ?? null}
      // An acceptance cut off before the verdict speaks in the card's own
      // seat; the pressed button is the retry (D-248).
      sendFailed={isTransportFailed(actionData) ? actionData : null}
      // The "do not agree" exit (design:check rule 8 licenses this file).
      signOut={
        <LegalRevisionSignOutForm
          action="/signout"
          testId="legal-notice-signout"
          lead={loaderData.mode === "consent"}
        />
      }
      testIdPrefix="legal-notice"
      continuation={loaderData.jobContinuation}
    />
  );
}

/** A send cut off before the server's verdict stays in the face (D-248). */
export async function clientAction({ serverAction }: Route.ClientActionArgs) {
  return guardTransport(serverAction);
}
