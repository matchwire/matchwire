import { getDb, organizations, staffAuthOauthClients, staffAuthUsers } from "@matchwire/db";
import { eq } from "drizzle-orm";
import { useTranslation } from "react-i18next";
import { data, redirect, useNavigation } from "react-router";
import { grantedAddedScopeLabels } from "../auth/added-scope-labels.server";
import { consentDecision, retryRead, signConsentScreen } from "../auth/consent-form.server";
import { consentReturnHost } from "../auth/consent-return-host";
import { describeGrant } from "../auth/oauth-permissions";
import {
  EVALUATOR_CONSENT_GROUP,
  evaluatorConsentScopes,
  STAFF_CONSENT_FALLBACK_GROUP_ID,
  STAFF_CONSENT_KEEPALIVE_SCOPE,
} from "../auth/staff-consent-groups";
import {
  consentDecisionForSeat,
  evaluatorAcceptance,
  staffConsentSeat,
} from "../auth/staff-consent-seat.server";
import { MCP_OAUTH_CONSENT_ENDPOINT, verifyConsentQuery } from "../auth/mcp-oauth.server";
import { getStaffAuth, handleStaffAuthRequest, STAFF_AUTH_BASE_PATH } from "../auth/staff.server";
import {
  ConsentCard,
  useConsentChoice,
  type ConsentGroupData,
  type ConsentTrustRowData,
} from "../components/auth/consent-card";
import {
  ConsentAnalyticsGlyph,
  ConsentBellGlyph,
  ConsentChatGlyph,
  ConsentDocGlyph,
  ConsentInfoGlyph,
  ConsentKeyGlyph,
  ConsentPeopleGlyph,
  ConsentPersonGlyph,
  ConsentPipelineGlyph,
  ConsentReturnGlyph,
  ConsentRevokeGlyph,
  ConsentShieldGlyph,
} from "../components/auth/consent-icons";
import { EntranceFrame } from "../components/auth/entrance";
import { getInstance, getLocale } from "../i18n/i18next.server";
import { requireStaffSession } from "../staff-session.server";
import type { Route } from "./+types/org-oauth-consent";
import { documentSearchParams } from "../lib/document-request";
import { STAFF_HOME_HREF } from "../lib/staff-home";
import { isTransportFailed, sendFailedText, guardTransport } from "../lib/transport-failure";

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: loaderData?.metaTitle ?? "matchwire" }];
}

/**
 * A single email can belong to both realms. Identify the organization and acting staff
 * member and use the staff session and consent endpoint. Render only a valid, unexpired
 * signed request and post the same query. Limit the displayed scopes to the staff
 * member's role, including the narrower evaluator permissions. Check the roster again
 * on submission and grant only what both checks allow. A role change must never grant
 * more than the person saw.
 */

/** The hidden field by which the evaluator's form says which form was drawn. */
const CONSENT_SEAT_FIELD = "consent_seat";

/**
 * Only http(s) redirect targets may leave this page. RFC 7591 registration
 * is deliberately unauthenticated, so a client's registered redirect URI is
 * ATTACKER INPUT — a `javascript:`/`data:` (or any non-web) scheme reaching
 * `redirect()` would execute in the authorized staff member's browser.
 * Custom native-app schemes stay refused until a real client needs them.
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
  const session = await requireStaffSession(request);
  // A consent URL is only ever minted by the authorize endpoint, so a bare
  // visit, a tampered or expired query and one without a client id have
  // nothing to decide on and go home. The scopes are not part of that
  // check, and need not be: the authorize endpoint sends no request here
  // whose `scope` names no scope. It refuses one with `invalid_scope` on the
  // client's redirect URI (`refuseScopeThatNamesNothing`,
  // ../auth/mcp-oauth-empty-scope.integration.test.ts).
  const { secret } = await getStaffAuth().$context;
  const grant = await verifyConsentQuery(documentSearchParams(request), secret);
  if (grant === null) throw redirect(STAFF_HOME_HREF);
  const db = getDb();
  const [client] = await db
    .select({ name: staffAuthOauthClients.name })
    .from(staffAuthOauthClients)
    .where(eq(staffAuthOauthClients.clientId, grant.clientId))
    .limit(1);
  // The acting identity (ADR-0175 R5): organization + staff member, from
  // the session's anchors — never from the query.
  const [organization] = await db
    .select({ name: organizations.name })
    .from(organizations)
    .where(eq(organizations.id, session.organizationId))
    .limit(1);
  const [staffUser] = await db
    .select({ name: staffAuthUsers.name, email: staffAuthUsers.email })
    .from(staffAuthUsers)
    .where(eq(staffAuthUsers.id, session.authUserId))
    .limit(1);
  const { t } = getInstance(context);
  const seat = await staffConsentSeat(session);
  // What accepting would grant THIS person: an evaluator's screen never
  // draws a scope the decision would not grant.
  const scopes = seat === "evaluator" ? evaluatorConsentScopes(grant.scopes) : grant.scopes;
  return {
    metaTitle: t("auth:orgOauthConsent.metaTitle"),
    seat,
    clientName: client?.name ?? null,
    organizationName: organization?.name ?? "",
    staffName: staffUser?.name ?? "",
    staffEmail: staffUser?.email ?? "",
    scopes,
    // A loaded EE module's scopes arrive with their lines in the request's
    // language: the browser's copy of the vocabulary has the core scopes only.
    addedScopeLabels: grantedAddedScopeLabels("employer", getLocale(context), scopes),
    grant: grant.oauthQuery,
    screen: signConsentScreen(secret, session, grant.oauthQuery, seat),
    returnHost: consentReturnHost(grant.redirectURI),
  };
}

/** The candidate consent page's posture: the browser's headers, asking for the JSON answer. */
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
  const session = await requireStaffSession(request);
  const form = await request.formData();
  const { t } = getInstance(context);
  const failure = () =>
    data({ error: t("auth:orgOauthConsent.failed"), retryRead: retryRead(form) }, { status: 400 });
  const checked = await consentDecision(form, (await getStaffAuth().$context).secret, session);
  if (!checked) return failure();
  // Only a staff approval can need the evaluator cap. Keep the seat on the
  // signed form binding even when this member has since been promoted.
  const accept = form.get("_action") === "accept";
  const decision =
    accept && form.get(CONSENT_SEAT_FIELD) === "evaluator"
      ? {
          ...evaluatorAcceptance(checked.oauth_query, checked.scope),
          oauth_query: checked.oauth_query,
        }
      : checked;
  // Forward the decision to better-auth's consent endpoint with the
  // caller's own headers (session cookie + Origin — the CSRF check applies
  // the same request-derived trust as every other auth form).
  const response = await handleStaffAuthRequest(
    await consentDecisionForSeat(
      new Request(new URL(`${STAFF_AUTH_BASE_PATH}${MCP_OAUTH_CONSENT_ENDPOINT}`, request.url), {
        method: "POST",
        headers: forwardedHeaders(request),
        body: JSON.stringify(decision),
      }),
    ),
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

/** Purpose-summary glyphs by group-mapping id (org realm data). */
const GROUP_GLYPHS: Record<string, ConsentGroupData["icon"]> = {
  postings: <ConsentDocGlyph />,
  matches: <ConsentPersonGlyph />,
  messages: <ConsentChatGlyph />,
  pipeline: <ConsentPipelineGlyph />,
  insights: <ConsentAnalyticsGlyph />,
  people: <ConsentPeopleGlyph />,
  notifications: <ConsentBellGlyph />,
  [STAFF_CONSENT_FALLBACK_GROUP_ID]: <ConsentKeyGlyph />,
  [EVALUATOR_CONSENT_GROUP.id]: <ConsentPipelineGlyph />,
};

export default function OrgOAuthConsent(props: Route.ComponentProps) {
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
  const eligible =
    loaderData.seat === "evaluator" &&
    !loaderData.scopes.some((scope) => scope !== STAFF_CONSENT_KEEPALIVE_SCOPE)
      ? []
      : loaderData.scopes;
  const { granted, choice } = useConsentChoice(
    eligible,
    busy,
    actionData != null && "retryRead" in actionData && actionData.retryRead === loaderData.screen,
  );
  const { groups, purposes } = describeGrant(
    loaderData.seat,
    granted,
    loaderData.addedScopeLabels,
    (key) => t(key),
    GROUP_GLYPHS,
  );
  const evaluator = loaderData.seat === "evaluator";
  const refused = evaluator && !groups.length;
  const trust: ConsentTrustRowData[] = [
    // The consequence of allowing, said before the buttons: the grant is the
    // only gate (canon §5), so the app uses it without a further question.
    // A refused screen grants nothing, so it says nothing of the kind.
    ...(refused
      ? []
      : [
          {
            id: "acts",
            icon: <ConsentKeyGlyph />,
            text: t(
              granted.some((scope) => scope.endsWith(":write"))
                ? "orgOauthConsent.trust.acts"
                : "orgOauthConsent.trust.actsRead",
            ),
          },
        ]),
    {
      id: "cannot",
      icon: <ConsentShieldGlyph />,
      text: evaluator
        ? t("orgOauthConsent.evaluator.trust.cannot")
        : t("orgOauthConsent.trust.cannot"),
    },
    {
      id: "revoke",
      icon: <ConsentRevokeGlyph />,
      text: evaluator
        ? t("orgOauthConsent.evaluator.trust.revoke")
        : t("orgOauthConsent.trust.revoke"),
    },
    {
      id: "provider",
      icon: <ConsentInfoGlyph />,
      text:
        clientName === null
          ? t("orgOauthConsent.trust.providerUnknown")
          : t("orgOauthConsent.trust.provider", { client: clientName }),
    },
    // Fail-closed: no derivable http(s) host in the signed grant = no line.
    ...(loaderData.returnHost === null
      ? []
      : [
          {
            id: "return",
            icon: <ConsentReturnGlyph />,
            text: t("orgOauthConsent.trust.return", { host: loaderData.returnHost }),
          },
        ]),
  ];

  return (
    <EntranceFrame wide policyLinks={false}>
      <ConsentCard
        testIdPrefix="org-oauth-consent"
        scopeTestIdPrefix="org-oauth-scope"
        clientInitial={firstGlyph(clientName)}
        title={
          clientName === null
            ? t("orgOauthConsent.titleUnknown")
            : t("orgOauthConsent.title", { client: clientName })
        }
        lead={
          refused
            ? t("orgOauthConsent.evaluator.refused")
            : clientName === null
              ? t(
                  evaluator
                    ? "orgOauthConsent.evaluator.leadUnknown"
                    : "orgOauthConsent.leadUnknown",
                  {
                    orgName: loaderData.organizationName,
                  },
                )
              : t(evaluator ? "orgOauthConsent.evaluator.lead" : "orgOauthConsent.lead", {
                  client: clientName,
                  orgName: loaderData.organizationName,
                })
        }
        account={{
          initial: firstGlyph(loaderData.organizationName) ?? "?",
          name: loaderData.organizationName,
          realmChip: t("orgOauthConsent.realmBadge"),
          // The acting staff member (ADR-0175 R5) under the organization line:
          // approving binds the connection to this person's own tokens.
          email: t("orgOauthConsent.accountStaff", {
            staffName: loaderData.staffName,
            email: loaderData.staffEmail,
          }),
        }}
        purposes={purposes}
        revealLabel={t("orgOauthConsent.revealLabel", { total: granted.length })}
        groups={groups}
        keepalive={
          !refused && granted.includes(STAFF_CONSENT_KEEPALIVE_SCOPE)
            ? {
                scope: STAFF_CONSENT_KEEPALIVE_SCOPE,
                // Audit attribution: staff tokens are person-bound
                // (staff_auth_oauth_access_tokens), so the line states whose
                // name the connection's actions are recorded under.
                text: granted.some((scope) => scope.endsWith(":write"))
                  ? t("orgOauthConsent.keepalive", { staffName: loaderData.staffName })
                  : t("oauthConsent.keepalive"),
              }
            : null
        }
        trust={trust}
        error={error}
        grant={loaderData.grant}
        screen={loaderData.screen}
        choice={choice}
        decisionFields={evaluator ? { [CONSENT_SEAT_FIELD]: "evaluator" } : undefined}
        approveLabel={refused ? null : t("orgOauthConsent.approve")}
        denyLabel={t(refused ? "orgOauthConsent.evaluator.close" : "orgOauthConsent.deny")}
        busy={busy}
      />
    </EntranceFrame>
  );
}

/** A send cut off before the server's verdict stays in the face (D-248). */
export async function clientAction({ serverAction }: Route.ClientActionArgs) {
  return guardTransport(serverAction);
}
