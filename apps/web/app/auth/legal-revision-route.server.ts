import { getDb, recordLegalAcceptance } from "@matchwire/db";
import type { LegalDocumentKind } from "@matchwire/schema";
import { data, redirect } from "react-router";
import type { RouterContextProvider } from "react-router";
import { getInstance } from "../i18n/i18next.server";
import { configuredLegalDocuments } from "../legal-documents.server";
import { PRESENTED_FIELD, presentedValue } from "./legal-revision-presented";
import { pendingLegalRevision } from "./legal-revision.server";
import { CANDIDATE_HOME_HREF } from "../lib/candidate-home";
import { type Realm, sanitizeRealmReturnTo } from "./return-to.server";
import { STAFF_HOME_HREF } from "../lib/staff-home";

/**
 * Share the document checks across realms. Each route must use its own session and
 * destination so a notice cannot switch the person's account context.
 */

/** What the face renders — derived values only, never raw env. */
export interface LegalRevisionViewData {
  metaTitle: string;
  /** The account row's display name; null draws the email alone (R3). */
  name: string | null;
  email: string;
  mode: "consent" | "notice";
  /** True for a person with no ledger row at all — the first-consent arm. */
  firstConsent: boolean;
  /**
   * The stale documents: what the rows link to, what the form carries back
   * as the PRESENTED set (R7), and what the record will name.
   */
  documents: { kind: LegalDocumentKind; url: string; version: string }[];
  /** Display-only effective-date strings for stale kinds, verbatim. */
  effectiveDates: { kind: LegalDocumentKind; date: string }[];
  /** Operator free-text summary, verbatim; null = no summary band. */
  summary: string | null;
}

/**
 * Where confirming (or consenting) resumes: the gate-attached returnTo when
 * it sanitizes, the realm's home otherwise — `destinationFrom` in
 * org-onboarding.tsx, generalized over the realm. Forms post to the current
 * URL, so the action reads the same query the loader rendered under.
 */
function legalRevisionDestination(realm: Realm, request: Request): string {
  const returnTo = new URL(request.url).searchParams.get("returnTo");
  // Each realm's default is its own home constant (ADR-0240): `/` for a candidate, `/org` for staff.
  return (
    sanitizeRealmReturnTo(realm, returnTo) ??
    (realm === "candidate" ? CANDIDATE_HOME_HREF : STAFF_HOME_HREF)
  );
}

/**
 * Where a candidate's FIRST consent resumes (ADR-0201): the
 * SMS-2FA sheet, carrying the face's validated destination — the one
 * skippable offer of the onboarding walk sits right after the consent and
 * before /profile, and its own loader steps aside in one hop wherever the
 * sheet does not apply (SMS unconfigured, already enabled, onboarded). The
 * sheet is the carrier of the destination; its own path is a restorable
 * candidate location (a signed-out arrival comes back to it), so it may
 * arrive here as the returnTo — the sheet's loader unwraps that case one
 * level to the destination it carried, /profile when bare. A revision
 * ceremony and the staff realm resume the destination directly.
 */
function firstConsentDestination(realm: Realm, request: Request): string {
  const returnTo = sanitizeRealmReturnTo(realm, new URL(request.url).searchParams.get("returnTo"));
  return returnTo === null
    ? "/security-setup"
    : `/security-setup?returnTo=${encodeURIComponent(returnTo)}`;
}

/**
 * Where a SIGNED-OUT request for the notice face goes: the realm's
 * entrance carrying the face's OWN returnTo — the destination the gate
 * attached before the session expired — instead of the face's URL. The
 * generic gate would attach `/legal-notice?returnTo=…` itself, which both
 * realm fences refuse (the face is never a destination), so the inner deep
 * link was dropped with it. The face's POST takes the same location: what
 * resumes is the inner GET destination, never the consent form. Re-signing
 * in walks the ordinary gate again — destination → notice face → ceremony →
 * destination — so the ceremony is still the person's explicit POST, never
 * a replay.
 *
 * The candidate entrance also reads WHY it is being shown: `error=session_expired`
 * is one more word in `/signin`'s `?error=` table (the approved mock's
 * `interruption: "session"` notice, D-082), with or without a returnTo, on
 * the GET and the POST alike — the cause is the same. The staff entrance has
 * its own `?error=` table and the mock has no staff face, so it stays bare.
 */
export function legalNoticeSignInLocation(realm: Realm, request: Request): string {
  const entrance = realm === "candidate" ? "/signin" : "/org/signin";
  const returnTo = sanitizeRealmReturnTo(realm, new URL(request.url).searchParams.get("returnTo"));
  const query = new URLSearchParams();
  if (returnTo !== null) query.set("returnTo", returnTo);
  if (realm === "candidate") query.set("error", "session_expired");
  const search = query.toString();
  return search === "" ? entrance : `${entrance}?${search}`;
}

/**
 * The unconfigured arm: with zero documents configured the face does not
 * exist — a 404 for EVERYONE, thrown BEFORE the session gate runs (the
 * org-signup disabled-404 posture), so an unconfigured deployment never
 * even bounces an anonymous visitor through sign-in toward it. Each route
 * calls this first in both loader and action (AC3).
 */
export function assertLegalNoticeConfigured(): void {
  if (configuredLegalDocuments().length === 0) {
    throw new Response("Not Found", { status: 404 });
  }
}

/**
 * Loader body: redirect to the restored destination when nothing is stale
 * (this face is its own completion surface, so the gate's redirect loop
 * closes here), and the derived view data otherwise. The unconfigured 404
 * has already been thrown by {@link assertLegalNoticeConfigured}. The
 * heading names the arm (first consent / revision) and the document title
 * repeats it, so the tab reads the same words as the page (R2).
 */
export async function legalRevisionLoaderData(
  realm: Realm,
  session: { personId: string; email: string; name?: string | null },
  request: Request,
  context: Readonly<RouterContextProvider>,
): Promise<LegalRevisionViewData> {
  assertLegalNoticeConfigured();
  const pending = await pendingLegalRevision(session.personId);
  if (pending === null) throw redirect(legalRevisionDestination(realm, request));
  const { t } = getInstance(context);
  const title = pending.firstConsent
    ? t("auth:legalRevision.firstTitle")
    : t("auth:legalRevision.title");
  return {
    metaTitle: t("auth:legalRevision.metaTitle", { title }),
    name: session.name ?? null,
    email: session.email,
    mode: pending.mode,
    firstConsent: pending.firstConsent,
    documents: pending.stale.map(({ kind, url, version }) => ({ kind, url, version })),
    // The revision furniture — the operator's summary and the effective
    // dates — describes a CHANGE; a person meeting the documents for the
    // first time has nothing to compare against, so the first arm draws
    // neither (the mock's first state carries no band and no date line).
    effectiveDates: pending.firstConsent
      ? []
      : pending.stale.flatMap(({ kind }) => {
          const date = pending.notice.effectiveDates[kind];
          return date === undefined ? [] : [{ kind, date }];
        }),
    summary: pending.firstConsent ? null : pending.notice.summary,
  };
}

/**
 * Action body: re-derive the pending set server-side (never trust the form
 * for WHAT is being accepted), require the PRESENTED set to be exactly that
 * pending set (R7 — what the person saw is what gets recorded; a revision
 * that landed while the face was open is a 409 that records nothing and
 * lets the revalidated loader redraw the latest rows), demand the checked
 * box in consent mode (R8, a 400), and append the ceremony — every stale
 * document in ONE `recordLegalAcceptance` call, entrance `revision_consent`
 * / `revision_notice` by mode (R4). The fold then reads the person current,
 * so the redirect lands past the gate; no other state changes anywhere.
 */
export async function legalRevisionActionResult(
  realm: Realm,
  session: { personId: string },
  request: Request,
  context: Readonly<RouterContextProvider>,
) {
  assertLegalNoticeConfigured();
  const destination = legalRevisionDestination(realm, request);
  const pending = await pendingLegalRevision(session.personId);
  // A double submit (or a revision withdrawn mid-flight) has nothing left
  // to record — resume the destination rather than erroring.
  if (pending === null) return redirect(destination);
  const form = await request.formData();
  const { t } = getInstance(context);
  const presented = form
    .getAll(PRESENTED_FIELD)
    .filter((value): value is string => typeof value === "string")
    .sort();
  const expected = pending.stale.map(presentedValue).sort();
  if (presented.length !== expected.length || presented.some((v, i) => v !== expected[i])) {
    return data(
      { error: t("auth:legalRevision.revisedWhileOpen"), cause: "revised" as const },
      { status: 409 },
    );
  }
  if (pending.mode === "consent" && form.get("legalConsent") !== "on") {
    return data(
      { error: t("auth:legalRevision.consentRequired"), cause: "unchecked" as const },
      { status: 400 },
    );
  }
  await recordLegalAcceptance(getDb(), {
    personId: session.personId,
    realm,
    entrance: pending.mode === "consent" ? "revision_consent" : "revision_notice",
    documents: pending.stale,
  });
  return redirect(
    realm === "candidate" && pending.firstConsent
      ? firstConsentDestination(realm, request)
      : destination,
  );
}
