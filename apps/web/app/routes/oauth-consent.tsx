import { candidateAuthOauthClients, getDb } from "@matchwire/db";
import { eq } from "drizzle-orm";
import { useTranslation } from "react-i18next";
import { data, redirect, useNavigation } from "react-router";
import {
  CANDIDATE_CONSENT_FALLBACK_GROUP_ID,
  CANDIDATE_CONSENT_KEEPALIVE_SCOPE,
} from "../auth/candidate-consent-groups";
import { grantedAddedScopeLabels } from "../auth/added-scope-labels.server";
import { consentDecision, retryRead, signConsentScreen } from "../auth/consent-form.server";
import { consentReturnHost } from "../auth/consent-return-host";
import { describeGrant } from "../auth/oauth-permissions";
import { logAuthServerFailure } from "../auth/auth-logger.server";
import { CANDIDATE_AUTH_BASE_PATH, getCandidateAuth } from "../auth/candidate.server";
import { MCP_OAUTH_CONSENT_ENDPOINT, verifyConsentQuery } from "../auth/mcp-oauth.server";
import {
  ConsentCard,
  useConsentChoice,
  type ConsentGroupData,
  type ConsentTrustRowData,
} from "../components/auth/consent-card";
import {
  ConsentBellGlyph,
  ConsentChatGlyph,
  ConsentDocGlyph,
  ConsentInfoGlyph,
  ConsentKeyGlyph,
  ConsentPersonGlyph,
  ConsentPipelineGlyph,
  ConsentReturnGlyph,
  ConsentRevokeGlyph,
  ConsentSearchGlyph,
  ConsentShieldGlyph,
} from "../components/auth/consent-icons";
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
  return {
    metaTitle: t("auth:oauthConsent.metaTitle"),
    clientName: client?.name ?? null,
    scopes: grant.scopes,
    // A loaded EE module's scopes arrive with their lines in the request's
    // language: the browser's copy of the vocabulary has the core scopes only.
    addedScopeLabels: grantedAddedScopeLabels("candidate", getLocale(context), grant.scopes),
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
    data({ error: t("auth:oauthConsent.failed"), retryRead: retryRead(form) }, { status: 400 });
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

/** First user-perceived character (code point, not UTF-16 unit), or null. */
function firstGlyph(value: string | null): string | null {
  if (value === null) return null;
  const [first] = value;
  return first ?? null;
}

/** Purpose-summary glyphs by group-mapping id (candidate realm data). */
const GROUP_GLYPHS: Record<string, ConsentGroupData["icon"]> = {
  market: <ConsentSearchGlyph />,
  profile: <ConsentPersonGlyph />,
  selection: <ConsentPipelineGlyph />,
  messages: <ConsentChatGlyph />,
  materials: <ConsentDocGlyph />,
  notifications: <ConsentBellGlyph />,
  // The self-disclosure ledger row reuses the trust shield: the
  // row is about who can see the person, the same visual axis.
  privacy: <ConsentShieldGlyph />,
  [CANDIDATE_CONSENT_FALLBACK_GROUP_ID]: <ConsentKeyGlyph />,
};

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

  // Grant-driven rendering: only granted scopes draw, memberless groups stay
  // out, and anything outside the mapping lands visibly in the fallback
  // group — nothing a grant carries is silently hidden.
  const eligible = loaderData.scopes;
  const { granted, choice } = useConsentChoice(
    eligible,
    busy,
    actionData != null && "retryRead" in actionData && actionData.retryRead === loaderData.screen,
  );
  const { groups, purposes } = describeGrant(
    "candidate",
    granted,
    loaderData.addedScopeLabels,
    (key) => t(key),
    GROUP_GLYPHS,
  );

  const trust: ConsentTrustRowData[] = [
    // The consequence of allowing, said before the buttons: the grant is the
    // only gate (canon §5), so the app uses it without a further question.
    {
      id: "acts",
      icon: <ConsentKeyGlyph />,
      text: t(
        granted.some((scope) => scope.endsWith(":write"))
          ? "oauthConsent.trust.acts"
          : "oauthConsent.trust.actsRead",
      ),
    },
    { id: "cannot", icon: <ConsentShieldGlyph />, text: t("oauthConsent.trust.cannot") },
    { id: "revoke", icon: <ConsentRevokeGlyph />, text: t("oauthConsent.trust.revoke") },
    {
      id: "provider",
      icon: <ConsentInfoGlyph />,
      text:
        clientName === null
          ? t("oauthConsent.trust.providerUnknown")
          : t("oauthConsent.trust.provider", { client: clientName }),
    },
    // Fail-closed: no derivable http(s) host in the signed grant = no line.
    ...(loaderData.returnHost === null
      ? []
      : [
          {
            id: "return",
            icon: <ConsentReturnGlyph />,
            text: t("oauthConsent.trust.return", { host: loaderData.returnHost }),
          },
        ]),
  ];

  const accountName = loaderData.account.name;
  return (
    <EntranceFrame wide policyLinks={false}>
      <ConsentCard
        testIdPrefix="oauth-consent"
        scopeTestIdPrefix="oauth-scope"
        clientInitial={firstGlyph(clientName)}
        title={
          clientName === null
            ? t("oauthConsent.titleUnknown")
            : t("oauthConsent.title", { client: clientName })
        }
        lead={
          clientName === null
            ? t("oauthConsent.leadUnknown")
            : t("oauthConsent.lead", { client: clientName })
        }
        account={{
          initial: firstGlyph(accountName ?? loaderData.account.email) ?? "?",
          name: accountName ?? loaderData.account.email,
          realmChip: t("oauthConsent.realmChip"),
          email: accountName === null ? undefined : loaderData.account.email,
        }}
        purposes={purposes}
        revealLabel={t("oauthConsent.revealLabel", { total: granted.length })}
        groups={groups}
        keepalive={
          granted.includes(CANDIDATE_CONSENT_KEEPALIVE_SCOPE)
            ? { scope: CANDIDATE_CONSENT_KEEPALIVE_SCOPE, text: t("oauthConsent.keepalive") }
            : null
        }
        trust={trust}
        error={error}
        grant={loaderData.grant}
        screen={loaderData.screen}
        choice={choice}
        approveLabel={t("oauthConsent.approve")}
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
