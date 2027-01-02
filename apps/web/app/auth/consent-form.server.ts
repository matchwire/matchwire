import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { StaffSession } from "../staff-session.server";
import { consentReturnHost } from "./consent-return-host";
import { CONSENT_ACT_FIELD, consentOptions } from "./consent-tier";
import { verifyConsentQuery } from "./mcp-oauth.server";
import { evaluatorConsentScopes } from "./staff-consent-groups";
import type { StaffConsentSeat } from "./staff-consent-seat.server";

type Actor = { personId: string } | StaffSession;

/** Bind the displayed seat to this person and this request, even after a promotion. */
export function signConsentScreen(
  secret: string,
  actor: Actor,
  query: string,
  seat?: StaffConsentSeat,
) {
  const identity =
    "organizationId" in actor
      ? ["staff", actor.personId, actor.authUserId, actor.organizationId, seat]
      : ["candidate", actor.personId];
  return createHmac("sha256", secret)
    .update(JSON.stringify(["consent-screen", identity, query]))
    .digest("base64url");
}

const fields = z.strictObject({
  _action: z.enum(["accept", "deny"]),
  oauth_query: z.string().min(1), // unbounded-string: the signed query already fits the HTTP request limit
  screen: z.string().max(43),
  consent_seat: z.literal("evaluator").optional(),
  [CONSENT_ACT_FIELD]: z.literal("on").optional(),
});

/**
 * The screen whose approval left the acts out, for the page that answers a
 * failed decision: it draws the switch turned off again, also without a script.
 */
export function declinedActs(form: FormData) {
  const screen = form.get("screen");
  return form.get("_action") === "accept" &&
    !form.has(CONSENT_ACT_FIELD) &&
    typeof screen === "string" &&
    screen.length === 43
    ? screen
    : null;
}

export async function consentDecision(form: FormData, secret: string, actor: Actor) {
  const parsed = fields.safeParse(Object.fromEntries(form));
  if (!parsed.success || [...form.keys()].length !== Object.keys(parsed.data).length) return null;
  const { _action, oauth_query, screen, consent_seat, act } = parsed.data;
  const seat = "organizationId" in actor ? (consent_seat ?? "full") : undefined;
  if (consent_seat && !seat) return null;
  const expected = signConsentScreen(secret, actor, oauth_query, seat);
  const actual = Buffer.from(screen);
  if (actual.length !== expected.length || !timingSafeEqual(actual, Buffer.from(expected)))
    return null;
  const grant = await verifyConsentQuery(new URLSearchParams(oauth_query), secret);
  if (!grant || grant.oauthQuery !== oauth_query || !grant.scopes.length) return null;
  if (_action === "deny") return { accept: false, oauth_query };

  if (grant.redirectURI !== null && consentReturnHost(grant.redirectURI) === null) return null;
  const options = consentOptions(
    seat === "evaluator" ? evaluatorConsentScopes(grant.scopes) : grant.scopes,
  );
  // Only a request that offers the choice may carry its answer. The views
  // alone are what an approval without the field grants.
  if (act !== undefined && options.read === null) return null;
  const selected = options.read === null || act === "on" ? options.full : options.read;
  return { accept: true, scope: selected.join(" "), oauth_query };
}
