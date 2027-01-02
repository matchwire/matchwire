import { candidateAuthOauthClients, getDb } from "@matchwire/db";
import { eq } from "drizzle-orm";
import { useTranslation } from "react-i18next";
import { data, redirect, useNavigation } from "react-router";
import { grantedAddedScopeLabels } from "../auth/added-scope-labels.server";
import { consentDecision, declinedActs, signConsentScreen } from "../auth/consent-form.server";
import { consentReturnHost } from "../auth/consent-return-host";
import { consentScopeLabel } from "../auth/consent-scope-label";
import { summarizeGrant } from "../auth/consent-summary";
import { consentOptions } from "../auth/consent-tier";
import { logAuthServerFailure } from "../auth/auth-logger.server";
import { CANDIDATE_AUTH_BASE_PATH, getCandidateAuth } from "../auth/candidate.server";
import { MCP_OAUTH_CONSENT_ENDPOINT, verifyConsentQuery } from "../auth/mcp-oauth.server";
import { ConsentCard } from "../components/auth/consent-card";
import { EntranceFrame } from "../components/auth/entrance";
import { getInstance, getLocale } from "../i18n/i18next.server";
import { CANDIDATE_HOME_HREF } from "../lib/candidate-home";
import { documentSearchParams } from "../lib/document-request";
import { guardTransport, isTransportFailed, sendFailedText } from "../lib/transport-failure";
import { loadProfile } from "../profile.server";
import { requireCandidateSession } from "../session.server";
import type { Route } from "./+types/oauth-consent";

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: loaderData?.metaTitle ?? "matchwire" }];
}

/**
 * Render only a signed, unexpired grant. Derive the return host from its verified
 * redirect URL, then post the identical query with the candidate's session so approval
 * cannot grant anything different. The chosen scopes define the connected agent's
 * authority and grant no standing delegation.
 *
 * The screen asks one thing: what the person entrusts to the AI they are
 * connecting. Viewing comes with the connection; acting in the person's place
 * is theirs to add (canon §5).
 */

/**
 * Only http(s) redirect targets may leave this page. RFC 7591 registration
 * is deliberately unauthenticated, so a client's registered redirect URI is
 * ATTACKER INPUT — a `javascript:`/`data:` (or any non-web) scheme reaching
 * `redirect()` would execute in the authorized candidate's browser. Custom
 * native-app schemes stay refused until a real client needs them (additive
 * relaxation, never silent).
 */
function isSafeConsentRedirect(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

export async function loader({ request, context }: Route.LoaderArgs) {
  const session = await requireCandidateSession(request);
  // A consent URL is only ever minted by the authorize endpoint, so a bare
  // visit, a tampered or expired query and one without a client id have
  // nothing to decide on and go home. The scopes are not part of that
  // check, and need not be: the authorize endpoint sends no request here
  // whose `scope` names no scope. It refuses one with `invalid_scope` on the
  // client's redirect URI (`refuseScopeThatNamesNothing`,
  // ../auth/mcp-oauth-empty-scope.integration.test.ts).
  const { secret } = await getCandidateAuth().$context;
  const grant = await verifyConsentQuery(documentSearchParams(request), secret);
  if (grant === null) throw redirect(CANDIDATE_HOME_HREF);
  const [[client], profile] = await Promise.all([
    getDb()
      .select({ name: candidateAuthOauthClients.name })
      .from(candidateAuthOauthClients)
      .where(eq(candidateAuthOauthClients.clientId, grant.clientId))
      .limit(1),
    loadProfile(session.personId),
  ]);
  const { t } = getInstance(context);
  // A loaded EE module's scopes arrive with their lines in the request's
  // language: the browser's copy of the vocabulary has the core scopes only.
  const addedScopeLabels = grantedAddedScopeLabels("candidate", getLocale(context), grant.scopes);
  return {
    metaTitle: t("auth:oauthConsent.metaTitle"),
    clientName: client?.name ?? null,
    scopes: grant.scopes,
    addedScopeLabels,
    // Composed where the request's language is known: the two lists are
    // joined by that language's own rules, once, on the server.
    summary: summarizeGrant(
      "candidate",
      grant.scopes,
      getLocale(context),
      (key) => t(`auth:${key}`),
      (scope) => consentScopeLabel(scope, addedScopeLabels, (key) => key),
    ),
    grant: grant.oauthQuery,
    screen: signConsentScreen(secret, session, grant.oauthQuery),
    returnHost: consentReturnHost(grant.redirectURI),
    account: {
      // The profile's manual display name; sign-up never fakes one,
      // so a nameless account falls back to its email in the card.
      name: profile?.resume.basics?.name ?? null,
      email: session.email,
    },
  };
}

/**
 * The browser's own headers for the forwarded decision (session cookie +
 * Origin — the CSRF check applies the same request-derived trust as every
 * other auth form), asking for the JSON answer: the consent endpoint
 * answers a navigation (`Sec-Fetch-Mode: navigate`, an HTML `Accept`) with
 * its own 302, and this page is the one that follows the redirect, under
 * `isSafeConsentRedirect`.
 */
function forwardedHeaders(request: Request) {
  const headers = new Headers(request.headers);
  headers.set("content-type", "application/json");
  headers.set("accept", "application/json");
  headers.delete("content-length");
  headers.delete("sec-fetch-mode");
  headers.delete("sec-fetch-dest");
  headers.delete("sec-fetch-site");
  headers.delete("sec-fetch-user");
  return headers;
}

export async function action({ request, context }: Route.ActionArgs) {
  const session = await requireCandidateSession(request);
  const form = await request.formData();
  const { t } = getInstance(context);
  const failure = () =>
    data({ error: t("auth:oauthConsent.failed"), declined: declinedActs(form) }, { status: 400 });
  const decision = await consentDecision(form, (await getCandidateAuth().$context).secret, session);
  if (!decision) return failure();
  const consentRequest = new Request(
    new URL(`${CANDIDATE_AUTH_BASE_PATH}${MCP_OAUTH_CONSENT_ENDPOINT}`, request.url),
    {
      method: "POST",
      headers: forwardedHeaders(request),
      body: JSON.stringify(decision),
    },
  );
  const response = logAuthServerFailure(
    "candidate",
    consentRequest,
    await getCandidateAuth().handler(consentRequest),
  );
  if (!response.ok) {
    // A tampered, expired or foreign grant is one uniform failure — the
    // retry path is the client starting a fresh authorization, not this page.
    return failure();
  }
  const { url } = (await response.json()) as { url: string };
  if (!isSafeConsentRedirect(url)) {
    // Same uniform failure — no oracle on why the redirect was refused.
    return failure();
  }
  return redirect(url);
}

export default function OAuthConsent(props: Route.ComponentProps) {
  return <Decision key={props.loaderData.screen} {...props} />;
}

function Decision({ loaderData, actionData }: Route.ComponentProps) {
  const { t } = useTranslation("auth");
  const navigation = useNavigation();
  const busy = navigation.state !== "idle";
  // A decision cut off before the verdict speaks in the card's own error seat;
  // the pressed button is the retry (D-248).
  const error = isTransportFailed(actionData)
    ? sendFailedText(t, actionData)
    : actionData !== undefined && "error" in actionData
      ? actionData.error
      : null;
  const clientName = loaderData.clientName;

  // Request-driven rendering: only requested scopes draw, memberless groups
  // stay out, and anything outside the mapping lands visibly in the fallback
  // group. Nothing an approval grants is hidden.
  const requested = loaderData.scopes;
  const options = consentOptions(requested);
  const optional = options.read !== null;
  const { views, acts, areas, deeds } = loaderData.summary;
  const app = clientName ?? undefined;

  const accountName = loaderData.account.name;
  return (
    <EntranceFrame policyLinks={false}>
      <ConsentCard
        testIdPrefix="oauth-consent"
        title={
          app === undefined
            ? t("oauthConsent.titleUnknown")
            : t("oauthConsent.title", { client: app })
        }
        // Fail-closed: no derivable http(s) host in the signed grant = no host.
        host={loaderData.returnHost}
        account={{
          name: accountName ?? loaderData.account.email,
          realmChip: t("oauthConsent.realmChip"),
          detail: accountName === null ? undefined : [loaderData.account.email],
        }}
        views={views === null ? null : { heading: t("oauthConsent.verbs.read"), text: views }}
        acts={
          acts.length === 0
            ? null
            : {
                heading: t("oauthConsent.act.fixed"),
                rows: acts,
              }
        }
        optional={optional}
        declined={
          actionData != null &&
          "declined" in actionData &&
          actionData.declined === loaderData.screen
        }
        reveal={t("oauthConsent.revealLabel")}
        detail={{ views: areas, acts: deeds }}
        error={error}
        grant={loaderData.grant}
        screen={loaderData.screen}
        approve={
          optional
            ? { full: t("oauthConsent.approveFull"), read: t("oauthConsent.approveRead") }
            : { full: t("oauthConsent.approve"), read: t("oauthConsent.approve") }
        }
        denyLabel={t("oauthConsent.deny")}
        busy={busy}
      />
    </EntranceFrame>
  );
}

/** A send cut off before the server's verdict stays in the face (D-248). */
export async function clientAction({ serverAction }: Route.ClientActionArgs) {
  return guardTransport(serverAction);
}
