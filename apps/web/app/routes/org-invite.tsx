import { authEntryPoint } from "@matchwire/edition";
import { FragmentPoint } from "../components/fragment-point";
import { automaticSignIn } from "../auth/auth-attempt.server";
import { getDb, peekStaffInvitation } from "@matchwire/db";
import { type FormEvent, useRef } from "react";
import { useTranslation } from "react-i18next";
import { data, Form, Link, redirect, useNavigation } from "react-router";
import { acceptInvitation, signInStaffWithPasswordJustSet } from "../auth/staff-actions.server";
import { EntranceFrame } from "../components/auth/entrance";
import { orgRoleLabels } from "../components/org-labels";
import { Banner } from "../components/ui/banner";
import { Button } from "../components/ui/button";
import { Card, CardTitle } from "../components/ui/card";
import { STANDALONE_LINK_CLASSES } from "../components/ui/cn";
import { Field } from "../components/ui/field";
import { Input } from "../components/ui/input";
import { useFieldRefusal } from "../components/ui/use-field-refusal";
import { getInstance } from "../i18n/i18next.server";
import { STAFF_HOME_HREF } from "../lib/staff-home";
import { useLastVerdict, useSendFailed } from "../lib/use-send-failed";
import { guardTransport } from "../lib/transport-failure";
import type { Route } from "./+types/org-invite";
import { SendFailedBanner } from "../components/ui/send-failed-banner";

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: loaderData?.metaTitle ?? "matchwire" }];
}

/**
 * Invitation acceptance is the staff realm's only entrance, and it wears the
 * same shape as the signup completion step (D-213, D-214): GET is IDEMPOTENT — it
 * only peeks (a mail scanner's prefetch consumes nothing) and shows the seat
 * the token opens (organization, role, invited address) above the name and
 * password fields; a token the peek cannot resolve renders ONE stable
 * refusal with the next step and a neutral sign-in link, never a form and
 * never a reason — an invitation URL is an unauthenticated surface, so the
 * page is not an existence oracle over emails or invitation state. The POST
 * validates again (the peek and the acceptance share one predicate, and a
 * token consumed between the GET and the POST meets the same refusal above
 * the form), consumes the token, then signs the new account in through the
 * official password path and lands on the staff home, whose gates choose the
 * consent face, the setup step or the first-run page. Creation asks for no
 * legal consent and writes no ledger row (ADR-0201). An empty name, an empty
 * password or one under eight characters is the FIELD's refusal (D-216): the
 * browser's bubble never speaks, the client puts the catalog's sentence under
 * the field, and the action binds the same sentences with `field`.
 * This is an authentication utility page; every string uses the `auth` catalog.
 */
/**
 * The token the request carries: the query form `/org/invite?token=` is the
 * URL the invitation mail and the row's copy build (D-232). A request
 * carrying none peeks nothing and meets the one stable refusal (D-213).
 */
function tokenOf(request: Request): string {
  return new URL(request.url).searchParams.get("token") ?? "";
}

export async function loader({ request, context }: Route.LoaderArgs) {
  const { t } = getInstance(context);
  const token = tokenOf(request);
  const invitation = token === "" ? null : await peekStaffInvitation(getDb(), { token });
  return {
    invitation,
    metaTitle:
      invitation === null ? t("auth:invitation.invalidMetaTitle") : t("auth:invitation.metaTitle"),
  };
}

/** The password floor the auth layer enforces, refused here first so the field says so. */
const PASSWORD_MIN_LENGTH = 8;

export async function action({ request, context }: Route.ActionArgs) {
  const { t } = getInstance(context);
  const form = await request.formData();
  const name = String(form.get("name") ?? "").trim();
  const password = String(form.get("password") ?? "");
  if (name === "") {
    return data({ error: t("auth:errors.nameRequired"), field: "name" as const }, { status: 400 });
  }
  if (password === "") {
    return data(
      { error: t("auth:errors.passwordRequired"), field: "password" as const },
      { status: 400 },
    );
  }
  if (password.length < PASSWORD_MIN_LENGTH) {
    return data(
      { error: t("auth:errors.passwordTooShort"), field: "password" as const },
      { status: 400 },
    );
  }
  const result = await acceptInvitation(request, {
    token: tokenOf(request),
    name,
    password,
  });
  if (!result.ok) return data({ error: result.error }, { status: result.status });
  // The account IS issued. The ordinary sign-in failing here (or asking for a
  // TOTP step) sends the person to the sign-in page, whose banner says so.
  const signedIn = await automaticSignIn(() =>
    signInStaffWithPasswordJustSet(request, { email: result.email, password }),
  );
  if (!signedIn.ok || signedIn.twoFactorPending) return redirect("/org/signin?accepted=1");
  return redirect(STAFF_HOME_HREF, { headers: signedIn.headers });
}

export default function OrgInvite({ loaderData, actionData: answer }: Route.ComponentProps) {
  const { t } = useTranslation("auth");
  const navigation = useNavigation();
  const busy = navigation.state !== "idle";
  // An acceptance cut off before the verdict keeps the typed name and
  // password; the button is the retry (D-248).
  const sendFailed = useSendFailed(answer);
  const actionData = useLastVerdict(answer);
  const fieldError =
    actionData !== undefined && "field" in actionData && actionData.field !== undefined
      ? actionData
      : null;
  const [nameError, setNameError] = useFieldRefusal(
    fieldError?.field === "name" ? fieldError.error : null,
    actionData,
  );
  const [passwordError, setPasswordError] = useFieldRefusal(
    fieldError?.field === "password" ? fieldError.error : null,
    actionData,
  );
  const nameRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const refuseEmpty = (event: FormEvent<HTMLFormElement>) => {
    if ((nameRef.current?.value.trim() ?? "") === "") {
      event.preventDefault();
      setNameError(t("errors.nameRequired"));
      nameRef.current?.focus();
      return;
    }
    if ((passwordRef.current?.value ?? "") === "") {
      event.preventDefault();
      setPasswordError(t("errors.passwordRequired"));
      passwordRef.current?.focus();
    }
  };
  if (loaderData.invitation === null) {
    return (
      <EntranceFrame>
        <Card padding="lg" className="w-full">
          <CardTitle as="h1">{t("invitation.invalidTitle")}</CardTitle>
          <Banner variant="error" className="mt-3" data-testid="org-invite-invalid">
            {t("invitation.invalid")}
          </Banner>
          <p className="mt-4 flex flex-col gap-1 text-sub">
            <Link
              to="/org/signin"
              className={STANDALONE_LINK_CLASSES}
              data-testid="org-invite-to-signin"
            >
              {t("invitation.toSignin")}
            </Link>
          </p>
        </Card>
      </EntranceFrame>
    );
  }
  const { organizationName, role, email } = loaderData.invitation;
  return (
    <EntranceFrame>
      <FragmentPoint point={authEntryPoint} />
      <Card padding="lg" className="w-full">
        <CardTitle as="h1">{t("invitation.title")}</CardTitle>
        <dl className="mt-3 flex flex-col gap-1 text-sub">
          <div className="flex gap-2">
            <dt className="text-fg-muted">{t("invitation.fieldOrganization")}</dt>
            <dd data-testid="org-invite-context-org">{organizationName}</dd>
          </div>
          <div className="flex gap-2">
            <dt className="text-fg-muted">{t("invitation.fieldRole")}</dt>
            <dd data-testid="org-invite-context-role">{orgRoleLabels(t)[role]}</dd>
          </div>
          <div className="flex gap-2">
            <dt className="text-fg-muted">{t("field.email")}</dt>
            <dd data-testid="org-invite-context-email">{email}</dd>
          </div>
        </dl>
        {actionData?.error !== undefined && fieldError === null ? (
          <Banner variant="error" className="mt-3" data-testid="org-invite-error">
            {actionData.error}
          </Banner>
        ) : null}
        {sendFailed !== null ? <SendFailedBanner className="mt-3" /> : null}
        <Form method="post" className="mt-4 flex flex-col gap-3" noValidate onSubmit={refuseEmpty}>
          <Field
            label={t("field.name")}
            required
            error={nameError}
            errorTestId="org-invite-name-error"
          >
            <Input
              ref={nameRef}
              type="text"
              name="name"
              data-testid="org-invite-name"
              onChange={() => setNameError(null)}
            />
          </Field>
          <Field
            label={t("field.password")}
            hint={t("field.passwordHint")}
            required
            error={passwordError}
            errorTestId="org-invite-password-error"
          >
            <Input
              ref={passwordRef}
              type="password"
              name="password"
              minLength={PASSWORD_MIN_LENGTH}
              autoComplete="new-password"
              data-testid="org-invite-password"
              onChange={() => setPasswordError(null)}
            />
          </Field>
          <div>
            <Button
              type="submit"
              variant="solid"
              className="w-full"
              busy={navigation.formData !== undefined}
              disabled={busy}
              data-testid="org-invite-submit"
            >
              {t("invitation.accept")}
            </Button>
          </div>
        </Form>
      </Card>
    </EntranceFrame>
  );
}

/** A send cut off before the server's verdict stays in the face (D-248). */
export async function clientAction({ serverAction }: Route.ClientActionArgs) {
  return guardTransport(serverAction);
}
