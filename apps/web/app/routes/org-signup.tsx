import { authEntryPoint } from "@matchwire/edition";
import { FragmentPoint } from "../components/fragment-point";
import { type FormEvent, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { data, Form, Link, useNavigation } from "react-router";
import { applyOrgSignup, isOrgSelfSignupEnabled } from "../auth/org-signup.server";
import { EntranceFrame } from "../components/auth/entrance";
import { Banner } from "../components/ui/banner";
import { Button } from "../components/ui/button";
import { Card, CardTitle } from "../components/ui/card";
import { STANDALONE_LINK_CLASSES } from "../components/ui/cn";
import { Field } from "../components/ui/field";
import { FormErrorSummary, type FormErrorSummaryItem } from "../components/ui/form-error-summary";
import { Input } from "../components/ui/input";
import { useFieldRefusal } from "../components/ui/use-field-refusal";
import { getInstance, getLocale } from "../i18n/i18next.server";
import { resolvePersistentLocale } from "../i18n/locale";
import { useLastVerdict, useSendFailed } from "../lib/use-send-failed";
import { guardTransport } from "../lib/transport-failure";
import type { Route } from "./+types/org-signup";
import { SendFailedBanner } from "../components/ui/send-failed-banner";

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: loaderData?.metaTitle ?? "matchwire" }];
}

/**
 * Self-serve org signup application (ADR-0120): company
 * name, founder name, email — no password yet (that is the completion
 * step, behind the verified mailbox) and no domain policy (email
 * reachability is the ONLY check). Structurally absent when the gate is
 * off: loader AND action 404 exactly like the catch-all, so a disabled
 * deploy has no signup surface to probe. An authentication-utility page;
 * every string renders through the `auth` catalog. An empty or shapeless
 * field is the field's own refusal (D-216 (g), D-225): the action names
 * the field, the screen draws the sentence under it and lists it in the
 * summary at the form's head (D-215 (a)).
 */
export async function loader({ context }: Route.LoaderArgs) {
  if (!isOrgSelfSignupEnabled()) throw data(null, { status: 404 });
  const { t } = getInstance(context);
  return { metaTitle: t("auth:orgSignup.metaTitle") };
}

type SignupField = "companyName" | "founderName" | "email";

const SIGNUP_FIELDS: ReadonlyArray<SignupField> = ["companyName", "founderName", "email"];
const isSignupField = (value: unknown): value is SignupField =>
  SIGNUP_FIELDS.includes(value as SignupField);

export async function action({ request, context }: Route.ActionArgs) {
  if (!isOrgSelfSignupEnabled()) throw data(null, { status: 404 });
  const { t } = getInstance(context);
  const form = await request.formData();
  const companyName = String(form.get("companyName") ?? "").trim();
  const founderName = String(form.get("founderName") ?? "").trim();
  const email = String(form.get("email") ?? "").trim();
  const refuse = (field: SignupField, error: string) => data({ error, field }, { status: 400 });
  if (companyName === "") return refuse("companyName", t("auth:errors.companyNameRequired"));
  if (founderName === "") return refuse("founderName", t("auth:errors.founderNameRequired"));
  if (email === "" || !email.includes("@")) return refuse("email", t("auth:errors.emailInvalid"));
  const result = await applyOrgSignup(request, {
    companyName,
    founderName,
    email,
    locale: getLocale(context),
    persistentLocale: resolvePersistentLocale(request),
  });
  if (result.outcome === "email_in_use") {
    return data({ emailInUse: true as const }, { status: 400 });
  }
  if (result.outcome === "refused") {
    return data({ error: result.error }, { status: result.status });
  }
  return data({ sent: true as const, email: result.email });
}

export default function OrgSignup({ actionData: answer }: Route.ComponentProps) {
  const { t } = useTranslation("auth");
  // A send cut off before the verdict keeps the face as it was, with what was
  // typed; the form's own button is the retry (D-248).
  const sendFailed = useSendFailed(answer);
  const actionData = useLastVerdict(answer);
  const navigation = useNavigation();
  const busy = navigation.state !== "idle";
  const sent = actionData !== undefined && "sent" in actionData;
  const emailInUse = actionData !== undefined && "emailInUse" in actionData;
  // A field-bound refusal renders under its field, never in the Banner (D-216).
  const fieldError =
    actionData !== undefined &&
    "error" in actionData &&
    "field" in actionData &&
    isSignupField(actionData.field)
      ? { error: actionData.error, field: actionData.field }
      : null;
  const error =
    actionData !== undefined && "error" in actionData && fieldError === null
      ? actionData.error
      : null;
  const labels: Record<SignupField, string> = {
    companyName: t("orgSignup.fieldCompanyName"),
    founderName: t("orgSignup.fieldFounderName"),
    email: t("field.email"),
  };
  const testIds: Record<SignupField, string> = {
    companyName: "org-signup-company",
    founderName: "org-signup-founder",
    email: "org-signup-email",
  };
  const [companyError, setCompanyError] = useFieldRefusal(
    fieldError?.field === "companyName" ? fieldError.error : null,
    actionData,
  );
  const [founderError, setFounderError] = useFieldRefusal(
    fieldError?.field === "founderName" ? fieldError.error : null,
    actionData,
  );
  const [emailError, setEmailError] = useFieldRefusal(
    fieldError?.field === "email" ? fieldError.error : null,
    actionData,
  );
  const companyRef = useRef<HTMLInputElement>(null);
  const founderRef = useRef<HTMLInputElement>(null);
  const emailRef = useRef<HTMLInputElement>(null);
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
   * The client's own empty check before the send (D-216): the browser's
   * bubble never speaks (`noValidate`); every empty field gets the catalog's
   * sentence under it, and the summary lists them in form order and takes
   * focus on arrival (D-215 (a)).
   */
  const refuseEmpty = (event: FormEvent<HTMLFormElement>) => {
    const items: FormErrorSummaryItem[] = [];
    const company = companyRef.current?.value.trim() ?? "";
    const founder = founderRef.current?.value.trim() ?? "";
    const email = emailRef.current?.value.trim() ?? "";
    if (company === "") {
      const message = t("errors.companyNameRequired");
      setCompanyError(message);
      items.push({ label: labels.companyName, message, targetTestId: testIds.companyName });
    }
    if (founder === "") {
      const message = t("errors.founderNameRequired");
      setFounderError(message);
      items.push({ label: labels.founderName, message, targetTestId: testIds.founderName });
    }
    if (email === "" || !email.includes("@")) {
      const message = t("errors.emailInvalid");
      setEmailError(message);
      items.push({ label: labels.email, message, targetTestId: testIds.email });
    }
    if (items.length === 0) return;
    event.preventDefault();
    setSummary({ answer: actionData, items });
  };
  return (
    <EntranceFrame>
      <FragmentPoint point={authEntryPoint} />
      <Card padding="lg" className="w-full">
        <CardTitle as="h1">{t("orgSignup.title")}</CardTitle>
        {sendFailed !== null ? <SendFailedBanner className="mt-3" /> : null}
        {sent ? (
          <Banner variant="success" className="mt-3" data-testid="org-signup-sent">
            {t("status.verificationSent")}
          </Banner>
        ) : (
          <>
            {emailInUse ? (
              <Banner variant="error" className="mt-3" data-testid="org-signup-email-in-use">
                {t("orgSignup.emailInUse")}
              </Banner>
            ) : null}
            {error !== null ? (
              <Banner variant="error" className="mt-3" data-testid="org-signup-error">
                {error}
              </Banner>
            ) : null}
            <Form
              method="post"
              className="mt-4 flex flex-col gap-3"
              noValidate
              onSubmit={refuseEmpty}
            >
              <FormErrorSummary items={summary.items} testId="org-signup-error-summary" />
              <Field
                label={labels.companyName}
                required
                error={companyError}
                errorTestId="org-signup-company-error"
              >
                <Input
                  ref={companyRef}
                  type="text"
                  name="companyName"
                  data-testid={testIds.companyName}
                  onChange={() => setCompanyError(null)}
                />
              </Field>
              <Field
                label={labels.founderName}
                required
                error={founderError}
                errorTestId="org-signup-founder-error"
              >
                <Input
                  ref={founderRef}
                  type="text"
                  name="founderName"
                  data-testid={testIds.founderName}
                  onChange={() => setFounderError(null)}
                />
              </Field>
              <Field
                label={labels.email}
                required
                error={emailError}
                errorTestId="org-signup-email-error"
              >
                <Input
                  ref={emailRef}
                  type="email"
                  name="email"
                  autoComplete="email"
                  data-testid={testIds.email}
                  onChange={() => setEmailError(null)}
                />
              </Field>
              <div>
                <Button
                  type="submit"
                  variant="solid"
                  className="w-full"
                  busy={navigation.formData !== undefined}
                  disabled={busy}
                  data-testid="org-signup-submit"
                >
                  {t("orgSignup.submit")}
                </Button>
              </div>
            </Form>
          </>
        )}
        <p className="mt-4 flex flex-col gap-1 text-sub">
          <Link
            to="/org/signin"
            className={STANDALONE_LINK_CLASSES}
            data-testid="org-signup-to-signin"
          >
            {t("orgSignup.toSignin")}
          </Link>
        </p>
      </Card>
    </EntranceFrame>
  );
}

/** A send cut off before the server's verdict stays in the face (D-248). */
export async function clientAction({ serverAction }: Route.ClientActionArgs) {
  return guardTransport(serverAction);
}
