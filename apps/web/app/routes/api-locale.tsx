import { getDb, setPersonLocale } from "@matchwire/db";
import { data, redirect } from "react-router";
import { isSupportedLocale } from "../i18n/config";
import { localeCookieHeader, sanitizeReturnTo } from "../i18n/locale";
import { CANDIDATE_HOME_HREF } from "../lib/candidate-home";
import { STAFF_HOME_HREF } from "../lib/staff-home";
import { CANDIDATE_SESSION_COOKIE_NAME, getCandidateSession } from "../session.server";
import { getStaffSession } from "../staff-session.server";
import type { Route } from "./+types/api-locale";

/**
 * Language-switch resource route (ADR-0099). Only an explicit user action writes
 * the `mw_locale` cookie; passive detection never does. A native form POST and
 * redirect apply the locale through a full SSR render.
 */

export async function loader() {
  return new Response(null, { status: 405, headers: { Allow: "POST" } });
}

function hasCandidateSessionCookie(request: Request): boolean {
  const names = (request.headers.get("cookie") ?? "")
    .split(";")
    .map((part) => part.trimStart().split("=", 1)[0]);
  return (
    names.includes(CANDIDATE_SESSION_COOKIE_NAME) ||
    names.includes(`__Secure-${CANDIDATE_SESSION_COOKIE_NAME}`)
  );
}

export async function action({ request }: Route.ActionArgs) {
  const form = await request.formData();
  const locale = form.get("locale");
  if (!isSupportedLocale(locale)) {
    // Reject unsupported values without writing a cookie.
    return data({ error: "unsupported locale" }, { status: 400 });
  }
  // The person whose preference is written ALWAYS comes from a server
  // session, never from the form. The hidden `realm` only names the face the
  // switch was made on, which the sessions cannot: someone signed in to both
  // faces sends both cookies on every request.
  // - `candidate` (the candidate shell's menu): the switch is the candidate's
  //   own, so the candidate session is resolved whether or not a staff
  //   session exists, and an unresolved one fails closed.
  // - `staff` or absent (the staff shell's menu, the entrance and public
  //   switchers): a staff session that resolves is persisted (its notification
  //   mail reads the same `persons.locale`); without one, a candidate session
  //   that resolves is persisted. Only an anonymous switch is cookie-only.
  const realm = form.get("realm");
  const staff = realm === "candidate" ? null : await getStaffSession(request);
  let personId: string | null = staff?.personId ?? null;
  if (staff === null) {
    const candidate = await getCandidateSession(request);
    if (candidate === null) {
      // A candidate-shell submission or candidate cookie that no longer
      // resolves must fail closed. Treating it as anonymous would emit a
      // success cookie while leaving the offline recipient preference stale.
      if (realm === "candidate" || hasCandidateSessionCookie(request)) {
        return data({ error: "candidate session unavailable" }, { status: 401 });
      }
    } else {
      personId = candidate.personId;
    }
  }
  if (personId !== null) {
    try {
      // DB first: a failed person write must not emit a success cookie.
      await setPersonLocale(getDb(), { personId, locale });
    } catch {
      return data({ error: "locale persistence failed" }, { status: 500 });
    }
  }
  // Permit only same-origin relative return paths; a missing or unsafe value
  // lands on the home of the face the switch was made on.
  const fallback = realm === "staff" ? STAFF_HOME_HREF : CANDIDATE_HOME_HREF;
  return redirect(sanitizeReturnTo(form.get("returnTo"), fallback), {
    headers: { "Set-Cookie": localeCookieHeader(locale) },
  });
}
