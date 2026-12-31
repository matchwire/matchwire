import { useState } from "react";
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
  completeCandidatePasswordReset,
  peekCandidatePasswordReset,
  requestCandidatePasswordReset,
} from "../auth/candidate-actions.server";
import { isMailerConfigured } from "../auth/mailer.server";
import { sanitizeRealmReturnTo } from "../auth/return-to.server";
import { EntranceFrame, ReturnToInput, withReturnTo } from "../components/auth/entrance";
import { SendCompletion } from "../components/auth/send-completion";
import { Banner } from "../components/ui/banner";
import { Button } from "../components/ui/button";
import { Card, CardTitle } from "../components/ui/card";
import { STANDALONE_LINK_CLASSES } from "../components/ui/cn";
import { Field } from "../components/ui/field";
import { Input } from "../components/ui/input";
import { SendFailedBanner } from "../components/ui/send-failed-banner";
import { getInstance } from "../i18n/i18next.server";
import { CANDIDATE_HOME_HREF } from "../lib/candidate-home";
import { guardTransport } from "../lib/transport-failure";
import { useLastVerdict, useSendFailed } from "../lib/use-send-failed";
import type { Route } from "./+types/reset-password";

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: loaderData?.metaTitle ?? "matchwire" }];
}

/**
 * Offer password reset only when SMTP is configured. The auth endpoints are unavailable
 * otherwise. Keep the sent response independent of account existence.
 */
export async function loader({ request, context }: Route.LoaderArgs) {
  if (!isMailerConfigured()) throw redirect("/signin");
  const { t } = getInstance(context);
  const url = new URL(request.url);
  const token = url.searchParams.get("token");
  // Read only: a scanner's prefetch of the mailed link spends nothing.
  const live = token === null || token === "" ? false : await peekCandidatePasswordReset(token);
  return {
    token: live ? token : null,
    // A dead token meets the same face as the auth library's path-form link
    // GET, which 302s back with `?error=INVALID_TOKEN` for a tampered/expired
    // link. Known code only — the raw value never renders.
    invalidToken:
      url.searchParams.get("error") === "INVALID_TOKEN" ||
      (token !== null && token !== "" && !live),
    metaTitle: t("auth:reset.metaTitle"),
  };
}

export async function action({ request, context }: Route.ActionArgs) {
  if (!isMailerConfigured()) throw redirect("/signin");
  const { t } = getInstance(context);
  const form = await request.formData();
  const intent = String(form.get("intent") ?? "");
  // The hidden carrier is untrusted input; only its sanitized form is used.
  const returnTo = sanitizeRealmReturnTo("candidate", form.get("returnTo"));

  if (intent === "request") {
    const email = String(form.get("email") ?? "").trim();
    if (email === "" || !email.includes("@")) {
      return data({ error: t("auth:errors.invalidInput"), email }, { status: 400 });
    }
    const result = await requestCandidatePasswordReset(
      request,
      { email },
      // The mailed link keeps the deep link: better-auth appends
      // `token`/`error` query-safely onto this landing.
      { redirectTo: withReturnTo("/reset-password", returnTo) },
    );
    if (!result.ok) return data({ error: result.error, email }, { status: result.status });
    // `sentTo` echoes the typed input and nothing else: the response is
    // byte-identical for registered and unregistered addresses (modulo the
    // echo), and JS and no-JS submissions get the same data return — the
    // no-JS document POST re-renders it as the visible sent state.
    return data({ resetRequestSent: true as const, sentTo: email });
  }

  if (intent === "reset") {
    const token = String(form.get("token") ?? "");
    const newPassword = String(form.get("newPassword") ?? "");
    if (token === "" || newPassword === "") {
      return data({ error: t("auth:errors.invalidInput") }, { status: 400 });
    }
    const result = await completeCandidatePasswordReset(request, { newPassword, token });
    if (!result.ok) {
      // A token-caused refusal merges into the re-request state — never a
      // dead password form; other refusals keep the form + error banner.
      if (result.invalidToken) return data({ invalidToken: true as const }, { status: 400 });
      return data({ error: result.error }, { status: result.status });
    }
    // The password IS changed from here on: every landing must read as
    // success, never as a failed change.
    if (!result.signedIn) return redirect(withReturnTo("/signin", returnTo));
    if (result.twoFactorPending) {
      // The pending two_factor cookie rides these headers; /signin's
      // continuation rail renders the TOTP step — mail possession never
      // bypasses the second factor (ADR-0161).
      return redirect(withReturnTo("/signin", returnTo), { headers: result.headers });
    }
    return redirect(returnTo ?? CANDIDATE_HOME_HREF, { headers: result.headers });
  }

  return data({ error: t("auth:errors.invalidInput") }, { status: 400 });
}

export default function ResetPassword({ loaderData, actionData: answer }: Route.ComponentProps) {
  const { t } = useTranslation("auth");
  const [params] = useSearchParams();
  // Raw carriage only — the server sanitizes at every consumption point.
  const returnTo = params.get("returnTo");
  const navigation = useNavigation();
  // The request form rides a keyless fetcher: submitting swaps in the sent
  // state without a navigation, and a resend posts through the same fetcher
  // so latest-wins data keeps sent/error state in one place. Without JS the
  // fetcher form degrades to a document POST and the SSR re-render shows
  // the same sent state via actionData.
  const requestFetcher = useFetcher<typeof action>();
  // A send cut off before the verdict keeps the face it was on — the sent
  // state, the request form with its address — and the pressed button is
  // the retry (D-248). Both carriers post to this route, so the route's
  // `clientAction` answers both: each reads its last verdict.
  const sendFailed = useSendFailed(answer);
  const actionData = useLastVerdict(answer);
  const requestAnswer = useLastVerdict(requestFetcher.data);
  const busy = navigation.state !== "idle" || requestFetcher.state !== "idle";
  // Correct the address by dismissing the sent state in place (the
  // no-JS path is the link's real GET). The dismissed data objects are
  // remembered by reference — a later send produces a fresh object, so the
  // sent state naturally returns without extra bookkeeping.
  const [addressEdit, setAddressEdit] = useState<{
    dismissed: readonly unknown[];
    email: string;
  } | null>(null);
  // Once the fetcher has answered it is authoritative in BOTH directions: a
  // success clears an SSR/document-POST error, and a failure clears an older
  // success or invalid-token landing.
  const authoritative = requestAnswer ?? actionData;
  const activeCarrier =
    authoritative === undefined || addressEdit?.dismissed.includes(authoritative) === true
      ? null
      : authoritative;
  const sent = activeCarrier !== null && "resetRequestSent" in activeCarrier ? activeCarrier : null;
  if (sent !== null && addressEdit !== null) {
    // A newer send superseded the dismissed one: drop the edit so its stale
    // prefill cannot resurface if a later resend fails back to the form.
    setAddressEdit(null);
  }
  // The rejection state joins BOTH refusal paths (Behavior 10/11): the link
  // GET's `?error=INVALID_TOKEN` landing and a refused reset POST render
  // the same explanation + re-request form — a fresh send moves on from it.
  const invalidToken =
    sent === null &&
    (activeCarrier !== null && "invalidToken" in activeCarrier
      ? true
      : requestAnswer === undefined && actionData === undefined && loaderData.invalidToken);
  const requestErrorEmail =
    activeCarrier !== null &&
    "error" in activeCarrier &&
    "email" in activeCarrier &&
    typeof activeCarrier.email === "string"
      ? activeCarrier.email
      : undefined;
  const error =
    activeCarrier !== null && "error" in activeCarrier
      ? activeCarrier.error
      : invalidToken
        ? t("errors.resetInvalidToken")
        : null;
  const showPasswordForm = !invalidToken && sent === null && loaderData.token !== null;
  const showRequestForm = !showPasswordForm && sent === null;

  return (
    <EntranceFrame>
      <Card padding="lg" className="w-full">
        <CardTitle as="h1">{t("reset.title")}</CardTitle>
        {error !== null ? (
          <div className="mt-3 space-y-2">
            <Banner variant="error" data-testid="reset-error">
              {error}
            </Banner>
            {!invalidToken ? (
              <p className="text-sub" data-testid="reset-error-recovery">
                {t("reset.failureRecovery")}{" "}
                <Link
                  to={withReturnTo("/signin", returnTo)}
                  className="text-wire-text underline underline-offset-2"
                >
                  {t("reset.backToSignin")}
                </Link>
              </p>
            ) : null}
          </div>
        ) : null}
        {sendFailed !== null ? <SendFailedBanner className="mt-3" /> : null}
        {sent !== null ? (
          // The sent state REPLACES the request form as independent
          // rendering (the §6.3 send-completion grammar) — the no-JS
          // document POST's SSR re-render shows it without client state.
          <SendCompletion
            className="mt-4"
            sentTo={sent.sentTo}
            note={t("reset.sentNote")}
            fetcher={requestFetcher}
            resendFields={{
              intent: "request",
              email: sent.sentTo,
              // The resent mail's landing keeps the deep link — the resend
              // POST must re-carry it like the first send did.
              ...(returnTo !== null && returnTo !== "" ? { returnTo } : {}),
            }}
            changeAddressHref={withReturnTo("/reset-password", returnTo)}
            onChangeAddress={() =>
              setAddressEdit({ dismissed: [requestAnswer, actionData], email: sent.sentTo })
            }
            disabled={busy}
          />
        ) : null}
        {showPasswordForm && loaderData.token !== null ? (
          <Form method="post" className="mt-4 flex flex-col gap-3">
            <input type="hidden" name="intent" value="reset" />
            <input type="hidden" name="token" value={loaderData.token} />
            <ReturnToInput returnTo={returnTo} />
            <Field label={t("reset.newPassword")} hint={t("field.passwordHint")} required>
              <Input
                type="password"
                name="newPassword"
                required
                minLength={8}
                autoComplete="new-password"
                data-testid="reset-new-password"
              />
            </Field>
            <div>
              <Button
                type="submit"
                variant="solid"
                className="w-full"
                busy={navigation.formData !== undefined}
                disabled={busy}
                data-testid="reset-submit"
              >
                {t("reset.submit")}
              </Button>
            </div>
          </Form>
        ) : null}
        {showRequestForm ? (
          // The sent state replaces this form and takes the focus its hand or
          // its field dropped (`SendCompletion`, §12).
          <requestFetcher.Form method="post" className="mt-4 flex flex-col gap-3">
            <input type="hidden" name="intent" value="request" />
            <ReturnToInput returnTo={returnTo} />
            <Field label={t("field.email")} required>
              <Input
                type="email"
                name="email"
                autoComplete="email"
                required
                defaultValue={addressEdit?.email ?? requestErrorEmail}
                data-testid="reset-email"
              />
            </Field>
            <div>
              <Button
                type="submit"
                variant="solid"
                className="w-full"
                busy={requestFetcher.state !== "idle"}
                disabled={busy}
                data-testid="reset-request-submit"
              >
                {t("reset.request")}
              </Button>
            </div>
          </requestFetcher.Form>
        ) : null}
        {invalidToken ? (
          <p className="mt-4 text-sub">
            <Link
              to={withReturnTo("/signin", returnTo)}
              className={STANDALONE_LINK_CLASSES}
              data-testid="reset-back-to-signin"
            >
              {t("reset.backToSignin")}
            </Link>
          </p>
        ) : null}
      </Card>
    </EntranceFrame>
  );
}

/** A send cut off before the server's verdict stays in the face (D-248). */
export async function clientAction({ serverAction }: Route.ClientActionArgs) {
  return guardTransport(serverAction);
}
