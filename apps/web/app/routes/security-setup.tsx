import { getDb, getPersonOnboardedAt } from "@matchwire/db";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { data, Form, Link, redirect, useNavigation } from "react-router";
import {
  activateCandidateSmsTwoFactor,
  activateCandidateSmsTwoFactorWithNewNumber,
  candidateTwoFactorStartAsksPassword,
  getCandidateSmsEnrollment,
  hasCandidateCredential,
  isCandidateTwoFactorEnabled,
  resendCandidateSmsEnrollPhone,
  sendCandidateSmsEnrollCode,
  startCandidateSmsEnrollPhone,
  startCandidateSmsTwoFactor,
} from "../auth/candidate-actions.server";
import {
  candidateActivationRequest,
  holdCandidateActivationAnswer,
} from "../auth/candidate-two-factor-activation.server";
import { EntranceFrame } from "../components/auth/entrance";
import {
  SmsEnrollmentCodeStage,
  SmsEnrollmentInputStage,
  smsCodeHandSending,
} from "../components/auth/sms-enrollment";
import { TwoFactorBackupCodes } from "../components/auth/two-factor-setup";
import { Banner } from "../components/ui/banner";
import { Button, buttonVariants } from "../components/ui/button";
import { Card, CardTitle } from "../components/ui/card";
import { cn, FOCUS_RING } from "../components/ui/cn";
import { Field } from "../components/ui/field";
import { Input } from "../components/ui/input";
import { joinedOtpCode } from "../components/ui/otp-input";
import { SendFailedBanner } from "../components/ui/send-failed-banner";
import { useFieldRefusal } from "../components/ui/use-field-refusal";
import { sanitizeRealmReturnTo } from "../auth/return-to.server";
import { getInstance } from "../i18n/i18next.server";
import { CANDIDATE_HOME_HREF } from "../lib/candidate-home";
import { guardTransport } from "../lib/transport-failure";
import { useLastVerdict, useSendFailed } from "../lib/use-send-failed";
import { loadPhoneView, phoneErrorStatus } from "../phone.server";
import { requireCandidateSession } from "../session.server";
import type { Route } from "./+types/security-setup";

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: loaderData?.metaTitle ?? "matchwire" }];
}

/**
 * Let candidates skip SMS enrollment after initial consent. It is optional even when the
 * staff realm requires a second factor.
 */
export async function loader({ request: sent, context }: Route.LoaderArgs) {
  // After an activation sent without JavaScript this loader runs in the
  // action's own request, whose cookies name the session the activation
  // replaced: the person is read with the answer's new session, and the
  // enabled account stays on the sheet for the completion face that request
  // draws. A reload afterwards is an ordinary request and steps
  // aside to the destination, the show-once codes gone.
  const activated = candidateActivationRequest(sent, context);
  const request = activated ?? sent;
  const session = await requireCandidateSession(request);
  const next = nextDestination(request);
  // The sheet exists only inside the onboarding walk: the onboarded have
  // settings, and an enabled account has nothing left to register here.
  if ((await getPersonOnboardedAt(getDb(), session.personId)) !== null) throw redirect(next);
  if (activated === null && (await isCandidateTwoFactorEnabled(session.personId))) {
    throw redirect(next);
  }
  const view = await loadPhoneView(session.personId);
  if (!view.smsConfigured) throw redirect(next);
  const { t } = getInstance(context);
  return {
    metaTitle: t("auth:candidateOnboarding.metaTitle"),
    email: session.email,
    next,
    hasCredential: await hasCandidateCredential(session.personId),
    // Whether the start draws the password field: not for a person verified
    // a moment ago who has not registered yet (docs/decisions/0273).
    twoFactorStartAsksPassword: await candidateTwoFactorStartAsksPassword(request),
    allowedCountries: view.allowedCountries,
    // Server-derived resume: a reload during the code stage lands back ON
    // the code stage (the settings tab's posture).
    enrollment: await getCandidateSmsEnrollment(request, {
      personId: session.personId,
      phone: view.phone,
      pending: view.pending,
    }),
  };
}

/**
 * The carried destination when it sanitizes, the candidate home
 * (`CANDIDATE_HOME_HREF`, ADR-0240) otherwise — the home loader bounces a
 * person who has not finished onboarding to /profile. The sheet's own path
 * is a restorable candidate location (a signed-out arrival comes back here),
 * so it can arrive as its own returnTo — the consent face carries whatever
 * the gate attached. That case unwraps ONE level: the sheet's own inner
 * returnTo (if any) is the destination, and a bare sheet collapses to the
 * home, so skip never lands on the sheet a second time.
 */
function nextDestination(request: Request): string {
  const outer = sanitizeRealmReturnTo(
    "candidate",
    new URL(request.url).searchParams.get("returnTo"),
  );
  if (outer === null) return CANDIDATE_HOME_HREF;
  const carried = new URL(outer, request.url);
  if (!isSheetPath(carried.pathname)) return outer;
  const inner = sanitizeRealmReturnTo("candidate", carried.searchParams.get("returnTo"));
  return inner === null || isSheetPath(new URL(inner, request.url).pathname)
    ? CANDIDATE_HOME_HREF
    : inner;
}

/** Route matching is case-insensitive and tolerates a trailing slash; so does this. */
function isSheetPath(pathname: string): boolean {
  return pathname.toLowerCase().replace(/\/+$/, "") === "/security-setup";
}

export async function action({ request, context }: Route.ActionArgs) {
  const session = await requireCandidateSession(request);
  const { t } = getInstance(context);
  const form = await request.formData();
  const intent = String(form.get("intent") ?? "");

  if (intent === "start-2fa") {
    const view = await loadPhoneView(session.personId);
    if (!view.smsConfigured) {
      // The unconfigured deployment renders no start face — a raw POST gets
      // the same honest refusal (the settings wire's R11 posture).
      return data({ error: t("auth:twoFactorSms.error.sms_unconfigured") }, { status: 400 });
    }
    const password = String(form.get("password") ?? "");
    const result = await startCandidateSmsTwoFactor(request, {
      ...(password === "" ? {} : { password }),
      passwordFieldSent: form.has("password"),
      personId: session.personId,
    });
    if (!result.ok) return refused(result);
    if (result.stage === "input") return data({ twoFactorStage: "input" as const });
    return data({
      twoFactorStage: "code" as const,
      sentTo: result.phone,
      expiresAt: result.expiresAt,
    });
  }

  if (intent === "start-2fa-phone") {
    const contactUse = String(form.get("contactUse") ?? "") === "on";
    const result = await startCandidateSmsEnrollPhone(request, {
      personId: session.personId,
      callingCode: String(form.get("countryCode") ?? ""),
      nationalNumber: String(form.get("phoneNumber") ?? ""),
      contactUse,
    });
    // A session that has not passed the start answers with the start face.
    if (!result.ok && "twoFactorStage" in result) return refused(result);
    // A refused number answers with the stage it was sent from: the face
    // that draws this answer — the server's own render included — is the
    // number entry again, never the start face.
    if (!result.ok) {
      return data(
        { error: t(`settings:phone.error.${result.error}`), twoFactorStage: "input" as const },
        { status: phoneErrorStatus(result.error) },
      );
    }
    const view = await loadPhoneView(session.personId);
    if (view.pending === null) {
      return data(
        { error: t("common:error.invalidSubmission"), twoFactorStage: "input" as const },
        { status: 400 },
      );
    }
    return data({
      twoFactorStage: "code" as const,
      sentTo: view.pending.phone,
      expiresAt: view.pending.expiresAt,
    });
  }

  if (intent === "resend-2fa-code") {
    const view = await loadPhoneView(session.personId);
    if (view.pending !== null) {
      // Input lane: the phone-verification request owns expiry and caps.
      const result = await resendCandidateSmsEnrollPhone(request, session.personId);
      if (!result.ok && "twoFactorStage" in result) return refused(result);
      if (!result.ok) {
        return data(
          { error: t(`settings:phone.error.${result.error}`) },
          { status: phoneErrorStatus(result.error) },
        );
      }
      const after = await loadPhoneView(session.personId);
      if (after.pending === null) {
        return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
      }
      return data({
        twoFactorStage: "code" as const,
        sentTo: after.pending.phone,
        expiresAt: after.pending.expiresAt,
      });
    }
    if (view.phone === null) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    const result = await sendCandidateSmsEnrollCode(request);
    if (!result.ok) return refused(result);
    return data({
      twoFactorStage: "code" as const,
      sentTo: view.phone,
      expiresAt: result.expiresAt,
    });
  }

  if (intent === "activate-2fa") {
    // Each of the six boxes sends its own `code`, read joined.
    const code = joinedOtpCode(form, "code");
    if (code === "") return data({ error: t("auth:errors.smsCodeInvalid") }, { status: 400 });
    const view = await loadPhoneView(session.personId);
    const result =
      view.pending !== null
        ? await activateCandidateSmsTwoFactorWithNewNumber(request, {
            code,
            personId: session.personId,
          })
        : await activateCandidateSmsTwoFactor(request, { code, personId: session.personId });
    if (!result.ok) return refused(result);
    // The session was ROTATED: hand the new cookie to the browser, and to
    // this request's own loader when the send came without JavaScript.
    holdCandidateActivationAnswer(context, result.headers);
    return data(
      { activated: true as const, backupCodes: result.backupCodes },
      { headers: result.headers },
    );
  }

  return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
}

/**
 * A refused verb: its sentence, and the start face's stage when the session
 * has not passed the start — the face that draws it, the server's own render
 * included, is the start face, never a phone stage.
 */
function refused(result: {
  status: number;
  error: string;
  twoFactorStage?: "start";
  field?: "password";
}) {
  if (result.field !== undefined) {
    return data({ error: result.error, field: result.field }, { status: result.status });
  }
  return result.twoFactorStage === undefined
    ? data({ error: result.error }, { status: result.status })
    : data(
        { error: result.error, twoFactorStage: result.twoFactorStage },
        { status: result.status },
      );
}

/**
 * Whether the answer is a step refused for want of a start. Read off the
 * value: the action's inferred answer type folds `{ error, twoFactorStage }`
 * into its plain `{ error }` arm, so the stage cannot be narrowed to.
 */
function answersStartFace(answer: unknown): boolean {
  return (
    typeof answer === "object" &&
    answer !== null &&
    "twoFactorStage" in answer &&
    answer.twoFactorStage === "start"
  );
}

/**
 * The sentence of a start refused for its password, bound to the start's
 * password field (D-216 (g)), or null. Read off the value for the same
 * reason as `answersStartFace`.
 */
function startPasswordRefusalOf(answer: unknown): string | null {
  return typeof answer === "object" &&
    answer !== null &&
    "field" in answer &&
    answer.field === "password" &&
    "error" in answer &&
    typeof answer.error === "string"
    ? answer.error
    : null;
}

/**
 * Activation flips 2FA on, and a revalidated loader would 302 the
 * completion face away to the destination before the show-once codes were saved
 * (D-021) — so exactly that response skips revalidation. A later reload
 * takes the redirect, matching the settings tab's "leaving loses the
 * codes" posture.
 */
export function shouldRevalidate({
  actionResult,
  defaultShouldRevalidate,
}: {
  actionResult?: unknown;
  defaultShouldRevalidate: boolean;
}): boolean {
  if (actionResult !== null && typeof actionResult === "object" && "activated" in actionResult) {
    return false;
  }
  return defaultShouldRevalidate;
}

export default function SecuritySetup({ loaderData, actionData: answer }: Route.ComponentProps) {
  const { t } = useTranslation("auth");
  const navigation = useNavigation();
  const busy = navigation.state !== "idle";
  // Which hand of the SMS stages is sending: the pressed one spins (§8).
  const sendingIntent = busy ? String(navigation.formData?.get("intent") ?? "") : null;
  // A send cut off before the verdict keeps the stage it was on and the
  // digits typed in it; the stage's own button is the retry (D-248).
  const sendFailed = useSendFailed(answer);
  const actionData = useLastVerdict(answer);
  // A refusal bound to the start's password field sits under the field,
  // never in the band (D-216 (g)).
  const startPasswordRefusal = startPasswordRefusalOf(actionData);
  const error =
    actionData !== undefined && "error" in actionData && startPasswordRefusal === null
      ? actionData.error
      : null;
  const activated =
    actionData !== undefined && "activated" in actionData
      ? { backupCodes: actionData.backupCodes }
      : null;

  const [contactUse, setContactUse] = useState(true);
  const [code, setCode] = useState("");
  // The start's password field: drawn when the loader says the start asks
  // for it, and from the first answer that asks for it on (a face drawn while
  // the session was recent, sent after it was not). A refused send keeps the
  // loader's read, so the answer itself draws the field and keeps it drawn.
  const [startAskedHere, setStartAskedHere] = useState(false);
  const startAsksPassword =
    loaderData.hasCredential &&
    (loaderData.twoFactorStartAsksPassword || startAskedHere || startPasswordRefusal !== null);
  const [startPasswordError, setStartPasswordError] = useFieldRefusal(
    startPasswordRefusal,
    actionData,
  );
  const startPasswordRef = useRef<HTMLInputElement>(null);
  const handled = useRef<unknown>(undefined);
  useEffect(() => {
    if (actionData === undefined || handled.current === actionData) return;
    handled.current = actionData;
    if ("twoFactorStage" in actionData || "activated" in actionData) setCode("");
    if (startPasswordRefusalOf(actionData) !== null) {
      setStartAskedHere(true);
      startPasswordRef.current?.focus();
    }
  }, [actionData]);
  /**
   * The client's own empty check before the send (D-216, D-226): the
   * browser's bubble never speaks (`noValidate`); an empty field gets the
   * catalog's sentence under it and keeps the focus.
   */
  const refuseEmptyStartPassword = (event: FormEvent<HTMLFormElement>) => {
    if (!startAsksPassword || (startPasswordRef.current?.value ?? "") !== "") return;
    event.preventDefault();
    setStartPasswordError(t("errors.passwordRequired"));
    startPasswordRef.current?.focus();
  };

  // The freshest write response wins; the loader's server-derived resume
  // covers reloads (the settings tab's derivation).
  const stageData = actionData !== undefined && "twoFactorStage" in actionData ? actionData : null;
  // The number entry is read from the answer itself, so the render that draws
  // the answer — the server's, before any script runs — is already on it. It
  // lives nowhere else: an arrival with no answer (a reload) re-enters
  // through the start face (D-026), and a refused number answers with the
  // stage, so it stays.
  // A step refused for want of a start answers with the start face, which
  // also outranks the loader's resume.
  const startAgain = answersStartFace(actionData);
  const inputStage = stageData !== null && stageData.twoFactorStage === "input";
  const codeStage =
    stageData !== null && stageData.twoFactorStage === "code"
      ? { sentTo: stageData.sentTo, expiresAt: stageData.expiresAt }
      : !startAgain && loaderData.enrollment !== null
        ? { sentTo: loaderData.enrollment.sentTo, expiresAt: loaderData.enrollment.expiresAt }
        : null;

  const isCompletionFace = activated !== null;
  return (
    <EntranceFrame policyLinks={false}>
      <Card padding="lg" className="w-full">
        <CardTitle as="h1">{t("candidateOnboarding.title")}</CardTitle>
        <p className="mt-2 text-fg-muted text-sub" data-testid="security-setup-account">
          {loaderData.email}
        </p>
        {error !== null ? (
          <Banner variant="error" className="mt-3" data-testid="security-setup-error">
            {error}
          </Banner>
        ) : null}
        {sendFailed !== null ? <SendFailedBanner className="mt-3" /> : null}
        <h2 className="m-0 mt-4 font-bold text-fg text-title">
          {t("candidateOnboarding.twoFactorHeading")}
        </h2>
        <p className="mt-2 text-sub" data-testid="security-setup-2fa-lead">
          {t("candidateOnboarding.twoFactorLead")}
        </p>
        {isCompletionFace ? (
          <div className="mt-4 flex flex-col gap-3">
            <Banner variant="success" data-testid="security-setup-2fa-activated">
              {t("security.twoFactorActivated")}
            </Banner>
            {activated.backupCodes.length > 0 ? (
              <TwoFactorBackupCodes
                codes={activated.backupCodes}
                lead={t("security.twoFactorSmsBackupSaveLead")}
                testIdPrefix="security-setup"
              />
            ) : null}
            {/* The completion face owns the card: the skip block is gone,
                and the one solid verb moves the walk forward (D-021). */}
            <div>
              <Link
                to={loaderData.next}
                className={cn(buttonVariants({ variant: "solid" }), "no-underline")}
                data-testid="security-setup-next"
              >
                {t("candidateOnboarding.next")}
              </Link>
            </div>
          </div>
        ) : codeStage !== null ? (
          <div className="mt-4">
            <SmsEnrollmentCodeStage
              sentTo={codeStage.sentTo}
              expiresAt={codeStage.expiresAt}
              allowedCountries={loaderData.allowedCountries}
              busy={busy}
              sending={smsCodeHandSending(sendingIntent)}
              code={code}
              onCodeChange={setCode}
              testIdPrefix="security-setup-2fa"
            />
          </div>
        ) : inputStage ? (
          <div className="mt-4">
            <SmsEnrollmentInputStage
              allowedCountries={loaderData.allowedCountries}
              busy={busy}
              sending={sendingIntent === "start-2fa-phone"}
              contactUse={contactUse}
              onContactUseChange={setContactUse}
              testIdPrefix="security-setup-2fa"
            />
          </div>
        ) : (
          <Form
            method="post"
            className="mt-4 flex flex-col gap-3"
            noValidate
            onSubmit={refuseEmptyStartPassword}
          >
            <input type="hidden" name="intent" value="start-2fa" />
            {startAsksPassword ? (
              <Field
                label={t("field.password")}
                hint={t("security.twoFactorStartHint")}
                required
                error={startPasswordError}
                errorTestId="security-setup-2fa-password-error"
              >
                <Input
                  ref={startPasswordRef}
                  type="password"
                  name="password"
                  autoComplete="current-password"
                  data-testid="security-setup-2fa-password"
                  onChange={() => setStartPasswordError(null)}
                />
              </Field>
            ) : loaderData.hasCredential ? null : (
              <p
                className="m-0 text-fg-faint text-sub"
                data-testid="security-setup-2fa-passwordless-note"
              >
                {t("security.twoFactorStartPasswordless")}
              </p>
            )}
            <div>
              <Button
                type="submit"
                variant="solid"
                busy={navigation.formData?.get("intent") === "start-2fa"}
                disabled={busy}
                data-testid="security-setup-2fa-start"
              >
                {t("security.twoFactorStart")}
              </Button>
            </div>
          </Form>
        )}
        {isCompletionFace ? null : (
          <div
            className="mt-5 border-border-soft border-t pt-4"
            data-testid="security-setup-skip-block"
          >
            <p className="text-fg-muted text-sub">{t("candidateOnboarding.skipLead")}</p>
            <div className="mt-2">
              <Link
                to={loaderData.next}
                className={cn(buttonVariants({ variant: "outline" }), "no-underline")}
                data-testid="security-setup-skip"
              >
                {t("candidateOnboarding.skipButton")}
              </Link>
            </div>
          </div>
        )}
        {/* The quiet account-switch escape: the shell — and with it the ONLY
            other signout surface, the context menu — is not reachable from
            this shell-less interlude (design rule 8's allowlisted
            exception, the /org/onboarding posture). */}
        <Form
          method="post"
          action="/signout"
          className="mt-5 border-border-soft border-t pt-3.5 text-center"
        >
          <p className="m-0 text-fg-faint text-sub">
            {t("candidateOnboarding.signOutLead")}{" "}
            <button
              type="submit"
              className={cn(
                "coarse-hit-target inline-flex items-center text-fg-muted underline underline-offset-2",
                FOCUS_RING,
              )}
              data-testid="security-setup-signout"
            >
              {t("candidateOnboarding.signOut")}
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
