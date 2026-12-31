import { OperatorHelp } from "../components/operator-help";
import { type FormEvent, type RefObject, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { data, Form, Link, redirect, useNavigation, useSearchParams } from "react-router";
import { getDb } from "@matchwire/db";
import {
  allowsNonSsoStaffSession,
  authEntryPoint,
  findRouteIntent,
  orgSigninIdentifyRecoveryPoint,
  orgSigninIntentSlot,
  orgSigninPasskeyRefusalPoint,
  orgSigninSsoErrorHintPoint,
  orgSigninSsoStartRefusalTextPoint,
} from "@matchwire/edition";
import { orgAuthClient } from "../auth/org-auth-client";
import { isOrgSelfSignupEnabled } from "../auth/org-signup.server";
import { requestOriginTrust } from "../auth/request-origin.server";
import { sanitizeRealmReturnTo } from "../auth/return-to.server";
import { signInStaff, verifyStaffBackupCode, verifyStaffTotp } from "../auth/staff-actions.server";
import { SSO_INVITATION_REQUIRED_CODE } from "../auth/sso-refusal";
import { startStaffSsoSignIn } from "../auth/staff-sso.server";
import { getStaffAuth } from "../auth/staff.server";
import {
  EntranceCrossLink,
  EntranceFrame,
  ReturnToInput,
  withReturnTo,
} from "../components/auth/entrance";
import { FragmentPoint } from "../components/fragment-point";
import { Banner } from "../components/ui/banner";
import { Button } from "../components/ui/button";
import { Card, CardTitle } from "../components/ui/card";
import { cn, FOCUS_RING, STANDALONE_LINK_CLASSES } from "../components/ui/cn";
import { Field } from "../components/ui/field";
import { Input } from "../components/ui/input";
import { useFieldRefusal } from "../components/ui/use-field-refusal";
import { webFragmentText } from "../edition-web-fragment.server";
import { getInstance } from "../i18n/i18next.server";
import { getStaffSession } from "../staff-session.server";
import { useLastVerdict, useSendFailed } from "../lib/use-send-failed";
import { guardTransport } from "../lib/transport-failure";
import type { Route } from "./+types/org-signin";
import { STAFF_HOME_HREF } from "../lib/staff-home";
import { SendFailedBanner } from "../components/ui/send-failed-banner";

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: loaderData?.metaTitle ?? "matchwire" }];
}

/**
 * Staff-realm sign-in is email-first: the address decides the path
 * server-side. A domain with a registered organization IdP routes to SSO instead
 * of the password prompt (the IdP callback carries its own verification
 * gate); every other domain gets the password step, then TOTP when the
 * account has two-factor registered. A passkey button drives the WebAuthn
 * ceremony client-side. A live CANDIDATE session changes nothing here — the
 * realms are disjoint, and this page always demands the staff credential.
 * Every string renders through the `auth` catalog.
 */
export async function loader({ request, context }: Route.LoaderArgs) {
  const url = new URL(request.url);
  // Every arm lands on the staff home (`STAFF_HOME_HREF`): the staff onboarding gate walks a
  // not-yet-onboarded member onto their first step from there, so sign-in
  // needs no destination logic of its own. An attached deep link wins.
  const session = await getStaffSession(request);
  if (session !== null) {
    throw redirect(
      sanitizeRealmReturnTo("staff", url.searchParams.get("returnTo")) ?? STAFF_HOME_HREF,
    );
  }
  const { t } = getInstance(context);
  // Two sentences for a refused SSO callback: the one that sends the person
  // to an administrator for an invitation, where trying again cannot help,
  // and one generic failure sentence for every other refusal — the reasons
  // (domain, verified flag, hd) stay server-side, no oracle.
  const ssoError =
    url.searchParams.get("sso_error") === null
      ? false
      : url.searchParams.get("error") === SSO_INVITATION_REQUIRED_CODE
        ? ("invitationRequired" as const)
        : ("failed" as const);
  return {
    metaTitle: t("auth:orgSignin.metaTitle"),
    ssoError,
    // Renders the self-serve registration link only while the gate is on — a disabled deploy shows
    // no trace of the flow.
    selfSignupEnabled: isOrgSelfSignupEnabled(),
  };
}

/** The intents this action answers itself; an added intent may not take one of these names. */
const CORE_INTENTS = ["identify", "totp", "backup-code", "password"] as const;

export async function action({ request, context }: Route.ActionArgs) {
  const { t } = getInstance(context);
  const form = await request.formData();
  const intent = String(form.get("intent") ?? "");
  // The hidden carrier is untrusted input; only its sanitized form is used.
  const returnTo = sanitizeRealmReturnTo("staff", form.get("returnTo"));

  // A module's own intents, read on every post so a registration the
  // branches below would shadow stops the first action. Every added intent is
  // a submit of the identify form, so it passes the identify step's checks
  // below before the entry is handed the address.
  const added = findRouteIntent(orgSigninIntentSlot, form.get("intent"), CORE_INTENTS);
  if (intent === "identify" || added !== undefined) {
    // The SSO hand-over forwards a same-origin request to the auth mount,
    // so better-auth's own origin check never sees the browser's Origin —
    // enforce it HERE instead, keeping the identify step's CSRF posture
    // identical to the password arm (absent header = non-browser caller,
    // tolerated the same way better-auth does).
    const origin = request.headers.get("origin");
    if (origin !== null && !requestOriginTrust(request).includes(origin)) {
      return data(
        { error: t("auth:errors.requestRejected"), step: "identify" as const },
        { status: 403 },
      );
    }
    const email = String(form.get("email") ?? "").trim();
    if (email === "" || !email.includes("@")) {
      // The empty or shapeless address is the field's own refusal (D-216):
      // it renders under the field, not in the Banner.
      return data(
        {
          error: t("auth:errors.emailInvalid"),
          step: "identify" as const,
          field: "email" as const,
        },
        { status: 400 },
      );
    }
    // An added intent decides from the validated address what step comes
    // next — the route's own two shapes, so the screen draws it as its own.
    // A sentence is the route's 400; a step is returned as it came.
    if (added !== undefined) {
      const result = await added.handle({ request, formData: form, email, t });
      if ("error" in result) return data(result, { status: 400 });
      return result;
    }
    // R3 routing, decided server-side: a registered tenant-IdP domain goes
    // to SSO INSTEAD of the password prompt. This is UI routing only — the
    // password endpoint itself stays open in community, and closes only
    // under the EE "IdP only" organization policy, at session issuance
    // (never here). An unroutable email falls back silently (no
    // registered-domain oracle beyond the routing itself).
    const start = await startStaffSsoSignIn(getStaffAuth(), getDb(), request, {
      email,
      callbackURL: returnTo ?? STAFF_HOME_HREF,
      // Keep the deep link on the failure round-trip too (better-auth
      // appends its own `&error=` to the existing query).
      errorCallbackURL: withReturnTo("/org/signin?sso_error=1", returnTo),
    });
    if (start.ok) {
      // The signed OAuth state cookie MUST ride this redirect.
      return redirect(start.url, { headers: start.headers });
    }
    // The domain resolved to an IdP but no redirect could be produced
    // (misconfigured metadata, dead certificate). Where the staff session
    // gate would refuse this organization's non-SSO issuance, a password
    // prompt would be one the member cannot use — stay on the identify step
    // with the module's sentence for its own code, asked of the text point
    // with the code carried through verbatim, or the generic single sign-on
    // failure sentence when no function stands there. The same one question
    // the issuance choke asks, with the organization alone; community allows
    // without a read, so the oracle stays at the domain routing's own
    // information level.
    if (start.provider !== undefined) {
      const answer = await allowsNonSsoStaffSession({
        organizationId: start.provider.organizationId,
      });
      if (!answer.allowed) {
        const sentence = webFragmentText(orgSigninSsoStartRefusalTextPoint, {
          code: answer.refusal.code,
          t,
        });
        return data(
          { error: sentence ?? t("auth:errors.ssoSignInFailed"), step: "identify" as const },
          { status: 400 },
        );
      }
    }
    return { step: "password" as const, email };
  }

  if (intent === "totp") {
    const code = String(form.get("code") ?? "").trim();
    if (code === "") {
      return data(
        { error: t("auth:errors.codeRequired"), step: "totp" as const, field: "code" as const },
        { status: 400 },
      );
    }
    const result = await verifyStaffTotp(request, { code });
    if (!result.ok) {
      return data({ error: result.error, step: "totp" as const }, { status: result.status });
    }
    return redirect(returnTo ?? STAFF_HOME_HREF, { headers: result.headers });
  }

  if (intent === "backup-code") {
    // The backup-code arm reuses the same signed two_factor cookie, which
    // rides the headers round-trip. An EMPTY code is the field's own refusal
    // (nothing was tried, so nothing leaks); a wrong or consumed one keeps the
    // server's one generic sentence (no existence oracle, §7/§11).
    const code = String(form.get("code") ?? "").trim();
    if (code === "") {
      return data(
        { error: t("auth:errors.codeRequired"), step: "totp" as const, field: "code" as const },
        { status: 400 },
      );
    }
    const result = await verifyStaffBackupCode(request, { code });
    if (!result.ok) {
      return data({ error: result.error, step: "totp" as const }, { status: result.status });
    }
    return redirect(returnTo ?? STAFF_HOME_HREF, { headers: result.headers });
  }

  const email = String(form.get("email") ?? "").trim();
  const password = String(form.get("password") ?? "");
  if (email === "" || !email.includes("@")) {
    // The hidden carrier lost its address: not a field the person can fix here.
    return data(
      { error: t("auth:errors.invalidInput"), step: "password" as const, email },
      { status: 400 },
    );
  }
  if (password === "") {
    return data(
      {
        error: t("auth:errors.passwordRequired"),
        step: "password" as const,
        email,
        field: "password" as const,
      },
      { status: 400 },
    );
  }
  const result = await signInStaff(request, { email, password });
  if (!result.ok) {
    return data(
      { error: result.error, step: "password" as const, email },
      { status: result.status },
    );
  }
  if (result.twoFactorPending) {
    // The signed two_factor cookie is on these headers; the code form posts
    // it back for /two-factor/verify-totp.
    return data({ step: "totp" as const }, { headers: result.headers });
  }
  return redirect(returnTo ?? STAFF_HOME_HREF, { headers: result.headers });
}

/**
 * The passkey ceremony's failure as the band shows it: the screen's one
 * generic sentence, and the code the failure carried — the module's own word
 * when the staff session gate refused, which the screen never reads and
 * hands to the band's point verbatim; `null` when the failure carried none.
 */
interface PasskeyFailure {
  readonly sentence: string;
  readonly code: string | null;
}

function PasskeySignInButton() {
  const { t } = useTranslation("auth");
  const [params] = useSearchParams();
  const [error, setError] = useState<PasskeyFailure | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <div className="mt-4">
      <Button
        type="button"
        variant="outline"
        className="w-full"
        busy={busy}
        disabled={busy}
        data-testid="org-signin-passkey"
        onClick={async () => {
          setBusy(true);
          setError(null);
          try {
            const result = await orgAuthClient.signIn.passkey();
            if (result?.error) {
              setError({
                sentence: t("errors.passkeySignInFailed"),
                code:
                  "code" in result.error && typeof result.error.code === "string"
                    ? result.error.code
                    : null,
              });
            } else {
              // Delegate destination selection to the loader; it honors a
              // carried returnTo the same as every other arm.
              window.location.href = withReturnTo("/org/signin", params.get("returnTo"));
            }
          } catch {
            setError({ sentence: t("errors.passkeySignInFailed"), code: null });
          } finally {
            setBusy(false);
          }
        }}
      >
        {t("passkey.signIn")}
      </Button>
      {error !== null ? <PasskeyFailureBanner failure={error} /> : null}
    </div>
  );
}

/**
 * The passkey failure band: the generic sentence, then whatever a module adds
 * under it for the failure's code at the band's point — nothing in a build
 * without a fragment there, and nothing for a failure that carried no code.
 */
export function PasskeyFailureBanner({ failure }: { readonly failure: PasskeyFailure }) {
  return (
    <Banner variant="error" className="mt-2" data-testid="org-signin-passkey-error">
      {failure.sentence}
      {failure.code !== null ? (
        <FragmentPoint point={orgSigninPasskeyRefusalPoint} code={failure.code} />
      ) : null}
    </Banner>
  );
}

export default function OrgSignIn({ loaderData, actionData: answer }: Route.ComponentProps) {
  const { t } = useTranslation("auth");
  const ssoError = loaderData?.ssoError ?? false;
  const [params] = useSearchParams();
  // Raw carriage only — the server sanitizes at every consumption point. The
  // URL keeps it across the identify → password → totp step responses.
  const returnTo = params.get("returnTo");
  const navigation = useNavigation();
  const busy = navigation.state !== "idle";
  // The intent being sent: only the hand that sent it spins (and keeps the
  // focus); the other hands are disabled beside it.
  const sending = navigation.formData?.get("intent");
  // A send cut off before the verdict keeps the step it was on and what was
  // typed in it; the step's own button is the retry (D-248).
  const sendFailed = useSendFailed(answer);
  const actionData = useLastVerdict(answer);
  // A field-bound refusal renders under its field, never in the Banner (D-216).
  const fieldError =
    actionData !== undefined && "error" in actionData && "field" in actionData ? actionData : null;
  const error =
    actionData !== undefined && "error" in actionData && fieldError === null
      ? actionData.error
      : null;
  const [emailError, setEmailError] = useFieldRefusal(
    fieldError?.field === "email" ? fieldError.error : null,
    actionData,
  );
  const [passwordError, setPasswordError] = useFieldRefusal(
    fieldError?.field === "password" ? fieldError.error : null,
    actionData,
  );
  const [codeError, setCodeError] = useFieldRefusal(
    fieldError?.field === "code" ? fieldError.error : null,
    actionData,
  );
  const emailRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const codeRef = useRef<HTMLInputElement>(null);
  /**
   * The client's own empty check before the send (D-216): the browser's
   * bubble never speaks (`noValidate`); an empty value puts the catalog's
   * sentence under the field and keeps the focus there.
   */
  const refuseEmpty =
    (ref: RefObject<HTMLInputElement | null>, sentence: string, set: (e: string | null) => void) =>
    (event: FormEvent<HTMLFormElement>) => {
      const value = ref.current?.value.trim() ?? "";
      if (value !== "" && (ref !== emailRef || value.includes("@"))) return;
      event.preventDefault();
      set(sentence);
      ref.current?.focus();
    };
  const step =
    actionData?.step === "totp"
      ? "totp"
      : actionData?.step === "password"
        ? "password"
        : "identify";
  const email = actionData !== undefined && "email" in actionData ? actionData.email : "";
  // Choose the 2FA input with an explicit toggle, never
  // format auto-detection) between the TOTP code and a one-time backup code.
  // Client state only: the server drives the step, the toggle is presentation.
  const [twoFactorMethod, setTwoFactorMethod] = useState<"totp" | "backup-code">("totp");

  return (
    <EntranceFrame>
      <FragmentPoint point={authEntryPoint} />
      <Card padding="lg" className="w-full">
        <CardTitle as="h1">{t("orgSignin.title")}</CardTitle>
        {params.get("accepted") === "1" ? (
          <Banner variant="success" className="mt-3" data-testid="org-signin-accepted">
            {t("status.invitationAccepted")}
          </Banner>
        ) : null}
        {ssoError !== false && step === "identify" && error === null ? (
          <Banner variant="error" className="mt-3" data-testid="org-signin-sso-error">
            {t(
              ssoError === "invitationRequired"
                ? "errors.ssoInvitationRequired"
                : "errors.ssoSignInFailed",
            )}
            <FragmentPoint point={orgSigninSsoErrorHintPoint} />
          </Banner>
        ) : null}
        {error !== null ? (
          <Banner variant="error" className="mt-3" data-testid="org-signin-error">
            {error}
          </Banner>
        ) : null}
        {sendFailed !== null ? <SendFailedBanner className="mt-3" /> : null}
        {step === "totp" ? (
          twoFactorMethod === "backup-code" ? (
            <>
              <Form
                method="post"
                className="mt-4 flex flex-col gap-3"
                noValidate
                onSubmit={refuseEmpty(codeRef, t("errors.codeRequired"), setCodeError)}
              >
                <input type="hidden" name="intent" value="backup-code" />
                <ReturnToInput returnTo={returnTo} />
                <Field
                  label={t("backupCode.code")}
                  hint={t("backupCode.codeHint")}
                  required
                  error={codeError}
                  errorTestId="org-signin-backup-code-error"
                >
                  <Input
                    ref={codeRef}
                    type="text"
                    name="code"
                    autoComplete="off"
                    data-testid="org-signin-backup-code"
                    onChange={() => setCodeError(null)}
                  />
                </Field>
                <div>
                  <Button
                    type="submit"
                    variant="solid"
                    className="w-full"
                    busy={sending === "backup-code"}
                    disabled={busy}
                    data-testid="org-signin-backup-submit"
                  >
                    {t("backupCode.verify")}
                  </Button>
                </div>
              </Form>
              <div className="mt-3">
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setCodeError(null);
                    setTwoFactorMethod("totp");
                  }}
                  data-testid="org-signin-use-totp"
                >
                  {t("backupCode.backToTotp")}
                </Button>
              </div>
            </>
          ) : (
            <>
              <Form
                method="post"
                className="mt-4 flex flex-col gap-3"
                noValidate
                onSubmit={refuseEmpty(codeRef, t("errors.codeRequired"), setCodeError)}
              >
                <input type="hidden" name="intent" value="totp" />
                <ReturnToInput returnTo={returnTo} />
                <Field
                  label={t("totp.code")}
                  hint={t("totp.codeHint")}
                  required
                  error={codeError}
                  errorTestId="org-signin-totp-code-error"
                >
                  <Input
                    ref={codeRef}
                    type="text"
                    name="code"
                    inputMode="numeric"
                    autoFocus
                    autoComplete="one-time-code"
                    data-testid="org-signin-totp-code"
                    onChange={() => setCodeError(null)}
                  />
                </Field>
                <div>
                  <Button
                    type="submit"
                    variant="solid"
                    className="w-full"
                    busy={sending === "totp"}
                    disabled={busy}
                    data-testid="org-signin-totp-submit"
                  >
                    {t("totp.verify")}
                  </Button>
                </div>
              </Form>
              <div className="mt-3">
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setCodeError(null);
                    setTwoFactorMethod("backup-code");
                  }}
                  data-testid="org-signin-use-backup-code"
                >
                  {t("backupCode.use")}
                </Button>
              </div>
            </>
          )
        ) : step === "password" ? (
          <>
            <Form
              method="post"
              className="mt-4 flex flex-col gap-3"
              noValidate
              onSubmit={refuseEmpty(passwordRef, t("errors.passwordRequired"), setPasswordError)}
            >
              <input type="hidden" name="intent" value="password" />
              <ReturnToInput returnTo={returnTo} />
              <input type="hidden" name="email" value={email} />
              <p className="text-sub text-fg-muted" data-testid="org-signin-identified-email">
                {email}
              </p>
              <Field
                label={t("field.password")}
                required
                error={passwordError}
                errorTestId="org-signin-password-error"
              >
                <Input
                  ref={passwordRef}
                  type="password"
                  name="password"
                  autoFocus
                  autoComplete="current-password"
                  data-testid="org-signin-password"
                  onChange={() => setPasswordError(null)}
                />
              </Field>
              <div>
                <Button
                  type="submit"
                  variant="solid"
                  className="w-full"
                  busy={sending === "password"}
                  disabled={busy}
                  data-testid="org-signin-submit"
                >
                  {t("action.signIn")}
                </Button>
              </div>
            </Form>
            <div className="mt-3">
              <Link
                to={withReturnTo("/org/signin", returnTo)}
                className={cn(
                  "coarse-hit-target inline-flex items-center rounded-input text-fg-muted text-sub underline",
                  FOCUS_RING,
                )}
                data-testid="org-signin-change-email"
              >
                {t("orgSignin.changeEmail")}
              </Link>
            </div>
            <PasskeySignInButton />
          </>
        ) : (
          <>
            <Form
              method="post"
              className="mt-4 flex flex-col gap-3"
              noValidate
              onSubmit={refuseEmpty(emailRef, t("errors.emailInvalid"), setEmailError)}
            >
              {/* The primary submit carries the intent so a module's quiet
                  submit at the point below can carry its own — a hidden
                  intent field would win over both. Implicit (Enter)
                  submission uses the first submit button: identify. */}
              <ReturnToInput returnTo={returnTo} />
              <Field
                label={t("field.email")}
                required
                error={emailError}
                errorTestId="org-signin-email-error"
              >
                <Input
                  ref={emailRef}
                  type="email"
                  name="email"
                  autoComplete="email"
                  data-testid="org-signin-email"
                  onChange={() => setEmailError(null)}
                />
              </Field>
              <div>
                <Button
                  type="submit"
                  name="intent"
                  value="identify"
                  variant="solid"
                  className="w-full"
                  busy={sending === "identify"}
                  disabled={busy}
                  data-testid="org-signin-continue"
                >
                  {t("orgSignin.continue")}
                </Button>
              </div>
              <FragmentPoint point={orgSigninIdentifyRecoveryPoint} busy={busy} />
            </Form>
            <PasskeySignInButton />
            {loaderData?.selfSignupEnabled === true ? (
              <p className="mt-4 flex flex-col gap-1 text-sub">
                <Link
                  to="/org/signup"
                  className={STANDALONE_LINK_CLASSES}
                  data-testid="org-signin-to-signup"
                >
                  {t("orgSignin.toSignup")}
                </Link>
              </p>
            ) : null}
          </>
        )}
        <EntranceCrossLink
          lead={t("orgSignin.crossLead")}
          // The raw returnTo crosses the realm line so the realm-blind
          // /decisions refusal stays restorable; the candidate sanitizer
          // decides on its side.
          to={withReturnTo("/signin", returnTo)}
          label={t("orgSignin.crossLink")}
          testId="org-signin-to-candidate"
        />
        <OperatorHelp audience="employer" />
      </Card>
    </EntranceFrame>
  );
}

/** A send cut off before the server's verdict stays in the face (D-248). */
export async function clientAction({ serverAction }: Route.ClientActionArgs) {
  return guardTransport(serverAction);
}
