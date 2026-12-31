import { getDb, getOrgMembership } from "@matchwire/db";
import { useTranslation } from "react-i18next";
import { type FormEvent, useEffect, useRef, useState } from "react";
import {
  data,
  Form,
  redirect,
  replace,
  type ShouldRevalidateFunction,
  useFetcher,
  useNavigate,
  useNavigation,
} from "react-router";
import { sanitizeRealmReturnTo } from "../auth/return-to.server";
import {
  changeStaffPassword,
  enableStaffTwoFactor,
  hasStaffCredential,
  openStaffTwoFactorSetup,
  sealStaffTwoFactorSetup,
  staffTwoFactorStartAsksPassword,
  verifyStaffTwoFactorSetup,
} from "../auth/staff-actions.server";
import { EntranceFrame } from "../components/auth/entrance";
import { TwoFactorBackupCodes, TwoFactorSetup } from "../components/auth/two-factor-setup";
import {
  isPasswordChangeField,
  PASSWORD_CHANGE_FIELDS,
  PasswordChangeForm,
  type PasswordChangeRefusal,
} from "../components/password-change-form";
import { landingOptions } from "../components/landing-focus";
import { Banner } from "../components/ui/banner";
import { Button } from "../components/ui/button";
import { Card, CardTitle } from "../components/ui/card";
import { cn, FOCUS_RING } from "../components/ui/cn";
import { Confirm } from "../components/ui/confirm";
import { Field } from "../components/ui/field";
import { Input } from "../components/ui/input";
import { toast } from "../components/ui/toast";
import { useFieldRefusal } from "../components/ui/use-field-refusal";
import { getInstance } from "../i18n/i18next.server";
import { loadOrgProfile, setStaffTwoFactorPolicy } from "../org.server";
import { requireStaffSession, type StaffSession } from "../staff-session.server";
import { useLastVerdict, useSendFailed } from "../lib/use-send-failed";
import type { Route } from "./+types/org-onboarding";
import { STAFF_HOME_HREF } from "../lib/staff-home";
import { SendFailedBanner } from "../components/ui/send-failed-banner";
import { isTransportFailed, guardTransport } from "../lib/transport-failure";

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: loaderData?.metaTitle ?? "matchwire" }];
}

/**
 * Staff account-state onboarding — the destination of both
 * `requireStaffSession` account gates (hence the two skip flags: this IS
 * the completion surface). Shell-less by design: while a gate holds, every
 * staff surface bounces here, so the navigation would be dead links.
 * Steps in gate order — the forced first-password change (bootstrap-admin
 * accounts), then TOTP registration when the organization requires
 * two-factor. An admin may instead WAIVE the organization requirement
 * (the same `/org` policy knob, surfaced here because the knob itself sits
 * behind the gate — without this, a founder who cannot run an
 * authenticator app is locked out of their own opt-out). Completing or
 * waiving resumes the interrupted destination (`returnTo`, sanitized; the
 * gates attach it, and this surface is fenced out of it).
 *
 * The waiver is confirmed in place before it is sent, and it leaves on the
 * page's own fetcher with the `_panel` marker (the repo-wide "answer data,
 * not a redirect" flag of fetcher posts): the action then answers with a
 * completion naming the destination, the page says so in a toast and
 * navigates there itself. A POST without the marker keeps the redirect.
 */
export async function loader({ request, context }: Route.LoaderArgs) {
  // The legal-consent gate stays LIVE here: it stands ahead of the two
  // account-state gates, so a person who has not consented is sent to
  // /org/legal-notice — whose own loader skips these two gates and renders —
  // and comes back once they have. Consent first, then setup.
  const session = await requireStaffSession(request, {
    skipTwoFactorGate: true,
    skipPasswordChangeGate: true,
  });
  const org = await loadOrgProfile({ organizationId: session.organizationId });
  const needsPassword = session.requirePasswordChange;
  const needsTwoFactor = twoFactorStepPending(session, org.requireStaffTwoFactor);
  // The notice is read once: every answer below clears it, so a reload
  // shows the step without it.
  const passwordChanged = hasPasswordChangedNotice(request);
  const cleared = passwordChanged ? { headers: clearPasswordChangedNoticeHeaders() } : undefined;
  if (!needsPassword && !needsTwoFactor) throw redirect(destinationFrom(request), cleared);
  const membership = await getOrgMembership(
    getDb(),
    { organizationId: session.organizationId },
    { personId: session.personId },
  );
  const { t } = getInstance(context);
  const step = needsPassword ? ("password" as const) : ("2fa" as const);
  const payload = {
    metaTitle: t("auth:staffOnboarding.metaTitle"),
    email: session.email,
    orgName: org.name,
    step,
    // Read on the two-factor step only: the start's field is drawn by the
    // one rule its write reads (docs/decisions/0273).
    twoFactorStartAsksPassword:
      step === "2fa" ? await staffTwoFactorStartAsksPassword(request) : true,
    // A person with no password (created by single sign-on, here on a
    // passkey sign-in) is shown no start: no password they type would pass,
    // so the step says why and how to get past it. The password
    // step is reached only by a holder of the initial password.
    hasCredential: step === "2fa" ? await hasStaffCredential(session.authUserId) : true,
    isAdmin: membership?.role === "admin",
    passwordChanged,
  };
  return cleared === undefined ? payload : data(payload, cleared);
}

/**
 * A completed waiver lands by the page's own navigation, right after its
 * toast. Left to revalidation, this loader's "no step left" redirect can
 * take the page away before the completion is ever rendered — the toast
 * would then depend on which of the two reached the screen first.
 */
export const shouldRevalidate: ShouldRevalidateFunction = ({
  actionResult,
  defaultShouldRevalidate,
  formMethod,
}) => {
  // A send cut off before the verdict changed nothing on the server, and in
  // an outage the re-read would fail and replace the face (D-248).
  if (formMethod !== undefined && isTransportFailed(actionResult)) return false;
  const waived =
    typeof actionResult === "object" && actionResult !== null && "waived" in actionResult;
  return waived ? false : defaultShouldRevalidate;
};

export async function action({ request, context }: Route.ActionArgs) {
  // Same as the loader: the legal gate stays live, the account-state gates
  // are this surface's own.
  const session = await requireStaffSession(request, {
    skipTwoFactorGate: true,
    skipPasswordChangeGate: true,
  });
  const { t } = getInstance(context);
  const form = await request.formData();
  const intent = String(form.get("intent") ?? "");
  const destination = destinationFrom(request);

  if (intent === "change-password") {
    const fields = {
      currentPassword: String(form.get("currentPassword") ?? ""),
      newPassword: String(form.get("newPassword") ?? ""),
      confirmPassword: String(form.get("confirmPassword") ?? ""),
    };
    // An empty field is that field's own refusal (D-216 (g)), named in form
    // order; the helper's all-fields sentence stays its floor for other callers.
    const empty = PASSWORD_CHANGE_FIELDS.find((field) => fields[field] === "");
    if (empty !== undefined) {
      return data({ error: t("auth:errors.passwordRequired"), field: empty }, { status: 400 });
    }
    const result = await changeStaffPassword(request, fields);
    if (!result.ok) return data({ error: result.error }, { status: result.status });
    // The session was ROTATED (revokeOtherSessions), so the answer is a
    // redirect back here carrying the new cookie. A data answer would leave
    // a send without JavaScript to the loader of the same request, which
    // still reads the old cookie and finds no session. The loader then
    // decides the next step on the NEW session (whose two-factor state is
    // the one that counts) and shows the notice once.
    const headers = new Headers(result.headers);
    headers.append("Set-Cookie", passwordChangedNoticeCookie());
    return replace(onboardingLocation(request), { headers });
  }

  if (intent === "enable-2fa") {
    // Whether an empty password is refused is the session's to say, inside
    // the start (docs/decisions/0273); that refusal names the field and
    // renders under it (D-216 (g)), and a wrong password keeps the Banner.
    const result = await enableStaffTwoFactor(request, {
      password: String(form.get("password") ?? ""),
      passwordFieldSent: form.get("passwordField") !== "absent",
    });
    if (!result.ok) {
      return "field" in result
        ? data({ error: result.error, field: result.field }, { status: result.status })
        : data({ error: result.error }, { status: result.status });
    }
    // The seal is what the verification form carries so a rejected code can
    // redraw this same registration — backup codes included, since this
    // surface shows them BEFORE activation.
    const setup = { totpUri: result.totpUri, backupCodes: result.backupCodes };
    const setupToken = await sealStaffTwoFactorSetup(session.authUserId, setup);
    return data({ ...setup, setupToken }, { headers: result.headers });
  }

  if (intent === "activate-2fa") {
    const code = String(form.get("code") ?? "").trim();
    // A rejected (or empty) code answers "same registration, wrong code":
    // the seal the form carried is opened and its QR material and backup
    // codes go back, so this page — drawn from the POST response, with or
    // without JavaScript — keeps the registration on screen. Nothing is
    // re-issued, and no secret is read from storage (see
    // `openStaffTwoFactorSetup`). A seal that does not open leaves the old
    // answer: the password step.
    const retry = async (status: number, codeError: string) => {
      const setupToken = form.get("setupToken");
      const kept = await openStaffTwoFactorSetup(session.authUserId, setupToken);
      return kept === null
        ? data({ error: t("auth:errors.totpInvalid") }, { status })
        : data({ ...kept, setupToken: String(setupToken), codeError }, { status });
    };
    // The empty code keeps the same shape (the no-JavaScript leg stays on
    // the registration) with the field's own sentence (D-226).
    if (code === "") return retry(400, t("auth:errors.codeRequired"));
    const result = await verifyStaffTwoFactorSetup(request, { code });
    if (!result.ok) {
      if (result.codeRejected) return retry(result.status, t("auth:security.twoFactorCodeRetry"));
      return data({ error: result.error }, { status: result.status });
    }
    // Registration complete — the gate is satisfied; resume the interrupted
    // destination with the ROTATED session cookie.
    return redirect(destination, { headers: result.headers });
  }

  if (intent === "waive-2fa-requirement") {
    // Enforce password rotation on the server before an administrator can weaken the
    // organization policy. A hidden control cannot enforce this order.
    if (session.requirePasswordChange) {
      return data({ error: t("auth:staffOnboarding.waivePasswordFirst") }, { status: 403 });
    }
    const membership = await getOrgMembership(
      getDb(),
      { organizationId: session.organizationId },
      { personId: session.personId },
    );
    if (membership?.role !== "admin") {
      return data({ error: t("org:errors.adminOnly") }, { status: 403 });
    }
    await setStaffTwoFactorPolicy({ organizationId: session.organizationId }, { required: false });
    // The page's fetcher gets a completion to announce, and the destination
    // it then navigates to.
    if (form.get("_panel") === "1") return data({ waived: true as const, destination });
    // With the requirement off the gate passes; a still-pending password
    // step simply routes back here with the same returnTo.
    return redirect(destination);
  }

  return data({ error: t("org:errors.unknownAction") }, { status: 400 });
}

function twoFactorStepPending(session: StaffSession, orgRequiresTwoFactor: boolean): boolean {
  return orgRequiresTwoFactor && !session.twoFactorEnabled && !session.ssoAuthenticated;
}

/**
 * Where finishing (or waiving) resumes: the gate-attached returnTo when it
 * sanitizes, the realm's home otherwise. Forms post to the current URL, so
 * the action reads the same query the loader rendered under — no hidden
 * carrier inputs needed.
 */
function destinationFrom(request: Request): string {
  const returnTo = new URL(request.url).searchParams.get("returnTo");
  return sanitizeRealmReturnTo("staff", returnTo) ?? STAFF_HOME_HREF;
}

/** This surface again, with the returnTo it was opened under when that one sanitizes. */
function onboardingLocation(request: Request): string {
  const returnTo = sanitizeRealmReturnTo(
    "staff",
    new URL(request.url).searchParams.get("returnTo"),
  );
  return returnTo === null
    ? "/org/onboarding"
    : `/org/onboarding?returnTo=${encodeURIComponent(returnTo)}`;
}

/**
 * The one-shot "password changed" notice carried across the redirect that
 * follows a successful change (the jobs list's `mw_jobs_missing` shape). It
 * holds a mark and nothing about the person; the session alone decides the
 * step. Path=/ so the client loader's `/org/onboarding.data` read sees it.
 */
const PASSWORD_CHANGED_COOKIE = "mw_onboarding_password_changed";
const PASSWORD_CHANGED_MAX_AGE_SECONDS = 60;

function passwordChangedCookieAttributes(maxAge: number): string {
  const attributes = ["Path=/", `Max-Age=${maxAge}`, "SameSite=Lax", "HttpOnly"];
  if (process.env.NODE_ENV === "production") attributes.push("Secure");
  return attributes.join("; ");
}

function passwordChangedNoticeCookie(): string {
  return `${PASSWORD_CHANGED_COOKIE}=1; ${passwordChangedCookieAttributes(PASSWORD_CHANGED_MAX_AGE_SECONDS)}`;
}

function hasPasswordChangedNotice(request: Request): boolean {
  const cookieHeader = request.headers.get("cookie");
  if (cookieHeader === null) return false;
  return cookieHeader.split(";").some((pair) => pair.trim() === `${PASSWORD_CHANGED_COOKIE}=1`);
}

function clearPasswordChangedNoticeHeaders(): Headers {
  return new Headers({
    "Set-Cookie": `${PASSWORD_CHANGED_COOKIE}=; ${passwordChangedCookieAttributes(0)}`,
  });
}

export default function OrgOnboarding({ loaderData, actionData: rawAnswer }: Route.ComponentProps) {
  const { t } = useTranslation("auth");
  const navigation = useNavigation();
  const waive = useFetcher<typeof action>();
  const busy = navigation.state !== "idle" || waive.state !== "idle";
  // Two rails answer on this page (the navigating forms and the waiver's
  // fetcher) and the band shows the LATEST answer's refusal: an old refusal
  // from one rail must not sit over what the other has said since.
  const [answers, setAnswers] = useState({
    action: rawAnswer,
    waive: waive.data,
    latest: "action" as "action" | "waive",
  });
  if (answers.action !== rawAnswer || answers.waive !== waive.data) {
    setAnswers({
      action: rawAnswer,
      waive: waive.data,
      latest: answers.waive !== waive.data ? "waive" : "action",
    });
  }
  const answer = answers.latest === "waive" ? waive.data : rawAnswer;
  // The steps read the last answer that reached a verdict: a 2FA activation
  // cut off before the server keeps its QR, code field and activate hand, so
  // the retry sends the same code for the same secret (D-248).
  const actionData = useLastVerdict(rawAnswer);
  // A step cut off before the verdict keeps its fields; its button is the retry (D-248).
  const sendFailed = useSendFailed(answer);
  // A field-bound refusal renders under its field, never in the Banner (D-216).
  const error =
    answer !== undefined && "error" in answer && !("field" in answer) ? answer.error : null;
  const fieldRefusal =
    actionData !== undefined && "error" in actionData && "field" in actionData ? actionData : null;
  // The 2FA start's one field; the password step's three go to the shared form.
  const startPasswordRefusal =
    fieldRefusal !== null && fieldRefusal.field === "password" ? fieldRefusal.error : null;
  const [passwordError, setPasswordError] = useFieldRefusal(startPasswordRefusal, actionData);
  const passwordChangeRefusal: PasswordChangeRefusal | null =
    fieldRefusal !== null && isPasswordChangeField(fieldRefusal.field)
      ? { field: fieldRefusal.field, error: fieldRefusal.error }
      : null;
  const passwordRef = useRef<HTMLInputElement>(null);
  // The start's field: drawn when the loader says the start asks for it, and
  // from the first answer that asks for it on — a face drawn while the
  // session was recent may send after it is not, and the field then stays.
  const [startAskedHere, setStartAskedHere] = useState(false);
  const startAsksPassword =
    loaderData.twoFactorStartAsksPassword || startAskedHere || startPasswordRefusal !== null;
  const handledRefusal = useRef<unknown>(undefined);
  useEffect(() => {
    if (startPasswordRefusal === null || handledRefusal.current === actionData) return;
    handledRefusal.current = actionData;
    setStartAskedHere(true);
    passwordRef.current?.focus();
  }, [startPasswordRefusal, actionData]);
  /**
   * The client's own empty check before the send (D-216): the browser's
   * bubble never speaks (`noValidate`); an empty value puts the catalog's
   * sentence under the field and keeps the focus there. A face without the
   * field sends as it is.
   */
  const refuseEmptyPassword = (event: FormEvent<HTMLFormElement>) => {
    if (!startAsksPassword || (passwordRef.current?.value ?? "") !== "") return;
    event.preventDefault();
    setPasswordError(t("errors.passwordRequired"));
    passwordRef.current?.focus();
  };
  const setup = actionData !== undefined && "totpUri" in actionData ? actionData : null;
  // Present only on the answer to a rejected code (same registration kept).
  const codeError =
    setup !== null && "codeError" in setup && typeof setup.codeError === "string"
      ? setup.codeError
      : null;
  // Read off the loader alone: the change answers with a redirect, and the
  // next post's revalidation finds the notice already cleared.
  const passwordChanged = loaderData.passwordChanged;
  const waivedTo =
    waive.data !== undefined && "waived" in waive.data ? waive.data.destination : null;
  const waivedToast = t("staffOnboarding.waivedToast");
  const navigate = useNavigate();
  // The completion is announced, then the page leaves for the destination
  // (the root's toast outlet outlives it). `shouldRevalidate` keeps the
  // loader's own redirect from getting there first.
  useEffect(() => {
    if (waivedTo === null) return;
    toast({ title: waivedToast, dedupeKey: "onboarding-2fa-waived" });
    // The destination's heading is read on arrival (`landing-focus.tsx`):
    // the waiver's own fetcher ends on no navigation, so the move says so.
    void navigate(waivedTo, { replace: true, ...landingOptions() });
  }, [waivedTo, waivedToast, navigate]);

  return (
    <EntranceFrame policyLinks={false}>
      <Card padding="lg" className="w-full">
        <CardTitle as="h1">{t("staffOnboarding.title")}</CardTitle>
        <p className="mt-2 text-fg-muted text-sub" data-testid="onboarding-account">
          {loaderData.orgName} / {loaderData.email}
        </p>
        {error !== null ? (
          <Banner variant="error" className="mt-3" data-testid="onboarding-error">
            {error}
          </Banner>
        ) : null}
        {sendFailed !== null ? <SendFailedBanner className="mt-3" /> : null}
        {loaderData.step === "password" ? (
          <>
            <h2 className="m-0 mt-4 font-bold text-fg text-title">
              {t("staffOnboarding.passwordHeading")}
            </h2>
            <p className="mt-2 text-sub">{t("staffOnboarding.passwordLead")}</p>
            <PasswordChangeForm
              busy={busy}
              sending={navigation.formData?.get("intent") === "change-password"}
              answer={actionData}
              refusal={passwordChangeRefusal}
            />
          </>
        ) : (
          <>
            <h2 className="m-0 mt-4 font-bold text-fg text-title">
              {t("staffOnboarding.twoFactorHeading")}
            </h2>
            <p className="mt-2 text-sub" data-testid="onboarding-2fa-lead">
              {t("staffOnboarding.twoFactorLead")}
            </p>
            {passwordChanged ? (
              <Banner variant="success" className="mt-3" data-testid="onboarding-password-changed">
                {t("security.passwordChanged")}
              </Banner>
            ) : null}
            {setup !== null ? (
              <div className="mt-4">
                {/* Activation here REDIRECTS to the interrupted destination
                    (the gate's completion contract), so the codes must be
                    saved before the last step, not after it. */}
                <TwoFactorSetup
                  totpUri={setup.totpUri}
                  busy={busy}
                  testIdPrefix="onboarding"
                  manualKeyDefaultOpen
                  codeError={codeError}
                  answer={actionData}
                  setupToken={setup.setupToken}
                >
                  <TwoFactorBackupCodes
                    codes={setup.backupCodes}
                    lead={t("security.twoFactorBackupBeforeLead")}
                    testIdPrefix="onboarding"
                  />
                </TwoFactorSetup>
              </div>
            ) : !loaderData.hasCredential ? (
              // No password to register with (D-225/D-226): the
              // start is not drawn, the step says why and names the way on;
              // the sign-out at the bottom is that way.
              <>
                <p className="mt-4 text-sub" data-testid="onboarding-2fa-start-unavailable">
                  {t("security.twoFactorStartSsoUnavailable")}
                </p>
                <p className="mt-2 text-sub" data-testid="onboarding-2fa-sso-exit">
                  {t("staffOnboarding.twoFactorSsoExit")}
                </p>
              </>
            ) : (
              <Form
                method="post"
                className="mt-4 flex flex-col gap-3"
                noValidate
                onSubmit={refuseEmptyPassword}
              >
                <input type="hidden" name="intent" value="enable-2fa" />
                {startAsksPassword ? (
                  <Field
                    label={t("field.password")}
                    hint={t("security.twoFactorStartHint")}
                    required
                    error={passwordError}
                    errorTestId="onboarding-2fa-password-error"
                  >
                    <Input
                      ref={passwordRef}
                      type="password"
                      name="password"
                      autoComplete="current-password"
                      data-testid="onboarding-2fa-password"
                      onChange={() => setPasswordError(null)}
                    />
                  </Field>
                ) : (
                  // The form says it drew no field, so a send the session
                  // asks again reads as a recheck, not as an empty field.
                  <input type="hidden" name="passwordField" value="absent" />
                )}
                <div>
                  <Button
                    type="submit"
                    variant="solid"
                    busy={navigation.formData?.get("intent") === "enable-2fa"}
                    disabled={busy}
                    data-testid="onboarding-2fa-start"
                  >
                    {t("security.twoFactorStart")}
                  </Button>
                </div>
              </Form>
            )}
            {loaderData.isAdmin ? (
              <div className="mt-5 border-border-soft border-t pt-4">
                <p className="text-fg-muted text-sub">{t("staffOnboarding.waiveLead")}</p>
                {/* An organization-wide policy change: confirmed in place
                    before it is sent. Neutral frame and an outline confirm —
                    the waiver is reversible from the organization settings,
                    and the entrance keeps ONE solid button (the registration). */}
                <div className="mt-2">
                  <Confirm
                    trigger={
                      <Button variant="outline" disabled={busy} data-testid="onboarding-2fa-waive">
                        {t("staffOnboarding.waiveButton")}
                      </Button>
                    }
                    question={
                      <span data-testid="onboarding-2fa-waive-question">
                        {t("staffOnboarding.waiveConfirmQuestion")}
                      </span>
                    }
                    cancelLabel={t("staffOnboarding.waiveCancel")}
                  >
                    <waive.Form method="post" className="inline-flex">
                      <input type="hidden" name="intent" value="waive-2fa-requirement" />
                      <input type="hidden" name="_panel" value="1" />
                      <Button
                        type="submit"
                        variant="outline"
                        disabled={busy}
                        data-testid="onboarding-2fa-waive-confirm"
                      >
                        {t("staffOnboarding.waiveConfirm")}
                      </Button>
                    </waive.Form>
                  </Confirm>
                </div>
              </div>
            ) : (
              <p
                className="mt-5 border-border-soft border-t pt-4 text-fg-muted text-sub"
                data-testid="onboarding-member-note"
              >
                {t("staffOnboarding.memberNote")}
              </p>
            )}
          </>
        )}
        {/* The quiet account-switch escape (EntranceCrossLink posture): the
            shell — and with it the ONLY other signout surface, the context
            menu — is unreachable while the gates hold, so this page carries
            its own (design rule 8's named exception). */}
        <Form
          method="post"
          action="/org/signout"
          className="mt-5 border-border-soft border-t pt-3.5 text-center"
        >
          <p className="m-0 text-fg-faint text-sub">
            {t("staffOnboarding.signOutLead")}{" "}
            <button
              type="submit"
              className={cn(
                "coarse-hit-target inline-flex items-center text-fg-muted underline underline-offset-2",
                FOCUS_RING,
              )}
              data-testid="onboarding-signout"
            >
              {t("staffOnboarding.signOut")}
            </button>
          </p>
        </Form>
      </Card>
    </EntranceFrame>
  );
}

/** A send cut off before the server's verdict stays in the face (D-248). */
export async function clientAction({ serverAction }: Route.ClientActionArgs) {
  return guardTransport(serverAction);
}
