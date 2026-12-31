import { OperatorHelp } from "../components/operator-help";
import { PublicJobArrival } from "../components/public-job-return";
import { authEntryPoint } from "@matchwire/edition";
import { FragmentPoint } from "../components/fragment-point";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  data,
  Form,
  Link,
  redirect,
  useFetcher,
  useNavigation,
  useSearchParams,
} from "react-router";
import {
  CANDIDATE_SOCIAL_PROVIDERS,
  type CandidateSocialProvider,
  EMAIL_VERIFICATION_LANDING,
  sendCandidateMagicLink,
  sendCandidateSmsChallengeCode,
  sendCandidateVerificationEmail,
  signInCandidate,
  signInCandidateSocial,
  signUpCandidate,
  verifyCandidateBackupCode,
  verifyCandidateSmsChallenge,
} from "../auth/candidate-actions.server";
import {
  candidateChallengeRequest,
  getCandidateSmsChallenge,
  holdCandidateChallengeAnswer,
} from "../auth/candidate-two-factor-challenge.server";
import { isCandidateSmsAvailable } from "../auth/candidate-two-factor-sms.server";
import { candidateAuthClient } from "../auth/candidate-auth-client";
import {
  isFacebookOAuthConfigured,
  isGoogleOAuthConfigured,
  isLinkedInOAuthConfigured,
} from "../auth/candidate.server";
import { jobContinuationFor } from "../auth/job-continuation.server";
import { isMailerConfigured } from "../auth/mailer.server";
import { oauthStateOf, registerOauthContinuation } from "../auth/oauth-continuation.server";
import { sanitizeRealmReturnTo } from "../auth/return-to.server";
import {
  newWelcomeClaim,
  registerWelcomeClaim,
  revokeWelcomeClaim,
} from "../auth/welcome-claim.server";
import {
  EntranceCrossLink,
  EntranceFrame,
  ReturnToInput,
  withReturnTo,
} from "../components/auth/entrance";
import {
  JobContinuationBackLink,
  JobContinuationContext,
} from "../components/auth/job-continuation-context";
import { PROVIDER_ICONS } from "../components/auth/provider-icons";
import { SendCompletion } from "../components/auth/send-completion";
import { Banner } from "../components/ui/banner";
import { Button } from "../components/ui/button";
import { Card, CardTitle } from "../components/ui/card";
import { cn, FOCUS_RING, STANDALONE_LINK_CLASSES } from "../components/ui/cn";
import { Disclosure, DisclosureContent, DisclosureTrigger } from "../components/ui/disclosure";
import { Field } from "../components/ui/field";
import { Input } from "../components/ui/input";
import { joinedOtpCode, OTP_LENGTH, OtpInput } from "../components/ui/otp-input";
import { SendFailedBanner } from "../components/ui/send-failed-banner";
import { getInstance } from "../i18n/i18next.server";
import { CANDIDATE_HOME_HREF } from "../lib/candidate-home";
import { guardTransport } from "../lib/transport-failure";
import { useLastVerdict, useSendFailed } from "../lib/use-send-failed";
import { getCandidateSession, hasCandidateTwoFactorPending } from "../session.server";
import type { Route } from "./+types/signin";

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: loaderData?.metaTitle ?? "matchwire" }];
}

/**
 * Candidate entrance (design A). A visitor who chooses
 * to create a free AI agent on the
 * marketing site arrives with `?intent=register` (legacy `?mode=signup`
 * keeps working) and this page defaults to account creation, receiving that
 * decision in the heading. The login arm stays quiet for returning
 * candidates. Social buttons carry provider marks and a mode-neutral
 * Continue label because OAuth serves both arms. The magic-link entry
 * renders on BOTH arms under the same mode-neutral vocabulary for the same
 * reason — its verify signs in an existing address and creates an account
 * for a first-time one, landing the latter on the explicit `/welcome`
 * surface (ADR-0161). Every string renders through the `auth` catalog; the
 * page carries no amber tokens.
 *
 * This page is also every verification mail's landing and the
 * magic-link error landing: the verification links 302 to `?verified=1` —
 * bare on success, `&error=<CODE>` appended on failure — while a failed
 * magic-link verify arrives as `?error=INVALID_TOKEN` WITHOUT `verified=1`
 * (the discriminator between the two mail families), and the banners above
 * the form read the outcome.
 */
// Server-side configuration gate per provider — the loader flags and the
// action re-gate both read it, so a hand-crafted POST for an unconfigured
// provider dies at 400.
const SOCIAL_CONFIGURED: Record<CandidateSocialProvider, () => boolean> = {
  google: isGoogleOAuthConfigured,
  facebook: isFacebookOAuthConfigured,
  linkedin: isLinkedInOAuthConfigured,
};

function isSocialIntent(intent: string): intent is CandidateSocialProvider {
  return (CANDIDATE_SOCIAL_PROVIDERS as readonly string[]).includes(intent);
}

function wantsRegister(url: URL): boolean {
  return url.searchParams.get("intent") === "register" || url.searchParams.get("mode") === "signup";
}

export async function loader({ request, context }: Route.LoaderArgs) {
  const url = new URL(request.url);
  if ((await getCandidateSession(request)) !== null) {
    // Already signed in: an attached deep link wins over the candidate home
    // (`CANDIDATE_HOME_HREF`, ADR-0240); the home loader bounces a person who
    // has not finished onboarding to /profile.
    throw redirect(
      sanitizeRealmReturnTo("candidate", url.searchParams.get("returnTo")) ?? CANDIDATE_HOME_HREF,
    );
  }
  const { t } = getInstance(context);
  // The two-factor continuation landing: password sign-in,
  // magic-link verify, and OAuth callbacks park their pending state in the
  // signed two_factor cookie and land here — the loader reads the challenge
  // behind it and fires the ONE arrival SMS (an open code window means a
  // reload: nothing is sent). Only the number's LAST 4 digits cross to
  // this pre-auth page. With no SMS tap or no number on file, no send
  // is attempted and the surface steers to the backup code — never a
  // lockout. `?restart=1` is the escape hatch back to the ordinary
  // entrance (an abandoned pending cookie lives for 10 minutes). After a
  // password page send without JavaScript, this loader runs in the action's
  // own request, so the challenge is read with the action's pending cookie
  // laid over the sent ones.
  const challengeRequest = candidateChallengeRequest(request, context);
  const pending =
    url.searchParams.get("restart") !== "1" && hasCandidateTwoFactorPending(challengeRequest)
      ? await getCandidateSmsChallenge(challengeRequest)
      : null;
  let challenge: {
    phoneLast4: string | null;
    expiresAt: string | null;
    smsAvailable: boolean;
    sendError: string | null;
  } | null = null;
  if (pending !== null) {
    if (!isCandidateSmsAvailable() || pending.phone === null) {
      challenge = { phoneLast4: null, expiresAt: null, smsAvailable: false, sendError: null };
    } else {
      const sent = await sendCandidateSmsChallengeCode(challengeRequest, { onlyIfAbsent: true });
      challenge = {
        phoneLast4: pending.phone.slice(-4),
        expiresAt: sent.ok ? sent.expiresAt : pending.expiresAt,
        smsAvailable: true,
        // A refused send is surfaced, never swallowed (R8).
        sendError: sent.ok ? null : sent.error,
      };
    }
  }
  return {
    magicLink: isMailerConfigured(),
    // The job the person came from (D-082): read from the VALIDATED
    // returnTo through the anonymous face judgement, so the entrance names
    // only what the public page already states. Drawn on every state of the
    // card (form, sent, challenge) — the card's own content is untouched.
    jobContinuation: await jobContinuationFor(
      sanitizeRealmReturnTo("candidate", url.searchParams.get("returnTo")),
    ),
    google: SOCIAL_CONFIGURED.google(),
    facebook: SOCIAL_CONFIGURED.facebook(),
    linkedin: SOCIAL_CONFIGURED.linkedin(),
    challenge,
    metaTitle: wantsRegister(url) ? t("auth:signup.metaTitle") : t("auth:signin.metaTitle"),
  };
}

export async function action({ request, context }: Route.ActionArgs) {
  const { t } = getInstance(context);
  const form = await request.formData();
  const intent = String(form.get("intent") ?? "");
  const email = String(form.get("email") ?? "").trim();
  // The hidden carrier is untrusted input; only its sanitized form is used.
  const returnTo = sanitizeRealmReturnTo("candidate", form.get("returnTo"));
  // Legal consent is not this form's business: the registration form carries
  // no consent box, and a first-time creation meets the consent face at its
  // first gated GET (ADR-0201's first-session choke).

  if (intent === "magic-link") {
    if (!isMailerConfigured()) {
      return data({ error: t("auth:errors.signInFailed"), intent }, { status: 400 });
    }
    if (email === "" || !email.includes("@")) {
      return data({ error: t("auth:errors.invalidInput"), intent }, { status: 400 });
    }
    const welcomeClaim = newWelcomeClaim();
    await registerWelcomeClaim(welcomeClaim);
    const sent = await sendCandidateMagicLink(request, {
      email,
      callbackURL: returnTo ?? CANDIDATE_HOME_HREF,
      // A first-time verify creates the account and lands on the explicit
      // new-account surface; a failed verify lands back here — both keep the
      // deep link (ADR-0161). Composed from returnTo alone, never from
      // account state.
      newUserCallbackURL: withReturnTo(
        `/welcome?claim=${encodeURIComponent(welcomeClaim)}`,
        returnTo,
      ),
      errorCallbackURL: withReturnTo("/signin", returnTo),
    });
    if (!sent.ok) {
      await revokeWelcomeClaim(welcomeClaim);
      return data({ error: sent.error, intent }, { status: sent.status });
    }
    // `sentTo` echoes the typed input and nothing else: the response is
    // byte-identical for registered and unregistered addresses (modulo the
    // echo), and JS and no-JS submissions get the same data return — the
    // no-JS document POST re-renders it as the visible sent state.
    return data({ magicLinkSent: true as const, sentTo: email, intent });
  }

  if (intent === "resend-verification") {
    if (!isMailerConfigured()) {
      return data({ error: t("auth:errors.signInFailed"), intent }, { status: 400 });
    }
    if (email === "" || !email.includes("@")) {
      return data({ error: t("auth:errors.invalidInput"), intent }, { status: 400 });
    }
    const sent = await sendCandidateVerificationEmail(
      request,
      { email },
      // The resent link's landing keeps the deep link too — same composition
      // as the first send below.
      { verificationCallbackURL: withReturnTo(EMAIL_VERIFICATION_LANDING, returnTo) },
    );
    if (!sent.ok) return data({ error: sent.error, intent }, { status: sent.status });
    // Same uniformity contract as the magic-link send: outside the two
    // registration-independent refusals above, the response never varies
    // with account existence or verification state.
    return data({ verificationSent: true as const, sentTo: email, intent });
  }

  if (intent === "sms-code") {
    // The signed two_factor pending cookie rides the request; a request
    // without it gets better-auth's uniform 401 mapped to the same fixed
    // copy — no pending-state oracle. The session is issued only
    // by verify-otp's success. Each of the six boxes sends its
    // own `code`, read joined in order: one digit apiece from script, and
    // whatever each box holds without it.
    const code = joinedOtpCode(form, "code");
    if (code === "") {
      return data(
        { error: t("auth:errors.smsCodeInvalid"), step: "challenge" as const },
        { status: 400 },
      );
    }
    const result = await verifyCandidateSmsChallenge(request, { code });
    if (!result.ok) {
      return data({ error: result.error, step: "challenge" as const }, { status: result.status });
    }
    return redirect(returnTo ?? CANDIDATE_HOME_HREF, { headers: result.headers });
  }

  if (intent === "resend-otp") {
    // Resend is an explicit verb only (R6), capped per challenge; refusal
    // vocabulary (daily cap, country, transport) surfaces on the step (R8).
    const result = await sendCandidateSmsChallengeCode(request);
    if (!result.ok) {
      return data({ error: result.error, step: "challenge" as const }, { status: result.status });
    }
    return data({ resentAt: result.expiresAt, step: "challenge" as const });
  }

  if (intent === "backup-code") {
    // Empty input takes the SAME generic refusal as the server's: one
    // string for empty / invalid / consumed (no existence oracle).
    const code = String(form.get("code") ?? "").trim();
    if (code === "") {
      return data(
        { error: t("auth:errors.backupCodeInvalid"), step: "challenge" as const },
        { status: 400 },
      );
    }
    const result = await verifyCandidateBackupCode(request, { code });
    if (!result.ok) {
      return data({ error: result.error, step: "challenge" as const }, { status: result.status });
    }
    return redirect(returnTo ?? CANDIDATE_HOME_HREF, { headers: result.headers });
  }

  if (isSocialIntent(intent)) {
    if (!SOCIAL_CONFIGURED[intent]()) {
      return data({ error: t("auth:errors.signInFailed"), intent }, { status: 400 });
    }
    const started = await signInCandidateSocial(request, intent, {
      callbackURL: returnTo ?? CANDIDATE_HOME_HREF,
      // A callback failure lands back here with `?error=<code>` appended;
      // keeping returnTo on the error URL preserves the deep link for the
      // retry (better-auth appends with `&` when a query exists).
      errorCallbackURL: withReturnTo("/signin", returnTo),
    });
    if (!started.ok) return data({ error: started.error, intent }, { status: started.status });
    // The flow's state is the one key that survives the provider round trip:
    // park the validated deep link behind it server-side so a
    // callback arriving WITHOUT a live state — a retried, already-consumed
    // callback — still restores it (better-auth drops errorCallbackURL with
    // the state). Per state, so two tabs never share one continuation.
    const state = oauthStateOf(started.url);
    if (returnTo !== null && state !== null) await registerOauthContinuation(state, returnTo);
    return redirect(started.url, { headers: started.headers });
  }

  const password = String(form.get("password") ?? "");
  if (email === "" || !email.includes("@") || password === "") {
    return data({ error: t("auth:errors.invalidInput"), intent }, { status: 400 });
  }

  if (intent === "signup") {
    const result = await signUpCandidate(
      request,
      { email, password },
      // SMTP mode: the verification link's landing keeps the deep link, the
      // same composition the sign-in sendOnSignIn resend uses — and so does
      // the existing-account notice mail.
      { verificationCallbackURL: withReturnTo(EMAIL_VERIFICATION_LANDING, returnTo), returnTo },
    );
    if (!result.ok) return data({ error: result.error, intent }, { status: result.status });
    if (result.pendingVerification) {
      return data(
        { verificationSent: true as const, sentTo: email, intent },
        { headers: result.headers },
      );
    }
    // SMTP-off auto-sign-in: restore the deep link like the sign-in leg.
    return redirect(returnTo ?? CANDIDATE_HOME_HREF, { headers: result.headers });
  }

  const result = await signInCandidate(
    request,
    { email, password },
    // An unverified attempt mails the sendOnSignIn self-recovery link; its
    // landing keeps the deep link the same way the OAuth error return does.
    { verificationCallbackURL: withReturnTo(EMAIL_VERIFICATION_LANDING, returnTo) },
  );
  if (!result.ok) return data({ error: result.error, intent }, { status: result.status });
  if (result.twoFactorPending) {
    // The first factor passed but no session exists yet: the signed
    // two_factor cookie on these headers is what the challenge form posts
    // back. The arrival SMS fires in the loader — from script in the next
    // request, with the new cookie; without script in this same request,
    // which reads the cookie from the held answer — one send per
    // challenge, reload-safe.
    holdCandidateChallengeAnswer(context, result.headers);
    return data({ step: "challenge" as const }, { headers: result.headers });
  }
  return redirect(returnTo ?? CANDIDATE_HOME_HREF, { headers: result.headers });
}

/** Passkey sign-in: the WebAuthn ceremony runs client-side, then a
 * reload lets the loader detect the fresh session and redirect (returnTo
 * honored) — the staff PasskeySignInButton's shape. Login arm only: a
 * passkey always means an existing account. */
function PasskeySignInButton({ busy }: { busy: boolean }) {
  const { t } = useTranslation("auth");
  const [params] = useSearchParams();
  const [error, setError] = useState<string | null>(null);
  const [ceremonyBusy, setCeremonyBusy] = useState(false);
  return (
    <div className="mt-4">
      <Button
        type="button"
        variant="outline"
        className="w-full"
        busy={ceremonyBusy}
        disabled={busy || ceremonyBusy}
        data-testid="signin-passkey"
        onClick={async () => {
          setCeremonyBusy(true);
          setError(null);
          try {
            const result = await candidateAuthClient.signIn.passkey();
            if (result?.error) {
              setError(t("errors.passkeySignInFailed"));
            } else {
              // Delegate destination selection to the loader (it honors a
              // carried returnTo like every other arm).
              window.location.href = withReturnTo("/signin", params.get("returnTo"));
            }
          } catch {
            setError(t("errors.passkeySignInFailed"));
          } finally {
            setCeremonyBusy(false);
          }
        }}
      >
        {t("passkey.signIn")}
      </Button>
      {error !== null ? (
        <Banner variant="error" className="mt-2" data-testid="signin-passkey-error">
          {error}
        </Banner>
      ) : null}
    </div>
  );
}

/** `9:58` — minutes unpadded, seconds padded (the phone stage's format). */
function formatChallengeRemaining(msLeft: number): string {
  const sLeft = Math.max(0, Math.ceil(msLeft / 1000));
  return `${Math.floor(sLeft / 60)}:${String(sLeft % 60).padStart(2, "0")}`;
}

/** The challenge code's remaining-time readout (D-024; VRT-masked, ADR-0194). */
function ChallengeCountdown({ expiresAt }: { expiresAt: string }) {
  const { t } = useTranslation("settings");
  const deadline = new Date(expiresAt).getTime();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const interval = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(interval);
  }, []);
  return (
    <span className="text-fg-muted text-meta" data-testid="signin-sms-remaining">
      {t("phone.remaining", { time: formatChallengeRemaining(deadline - now) })}
    </span>
  );
}

/** The intent of the page send in flight: only the hand that sent it spins (and keeps the focus). */
function useSending() {
  return useNavigation().formData?.get("intent");
}

/**
 * The server-driven challenge step: reached by the
 * password action's `twoFactorPending` response or a continuation landing's
 * pending cookie (magic link / OAuth). One primary button; the restart link
 * is the way out of an abandoned pending state (the cookie lives 10
 * minutes).
 *
 * The step passes without JavaScript too. The six boxes send the
 * code themselves, read joined. Sign in looks enabled and only
 * waits for six digits once the page runs script; and the SMS⇄backup-code
 * switch is a GET form to `/signin` whose `method=backup-code` the server
 * draws from. From script the switch stays in place: its click stops the
 * send and flips the step's own state, the URL untouched.
 */
function SmsChallengeStep({
  busy,
  returnTo,
  challenge,
  resentAt,
}: {
  busy: boolean;
  returnTo: string | null;
  challenge: {
    phoneLast4: string | null;
    expiresAt: string | null;
    smsAvailable: boolean;
    sendError: string | null;
  } | null;
  /** A fresh resend's window end — outranks the loader's. */
  resentAt: string | null;
}) {
  const { t } = useTranslation("auth");
  const sending = useSending();
  const { t: tSettings } = useTranslation("settings");
  // With no SMS available (unconfigured tap, or an enabled account whose
  // number is gone) the backup code is the ONLY arm — never a lockout (R11).
  const smsAvailable = challenge === null || challenge.smsAvailable;
  const [params] = useSearchParams();
  const [method, setMethod] = useState<"sms" | "backup-code">(
    smsAvailable && params.get("method") !== "backup-code" ? "sms" : "backup-code",
  );
  const [code, setCode] = useState("");
  // Six digits are awaited only where script fills the boxes; the server's
  // drawing stays pressable, and a short code sent without script takes the
  // server's own refusal.
  const [scripted, setScripted] = useState(false);
  useEffect(() => setScripted(true), []);
  const expiresAt = resentAt ?? challenge?.expiresAt ?? null;
  return (
    <>
      {method === "backup-code" ? (
        <>
          <p className="mt-2 text-fg-muted text-sub">{t("smsChallenge.backupLead")}</p>
          {!smsAvailable ? (
            <Banner variant="error" className="mt-3" data-testid="signin-sms-unavailable">
              {t("smsChallenge.unavailable")}
            </Banner>
          ) : null}
          <Form method="post" className="mt-4 flex flex-col gap-3">
            <input type="hidden" name="intent" value="backup-code" />
            <ReturnToInput returnTo={returnTo} />
            <Field label={t("backupCode.code")} hint={t("backupCode.codeHint")} required>
              <Input
                type="text"
                name="code"
                required
                autoComplete="one-time-code"
                data-testid="signin-backup-code"
              />
            </Field>
            <div>
              <Button
                type="submit"
                variant="solid"
                className="w-full"
                busy={sending === "backup-code"}
                disabled={busy}
                data-testid="signin-backup-submit"
              >
                {t("action.signIn")}
              </Button>
            </div>
          </Form>
          {smsAvailable ? (
            <Form method="get" action="/signin" className="mt-3">
              <ReturnToInput returnTo={returnTo} />
              <Button
                type="submit"
                variant="ghost"
                size="sm"
                onClick={(event) => {
                  event.preventDefault();
                  setMethod("sms");
                }}
                data-testid="signin-use-sms"
              >
                {t("smsChallenge.backToSms")}
              </Button>
            </Form>
          ) : null}
        </>
      ) : (
        <>
          {/* The destination shows its LAST 4 DIGITS only — a pre-auth page
              never renders the whole number (R7). */}
          <p className="mt-2 text-fg-muted text-sub" data-testid="signin-sms-sent-to">
            {challenge?.phoneLast4 != null
              ? t("smsChallenge.sentToMasked", { last4: challenge.phoneLast4 })
              : t("smsChallenge.sentGeneric")}
          </p>
          {challenge?.sendError != null ? (
            <Banner variant="error" className="mt-3" data-testid="signin-sms-send-error">
              {challenge.sendError}
            </Banner>
          ) : null}
          <Form method="post" className="mt-4 flex flex-col gap-3">
            <input type="hidden" name="intent" value="sms-code" />
            <ReturnToInput returnTo={returnTo} />
            <span className="block font-semibold text-body text-fg">
              {tSettings("phone.codeLabel")}
            </span>
            <span className="flex flex-wrap items-center gap-2.5">
              <OtpInput
                value={code}
                onChange={setCode}
                boxLabel={(n) => tSettings("phone.codeBoxLabel", { n })}
                disabled={busy}
                name="code"
                data-testid="signin-sms-code"
              />
              {expiresAt !== null ? <ChallengeCountdown expiresAt={expiresAt} /> : null}
            </span>
            <div>
              <Button
                type="submit"
                variant="solid"
                className="w-full"
                busy={sending === "sms-code"}
                disabled={busy || (scripted && code.length !== OTP_LENGTH)}
                data-testid="signin-sms-submit"
              >
                {t("action.signIn")}
              </Button>
            </div>
          </Form>
          <div className="mt-3 flex flex-wrap items-center gap-2 text-sub">
            <Form method="post">
              <input type="hidden" name="intent" value="resend-otp" />
              <ReturnToInput returnTo={returnTo} />
              <Button
                type="submit"
                variant="ghost"
                size="sm"
                busy={sending === "resend-otp"}
                disabled={busy}
                data-testid="signin-sms-resend"
              >
                {tSettings("phone.resend")}
              </Button>
            </Form>
            <span aria-hidden="true" className="text-fg-faint">
              {t("smsChallenge.separator")}
            </span>
            <Form method="get" action="/signin">
              <input type="hidden" name="method" value="backup-code" />
              <ReturnToInput returnTo={returnTo} />
              <Button
                type="submit"
                variant="ghost"
                size="sm"
                onClick={(event) => {
                  event.preventDefault();
                  setMethod("backup-code");
                }}
                data-testid="signin-use-backup-code"
              >
                {t("smsChallenge.toBackup")}
              </Button>
            </Form>
          </div>
        </>
      )}
      <p className="mt-3 text-sub">
        <Link
          to={withReturnTo("/signin?restart=1", returnTo)}
          className={cn(
            "coarse-hit-target inline-flex items-center rounded-input text-fg-muted underline underline-offset-2",
            FOCUS_RING,
          )}
          data-testid="signin-challenge-restart"
        >
          {t("smsChallenge.startOver")}
        </Link>
      </p>
    </>
  );
}

/** Configured providers as one block: hairline divider, mark + label rows.
 * ONE form with per-provider submit buttons (`name="intent"` carries the
 * clicked provider), so the register arm's consent checkbox rides the same
 * submission without client state. */
function SocialButtons({
  social,
  busy,
  returnTo,
}: {
  social: readonly { provider: CandidateSocialProvider; enabled: boolean; label: string }[];
  busy: boolean;
  returnTo: string | null;
}) {
  const { t } = useTranslation("auth");
  const sending = useSending();
  const enabled = social.filter((entry) => entry.enabled);
  if (enabled.length === 0) return null;
  return (
    <>
      <div className="my-4 flex items-center gap-3 text-fg-faint text-sub" aria-hidden="true">
        <span className="h-px flex-1 bg-border-soft" />
        {t("divider.or")}
        <span className="h-px flex-1 bg-border-soft" />
      </div>
      <Form method="post" className="flex flex-col gap-2">
        <ReturnToInput returnTo={returnTo} />
        {enabled.map(({ provider, label }) => {
          const Icon = PROVIDER_ICONS[provider];
          return (
            <Button
              key={provider}
              type="submit"
              name="intent"
              value={provider}
              variant="outline"
              busy={sending === provider}
              disabled={busy}
              className="relative w-full justify-center"
              data-testid={`${provider}-signin`}
            >
              <span className="absolute left-4 inline-flex">
                <Icon />
              </span>
              {label}
            </Button>
          );
        })}
      </Form>
    </>
  );
}

export default function SignIn({ loaderData, actionData: answer }: Route.ComponentProps) {
  const { t } = useTranslation("auth");
  const [params] = useSearchParams();
  // Raw carriage only — the server sanitizes at every consumption point.
  const returnTo = params.get("returnTo");
  const mode =
    params.get("intent") === "register" || params.get("mode") === "signup" ? "signup" : "signin";
  const navigation = useNavigation();
  // The magic-link form rides a keyless fetcher: submitting swaps in the
  // sent state without a navigation or scroll move, and a resend posts
  // through the same fetcher so latest-wins data keeps sent/error state in
  // one place. Without JS the fetcher form degrades to a document POST and
  // the SSR re-render shows the same sent state.
  const magicLinkFetcher = useFetcher<typeof action>();
  // The signup arm's verification-send state: the FIRST send arrives on the
  // navigation POST's actionData (sign-up is a document transition on the
  // SMTP-off path, so its form stays a navigation Form), while the resend
  // re-POSTs through this fetcher. Latest-wins across the two carriers —
  // the fresher fetcher slot is consulted first, and correcting the address
  // records BOTH carriers' objects by reference so a newer send on either
  // side naturally resurfaces the sent state.
  const verificationFetcher = useFetcher<typeof action>();
  // A send cut off before the verdict keeps the step it was on and what was
  // typed in it; the step's own button is the retry (D-248). The three
  // carriers post to the same route, so the route's `clientAction` answers
  // each of them — every carrier reads its last verdict, and the one Banner
  // hears the fetchers' cut-off sends through `useSendFailed`.
  const sendFailed = useSendFailed(answer);
  const actionData = useLastVerdict(answer);
  const magicLinkAnswer = useLastVerdict(magicLinkFetcher.data);
  const verificationAnswer = useLastVerdict(verificationFetcher.data);
  const busy =
    navigation.state !== "idle" ||
    magicLinkFetcher.state !== "idle" ||
    verificationFetcher.state !== "idle";
  const sending = useSending();
  // Correct the address by dismissing the sent state in place (the
  // no-JS path is the link's real GET). The dismissed data object is
  // remembered by reference — a later resend produces a fresh object, so the
  // sent state naturally returns without extra bookkeeping.
  const [magicLinkAddressEdit, setMagicLinkAddressEdit] = useState<{
    dismissed: unknown;
    email: string;
  } | null>(null);
  const latest = magicLinkAnswer ?? actionData;
  const magicLinkSent =
    latest !== undefined && "magicLinkSent" in latest && latest !== magicLinkAddressEdit?.dismissed
      ? latest
      : null;
  if (magicLinkSent !== null && magicLinkAddressEdit !== null) {
    // A newer send superseded the dismissed one: drop the edit so its stale
    // prefill cannot resurface if a later resend fails back to the form.
    setMagicLinkAddressEdit(null);
  }
  // Correcting the signup address uses the same dismissal as the
  // magic-link one above, except the sent state has two possible carriers,
  // so the dismissal remembers both objects.
  const [signupAddressEdit, setSignupAddressEdit] = useState<{
    dismissed: readonly unknown[];
    email: string;
  } | null>(null);
  const verificationSent = (() => {
    for (const source of [verificationAnswer, actionData]) {
      if (source === undefined || signupAddressEdit?.dismissed.includes(source) === true) continue;
      // The freshest non-dismissed carrier decides alone: a refused resend
      // (an error object on the fetcher) falls back to the form + error
      // banner instead of resurfacing the older sent state.
      return "verificationSent" in source ? source : null;
    }
    return null;
  })();
  if (verificationSent !== null && signupAddressEdit !== null) {
    // A newer send superseded the dismissed one — same reset as above.
    setSignupAddressEdit(null);
  }
  // OAuth callback failures, /verify-email failure landings, AND magic-link
  // verify failures return here as `?error=<code>`. The value is external
  // input: map ONLY known codes to catalog copy, everything else to the
  // generic failure — never render it raw (ADR-0161). `verified=1` is the
  // family discriminator: every verification-mail landing carries it, a
  // magic-link error landing never does — so a bare INVALID_TOKEN gets the
  // magic-link copy (expired or consumed, links are single-use; next step =
  // send again), while the three verification codes keep their shared
  // message whose next step (try signing in) meshes with the sendOnSignIn
  // self-recovery resend.
  // The server drives the challenge step: the password
  // action answers `step: "challenge"` on a 2FA account, and a continuation
  // landing (magic link / OAuth callback) arrives as a GET whose pending
  // cookie the loader read. Its exposure therefore always FOLLOWS a passed
  // first factor — the send surfaces never vary with 2FA state.
  const step =
    (actionData !== undefined && "step" in actionData && actionData.step === "challenge") ||
    loaderData.challenge != null
      ? ("challenge" as const)
      : ("form" as const);
  const landingErrorCode = params.get("error");
  const verifiedFamily = params.get("verified") === "1";
  const landingError =
    landingErrorCode === null
      ? null
      : landingErrorCode === "account_not_linked"
        ? t("errors.accountNotLinked")
        : landingErrorCode === "state_mismatch"
          ? t("errors.oauthInterrupted")
          : landingErrorCode === "session_expired"
            ? t("errors.sessionExpired")
            : landingErrorCode === "email_not_found"
              ? t("errors.emailNotFound")
              : landingErrorCode === "email_subaddress_banned"
                ? t("errors.emailSubaddressBanned")
                : landingErrorCode === "INVALID_TOKEN" && !verifiedFamily
                  ? t("errors.magicLinkInvalid")
                  : landingErrorCode === "TOKEN_EXPIRED" ||
                      landingErrorCode === "INVALID_TOKEN" ||
                      landingErrorCode === "USER_NOT_FOUND"
                    ? t("errors.verifyInvalidToken")
                    : t("errors.signInFailed");
  const fetcherError =
    magicLinkAnswer !== undefined && "error" in magicLinkAnswer ? magicLinkAnswer.error : null;
  const verificationError =
    verificationAnswer !== undefined && "error" in verificationAnswer
      ? verificationAnswer.error
      : null;
  const actionError = actionData !== undefined && "error" in actionData ? actionData.error : null;
  const error = fetcherError ?? verificationError ?? actionError ?? landingError;
  // The /verify-email success landing (and a still-valid link's re-click)
  // 302s to `?verified=1`; failure codes arrive appended to the SAME URL, so
  // any showing error outranks the success banner — the two never render
  // together, and the next step stays the one solid sign-in button.
  const verifiedLanding = verifiedFamily && error === null;
  const social = [
    { provider: "google", enabled: loaderData.google, label: t("action.googleSignIn") },
    { provider: "facebook", enabled: loaderData.facebook, label: t("action.facebookSignIn") },
    { provider: "linkedin", enabled: loaderData.linkedin, label: t("action.linkedinSignIn") },
  ] as const;

  const continuation = loaderData.jobContinuation ?? null;

  return (
    <EntranceFrame>
      <FragmentPoint point={authEntryPoint} />
      {continuation && <PublicJobArrival jobId={continuation.jobId} face="signin" />}
      <JobContinuationContext continuation={continuation} />
      <Card padding="lg" className="w-full">
        {step === "challenge" ? (
          <CardTitle as="h1">{t("smsChallenge.title")}</CardTitle>
        ) : mode === "signup" ? (
          <CardTitle as="h1">{t("signup.title")}</CardTitle>
        ) : (
          <CardTitle as="h1">{t("signin.title")}</CardTitle>
        )}
        {error !== null ? (
          <Banner variant="error" className="mt-3" data-testid="signin-error">
            {error}
          </Banner>
        ) : null}
        {sendFailed !== null ? <SendFailedBanner className="mt-3" /> : null}
        {verifiedLanding ? (
          <Banner variant="success" className="mt-3" data-testid="signin-verified">
            {t("status.emailVerified")}
          </Banner>
        ) : null}
        {step === "challenge" ? (
          <SmsChallengeStep
            busy={busy}
            returnTo={returnTo}
            challenge={loaderData.challenge ?? null}
            resentAt={
              actionData !== undefined && "resentAt" in actionData
                ? ((actionData as { resentAt?: string }).resentAt ?? null)
                : null
            }
          />
        ) : mode === "signup" ? (
          verificationSent !== null ? (
            // The sent state REPLACES the signup form as independent
            // rendering (the §6.3 send-completion grammar) — the no-JS
            // document POST's SSR re-render shows it without client state.
            <SendCompletion
              className="mt-4"
              sentTo={verificationSent.sentTo}
              note={t("signup.sentNote")}
              fetcher={verificationFetcher}
              resendFields={{
                intent: "resend-verification",
                email: verificationSent.sentTo,
                // The resent mail's landing keeps the deep link — the resend
                // POST must re-carry it like the first send did.
                ...(returnTo !== null && returnTo !== "" ? { returnTo } : {}),
              }}
              changeAddressHref={withReturnTo("/signin?intent=register", returnTo)}
              onChangeAddress={() =>
                setSignupAddressEdit({
                  dismissed: [verificationAnswer, actionData],
                  email: verificationSent.sentTo,
                })
              }
              disabled={busy}
            />
          ) : (
            <Form method="post" className="mt-4 flex flex-col gap-3">
              <input type="hidden" name="intent" value="signup" />
              <ReturnToInput returnTo={returnTo} />
              <Field label={t("field.email")} required>
                <Input
                  type="email"
                  name="email"
                  required
                  defaultValue={signupAddressEdit?.email}
                  data-testid="signup-email"
                />
              </Field>
              <Field label={t("field.password")} hint={t("field.passwordHint")} required>
                <Input
                  type="password"
                  name="password"
                  required
                  minLength={8}
                  autoComplete="new-password"
                  data-testid="signup-password"
                />
              </Field>
              <div>
                <Button
                  type="submit"
                  variant="solid"
                  className="w-full"
                  busy={sending === "signup"}
                  disabled={busy}
                  data-testid="signup-submit"
                >
                  {t("action.signUp")}
                </Button>
              </div>
            </Form>
          )
        ) : (
          <Form method="post" className="mt-4 flex flex-col gap-3">
            <input type="hidden" name="intent" value="signin" />
            <ReturnToInput returnTo={returnTo} />
            <Field label={t("field.email")} required>
              <Input type="email" name="email" required data-testid="signin-email" />
            </Field>
            <Field label={t("field.password")} required>
              <Input
                type="password"
                name="password"
                required
                autoComplete="current-password"
                data-testid="signin-password"
              />
            </Field>
            <div>
              <Button
                type="submit"
                variant="solid"
                className="w-full"
                busy={sending === "signin"}
                disabled={busy}
                data-testid="signin-submit"
              >
                {t("action.signIn")}
              </Button>
            </div>
          </Form>
        )}
        {step === "form" && loaderData.magicLink && mode !== "signup" ? (
          <p className="mt-3 text-sub">
            <Link
              // The reset journey restores the deep link end to end: the carried returnTo rides the request form, the
              // mailed link, and the completion sign-in.
              to={withReturnTo("/reset-password", returnTo)}
              className={STANDALONE_LINK_CLASSES}
              data-testid="forgot-password"
            >
              {t("link.forgotPassword")}
            </Link>
          </p>
        ) : null}
        {step === "form" ? (
          <>
            <SocialButtons social={social} busy={busy} returnTo={returnTo} />
            {mode !== "signup" ? <PasskeySignInButton busy={busy} /> : null}
          </>
        ) : null}
        {/* The magic-link entry renders on BOTH arms (ADR-0161): one
            mechanism, one mode-neutral name — its note says honestly that a
            first-time address gets a new account. Only the address correction link
            varies, to preserve the arm the person is standing on. */}
        {step === "form" && loaderData.magicLink ? (
          magicLinkSent !== null ? (
            // The sent state REPLACES the disclosure block as independent
            // rendering — never inside a collapsible container, so the no-JS
            // document POST's SSR re-render shows it without any client state.
            <SendCompletion
              className="mt-4"
              sentTo={magicLinkSent.sentTo}
              note={t("magicLink.sentNote")}
              fetcher={magicLinkFetcher}
              resendFields={{
                intent: "magic-link",
                email: magicLinkSent.sentTo,
                ...(returnTo !== null && returnTo !== "" ? { returnTo } : {}),
              }}
              changeAddressHref={withReturnTo(
                mode === "signup" ? "/signin?intent=register&magicLink=1" : "/signin?magicLink=1",
                returnTo,
              )}
              onChangeAddress={() =>
                setMagicLinkAddressEdit({ dismissed: magicLinkSent, email: magicLinkSent.sentTo })
              }
              disabled={busy}
            />
          ) : (
            <Disclosure
              className="mt-4"
              defaultOpen={magicLinkAddressEdit !== null || params.get("magicLink") === "1"}
            >
              <DisclosureTrigger
                className="mx-auto flex text-center text-fg-muted text-sub underline underline-offset-2"
                data-testid="magic-link-toggle"
              >
                {t("magicLink.title")}
              </DisclosureTrigger>
              <DisclosureContent>
                <magicLinkFetcher.Form method="post" className="mt-3 flex flex-col gap-3">
                  <input type="hidden" name="intent" value="magic-link" />
                  <ReturnToInput returnTo={returnTo} />
                  <p className="m-0 text-fg-faint text-sub">{t("magicLink.note")}</p>
                  <Field label={t("field.email")} required>
                    <Input
                      type="email"
                      name="email"
                      required
                      defaultValue={magicLinkAddressEdit?.email}
                      data-testid="magic-link-email"
                    />
                  </Field>
                  <div>
                    <Button
                      type="submit"
                      variant="outline"
                      busy={magicLinkFetcher.state !== "idle"}
                      disabled={busy}
                      data-testid="magic-link-submit"
                    >
                      {t("magicLink.send")}
                    </Button>
                  </div>
                </magicLinkFetcher.Form>
              </DisclosureContent>
            </Disclosure>
          )
        ) : null}
        {step === "form" ? (
          <p className="mt-4 text-sub">
            {mode === "signup" ? (
              <Link
                to={withReturnTo("/signin", returnTo)}
                className={STANDALONE_LINK_CLASSES}
                data-testid="signin-mode-signin"
              >
                {t("link.toSignIn")}
              </Link>
            ) : (
              <Link
                to={withReturnTo("/signin?intent=register", returnTo)}
                className={STANDALONE_LINK_CLASSES}
                data-testid="signin-mode-signup"
              >
                {t("link.toSignUp")}
              </Link>
            )}
          </p>
        ) : null}
        <EntranceCrossLink
          lead={t("signin.crossLead")}
          // The raw returnTo crosses the realm line so the realm-blind
          // /decisions refusal stays restorable; the staff sanitizer decides.
          to={withReturnTo("/org/signin", returnTo)}
          label={t("signin.crossLink")}
          testId="signin-to-org"
        />
        <OperatorHelp audience="candidate" />
      </Card>
      <JobContinuationBackLink continuation={continuation} />
    </EntranceFrame>
  );
}

/** A send cut off before the server's verdict stays in the face (D-248). */
export async function clientAction({ serverAction }: Route.ClientActionArgs) {
  return guardTransport(serverAction);
}
