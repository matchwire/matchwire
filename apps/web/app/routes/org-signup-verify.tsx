import { getDb, peekOrgSignupRequest } from "@matchwire/db";
import { type FormEvent, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { data, Form, Link, redirect, useNavigation } from "react-router";
import { completeOrgSignupSubmission, isOrgSelfSignupEnabled } from "../auth/org-signup.server";
import { EntranceFrame } from "../components/auth/entrance";
import { Banner } from "../components/ui/banner";
import { Button } from "../components/ui/button";
import { Card, CardTitle } from "../components/ui/card";
import { STANDALONE_LINK_CLASSES } from "../components/ui/cn";
import { Field } from "../components/ui/field";
import { FormErrorSummary, type FormErrorSummaryItem } from "../components/ui/form-error-summary";
import { Input } from "../components/ui/input";
import { useFieldRefusal } from "../components/ui/use-field-refusal";
import { getInstance } from "../i18n/i18next.server";
import { useLastVerdict, useSendFailed } from "../lib/use-send-failed";
import { guardTransport } from "../lib/transport-failure";
import type { Route } from "./+types/org-signup-verify";
import { STAFF_HOME_HREF } from "../lib/staff-home";
import { SendFailedBanner } from "../components/ui/send-failed-banner";

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: loaderData?.metaTitle ?? "matchwire" }];
}

/** The password floor the completion asks for (the invitation's). */
const PASSWORD_MIN_LENGTH = 8;

/**
 * Signup completion step (ADR-0120): the emailed link
 * lands here. GET is IDEMPOTENT — it only peeks (a mail scanner's
 * prefetch consumes nothing); the POST consumes the token and issues
 * organization + founder admin account in ONE transaction, then signs in
 * through the official password path and redirects to the staff home. The
 * form asks for the password alone: creation asks for no legal consent and
 * writes no ledger row (ADR-0201), so with legal documents configured the
 * founder's first screen is the consent face `/org/legal-notice`, where the
 * session gate holds every new account ahead of any setup. After consent
 * the staff onboarding gate walks the founder onto `/company`,
 * the first step of their linear flow (with the organization 2FA default
 * `/org/onboarding` stands in between and resumes the flow via returnTo
 * once TOTP is registered or an admin waives the requirement). Unknown,
 * expired, and consumed tokens render ONE indistinguishable refusal with
 * the next steps (sign in / re-apply). Gate off ⇒ 404, same as the
 * application page. An empty or too-short password and an empty
 * confirmation are the field's own refusals (D-216 (g), D-225): the action
 * names the field, the screen draws the sentence under it and lists it in
 * the summary at the form's head (D-215 (a)); the mismatch of the two stays
 * the Banner's (it belongs to no single field).
 */
export async function loader({ request, context }: Route.LoaderArgs) {
  if (!isOrgSelfSignupEnabled()) throw data(null, { status: 404 });
  const { t } = getInstance(context);
  const token = new URL(request.url).searchParams.get("token") ?? "";
  const pending = token === "" ? null : await peekOrgSignupRequest(getDb(), { token });
  return {
    metaTitle: t("auth:orgSignup.verifyMetaTitle"),
    pending,
  };
}

type VerifyField = "password" | "passwordConfirm";

const isVerifyField = (value: unknown): value is VerifyField =>
  value === "password" || value === "passwordConfirm";

export async function action({ request, context }: Route.ActionArgs) {
  if (!isOrgSelfSignupEnabled()) throw data(null, { status: 404 });
  const { t } = getInstance(context);
  const token = new URL(request.url).searchParams.get("token") ?? "";
  const form = await request.formData();
  const password = String(form.get("password") ?? "");
  const passwordConfirm = String(form.get("passwordConfirm") ?? "");
  const refuse = (field: VerifyField, error: string) => data({ error, field }, { status: 400 });
  if (password === "") return refuse("password", t("auth:errors.passwordRequired"));
  if (password.length < PASSWORD_MIN_LENGTH) {
    return refuse("password", t("auth:errors.passwordTooShort"));
  }
  if (passwordConfirm === "") return refuse("passwordConfirm", t("auth:errors.passwordRequired"));
  const result = await completeOrgSignupSubmission(request, {
    token,
    password,
    passwordConfirm,
  });
  if (result.outcome === "refused") {
    return data({ error: result.error }, { status: result.status });
  }
  if (result.outcome === "issued_signin_failed") {
    // The account IS issued — the founder signs in normally.
    return redirect("/org/signin");
  }
  return redirect(STAFF_HOME_HREF, { headers: result.headers });
}

export default function OrgSignupVerify({ loaderData, actionData: answer }: Route.ComponentProps) {
  const { t } = useTranslation("auth");
  // A send cut off before the verdict keeps the face as it was, with what was
  // typed; the form's own button is the retry (D-248).
  const sendFailed = useSendFailed(answer);
  const actionData = useLastVerdict(answer);
  const navigation = useNavigation();
  const busy = navigation.state !== "idle";
  // A field-bound refusal renders under its field, never in the Banner (D-216).
  const fieldError =
    actionData !== undefined &&
    "error" in actionData &&
    "field" in actionData &&
    isVerifyField(actionData.field)
      ? { error: actionData.error, field: actionData.field }
      : null;
  const error =
    actionData !== undefined && "error" in actionData && fieldError === null
      ? actionData.error
      : null;
  const labels: Record<VerifyField, string> = {
    password: t("field.password"),
    passwordConfirm: t("orgSignup.fieldPasswordConfirm"),
  };
  const testIds: Record<VerifyField, string> = {
    password: "org-signup-verify-password",
    passwordConfirm: "org-signup-verify-password-confirm",
  };
  const [passwordError, setPasswordError] = useFieldRefusal(
    fieldError?.field === "password" ? fieldError.error : null,
    actionData,
  );
  const [confirmError, setConfirmError] = useFieldRefusal(
    fieldError?.field === "passwordConfirm" ? fieldError.error : null,
    actionData,
  );
  const passwordRef = useRef<HTMLInputElement>(null);
  const confirmRef = useRef<HTMLInputElement>(null);
  // The summary's items (D-215 (a)), one array per failure: the action's
  // field-bound refusal, built once per response (its identity is the
  // arrival that takes focus), or the client's own list written on an empty
  // submit. A new answer from the action outranks the client's last list.
  const itemsOf = (refused: typeof fieldError): ReadonlyArray<FormErrorSummaryItem> =>
    refused === null
      ? []
      : [
          {
            label: labels[refused.field],
            message: refused.error,
            targetTestId: testIds[refused.field],
          },
        ];
  const [summary, setSummary] = useState<{
    answer: typeof actionData;
    items: ReadonlyArray<FormErrorSummaryItem>;
  }>(() => ({ answer: actionData, items: itemsOf(fieldError) }));
  if (summary.answer !== actionData) {
    setSummary({ answer: actionData, items: itemsOf(fieldError) });
  }
  /**
   * The client's own check before the send (D-216): an empty or too-short
   * password and an empty confirmation each get the catalog's sentence
   * under the field; the summary lists them and takes focus (D-215 (a)).
   */
  const refuseEmpty = (event: FormEvent<HTMLFormElement>) => {
    const items: FormErrorSummaryItem[] = [];
    const password = passwordRef.current?.value ?? "";
    const confirm = confirmRef.current?.value ?? "";
    if (password === "" || password.length < PASSWORD_MIN_LENGTH) {
      const message = t(password === "" ? "errors.passwordRequired" : "errors.passwordTooShort");
      setPasswordError(message);
      items.push({ label: labels.password, message, targetTestId: testIds.password });
    }
    if (confirm === "") {
      const message = t("errors.passwordRequired");
      setConfirmError(message);
      items.push({ label: labels.passwordConfirm, message, targetTestId: testIds.passwordConfirm });
    }
    if (items.length === 0) return;
    event.preventDefault();
    setSummary({ answer: actionData, items });
  };
  return (
    <EntranceFrame>
      <Card padding="lg" className="w-full">
        <CardTitle as="h1">{t("orgSignup.verifyTitle")}</CardTitle>
        {sendFailed !== null ? <SendFailedBanner className="mt-3" /> : null}
        {loaderData.pending === null ? (
          <>
            <Banner variant="error" className="mt-3" data-testid="org-signup-verify-invalid">
              {t("orgSignup.invalid")}
            </Banner>
            <p className="mt-4 flex flex-col gap-1 text-sub">
              <Link
                to="/org/signin"
                className={STANDALONE_LINK_CLASSES}
                data-testid="org-signup-verify-to-signin"
              >
                {t("orgSignup.toSignin")}
              </Link>
              <Link
                to="/org/signup"
                className={STANDALONE_LINK_CLASSES}
                data-testid="org-signup-verify-to-signup"
              >
                {t("orgSignup.reapply")}
              </Link>
            </p>
          </>
        ) : (
          <>
            <dl className="mt-3 flex flex-col gap-1 text-sub">
              <div className="flex gap-2">
                <dt className="text-fg-muted">{t("orgSignup.fieldCompanyName")}</dt>
                <dd data-testid="org-signup-verify-company">{loaderData.pending.companyName}</dd>
              </div>
              <div className="flex gap-2">
                <dt className="text-fg-muted">{t("field.email")}</dt>
                <dd data-testid="org-signup-verify-email">{loaderData.pending.email}</dd>
              </div>
            </dl>
            {error !== null ? (
              <Banner variant="error" className="mt-3" data-testid="org-signup-verify-error">
                {error}
              </Banner>
            ) : null}
            <Form
              method="post"
              className="mt-4 flex flex-col gap-3"
              noValidate
              onSubmit={refuseEmpty}
            >
              <FormErrorSummary items={summary.items} testId="org-signup-verify-error-summary" />
              <Field
                label={labels.password}
                hint={t("field.passwordHint")}
                required
                error={passwordError}
                errorTestId="org-signup-verify-password-error"
              >
                <Input
                  ref={passwordRef}
                  type="password"
                  name="password"
                  minLength={PASSWORD_MIN_LENGTH}
                  autoComplete="new-password"
                  data-testid={testIds.password}
                  onChange={() => setPasswordError(null)}
                />
              </Field>
              <Field
                label={labels.passwordConfirm}
                required
                error={confirmError}
                errorTestId="org-signup-verify-password-confirm-error"
              >
                <Input
                  ref={confirmRef}
                  type="password"
                  name="passwordConfirm"
                  minLength={PASSWORD_MIN_LENGTH}
                  autoComplete="new-password"
                  data-testid={testIds.passwordConfirm}
                  onChange={() => setConfirmError(null)}
                />
              </Field>
              <div>
                <Button
                  type="submit"
                  variant="solid"
                  className="w-full"
                  busy={navigation.formData !== undefined}
                  disabled={busy}
                  data-testid="org-signup-verify-submit"
                >
                  {t("orgSignup.setPassword")}
                </Button>
              </div>
            </Form>
          </>
        )}
      </Card>
    </EntranceFrame>
  );
}

/** A send cut off before the server's verdict stays in the face (D-248). */
export async function clientAction({ serverAction }: Route.ClientActionArgs) {
  return guardTransport(serverAction);
}
