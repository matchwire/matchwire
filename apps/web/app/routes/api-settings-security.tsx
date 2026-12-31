import { data } from "react-router";
import {
  activateCandidateSmsTwoFactor,
  activateCandidateSmsTwoFactorWithNewNumber,
  disableCandidateTwoFactor,
  changeCandidatePassword,
  candidatePasskeyRegistration,
  confirmCandidatePasskeyPassword,
  deleteCandidatePasskey,
  candidateTwoFactorStartAsksPassword,
  getCandidateSmsEnrollment,
  hasCandidateCredential,
  isCandidateTwoFactorEnabled,
  listCandidatePasskeys,
  resendCandidateSmsEnrollPhone,
  sendCandidateSmsEnrollCode,
  startCandidateSmsEnrollPhone,
  startCandidateSmsTwoFactor,
} from "../auth/candidate-actions.server";
import { joinedOtpCode } from "../components/ui/otp-input";
import { getInstance } from "../i18n/i18next.server";
import { deletePhoneForPerson, loadPhoneView, phoneErrorStatus } from "../phone.server";
import { guardRead, guardTransport } from "../lib/transport-failure";
import { requireCandidateSession } from "../session.server";
import type { Route } from "./+types/api-settings-security";

/**
 * The settings modal's security tab: read = credential presence (an account
 * with no password, signed up through an emailed link or a social sign-in,
 * renders an explanation instead of the password form), whether the
 * two-factor start asks for the password (docs/decisions/0273), the
 * two-factor state, the SMS ground it stands on (allowed
 * countries, the registered number, a server-derived enrollment resume),
 * registered passkeys, and how adding one stands for this session
 * (docs/decisions/0273: let through, ask for the password, or ask the person
 * to sign in again); write = the candidate password change, the
 * SMS-2FA/passkey verbs, and the passkey section's password, which an
 * accepted send turns into a recent verification. Backup codes ride the ACTIVATION response, not
 * enrollment. Password change, 2FA activation, and 2FA disable
 * all ROTATE the current session, so the returned headers MUST reach the
 * browser — `data(..., { headers })` carries the new cookie through the
 * fetcher response. `password` stays optional on the 2FA verbs: the start
 * asks it only of a password holder not verified a moment ago, and answers
 * an empty one with a refusal bound to the start's password field; disable
 * asks it of every password holder (`allowPasswordless`). The
 * enrollment code rides one of two lanes, disambiguated by the phone state: an active phone-verification request = the input lane's ONE code;
 * otherwise the registered number's liveness code (D-018). The steps after
 * the start answer only the session that passed it (candidate-actions owns
 * the check); a refused step answers with the start face's stage, so the tab
 * leaves the input stage. No default export: this is wire, never a rendered
 * page.
 */
export async function loader({ request }: Route.LoaderArgs) {
  const session = await requireCandidateSession(request);
  const phoneView = await loadPhoneView(session.personId);
  return {
    hasCredential: await hasCandidateCredential(session.personId),
    twoFactorStartAsksPassword: await candidateTwoFactorStartAsksPassword(request),
    twoFactorEnabled: await isCandidateTwoFactorEnabled(session.personId),
    passkeys: await listCandidatePasskeys(session.personId),
    passkeyRegistration: await candidatePasskeyRegistration(request, session.personId),
    sms: {
      configured: phoneView.smsConfigured,
      allowedCountries: phoneView.allowedCountries,
      phone: phoneView.phone,
      enrollment: phoneView.smsConfigured
        ? await getCandidateSmsEnrollment(request, {
            personId: session.personId,
            phone: phoneView.phone,
            pending: phoneView.pending,
          })
        : null,
    },
  };
}

export async function action({ request, context }: Route.ActionArgs) {
  const session = await requireCandidateSession(request);
  const { t } = getInstance(context);
  const form = await request.formData();
  const intent = String(form.get("intent") ?? "");
  const optionalPassword = () => {
    const password = String(form.get("password") ?? "");
    return password === "" ? {} : { password };
  };

  if (intent === "change-password") {
    // An empty field is that field's own refusal (D-216 (g)), named in form
    // order; the helper's all-fields sentence stays its floor for other callers.
    const fields = {
      currentPassword: String(form.get("currentPassword") ?? ""),
      newPassword: String(form.get("newPassword") ?? ""),
    };
    const empty = (["currentPassword", "newPassword"] as const).find((f) => fields[f] === "");
    if (empty !== undefined) {
      return data({ error: t("auth:errors.passwordRequired"), field: empty }, { status: 400 });
    }
    const result = await changeCandidatePassword(request, fields);
    if (!result.ok) {
      return data({ error: result.error }, { status: result.status });
    }
    // The session was ROTATED (revokeOtherSessions): hand the new cookie over.
    return data({ passwordChanged: true as const }, { headers: result.headers });
  }

  if (intent === "start-2fa") {
    const view = await loadPhoneView(session.personId);
    if (!view.smsConfigured) {
      // R11: with no SMS tap the start face is not even rendered — a raw
      // POST gets the same honest refusal instead of a stranded enrollment.
      return data({ error: t("auth:twoFactorSms.error.sms_unconfigured") }, { status: 400 });
    }
    const result = await startCandidateSmsTwoFactor(request, {
      ...optionalPassword(),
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
    if (!result.ok && "twoFactorStage" in result) return refused(result);
    if (!result.ok) {
      return data(
        { error: t(`settings:phone.error.${result.error}`) },
        { status: phoneErrorStatus(result.error) },
      );
    }
    const view = await loadPhoneView(session.personId);
    if (view.pending === null) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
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
    // The six boxes each send their own `code`, read joined.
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
    // The session was ROTATED: hand the new cookie to the browser.
    return data(
      { activated: true as const, backupCodes: result.backupCodes },
      { headers: result.headers },
    );
  }

  if (intent === "disable-2fa") {
    const result = await disableCandidateTwoFactor(request, optionalPassword());
    if (!result.ok) return data({ error: result.error }, { status: result.status });
    // An AUTH-ONLY number (born with the switch off, D-012/D-014) exists
    // solely as this factor's channel and its row carries no delete verb —
    // leaving it behind would strand a number with no exit. A contact-use
    // number stays: it has its own life on the account tab.
    const view = await loadPhoneView(session.personId);
    if (view.phone !== null && !view.contactUse) {
      await deletePhoneForPerson(session.personId);
    }
    return data({ disabled: true as const }, { headers: result.headers });
  }

  if (intent === "confirm-passkey-password") {
    const result = await confirmCandidatePasskeyPassword(request, {
      password: String(form.get("password") ?? ""),
      personId: session.personId,
    });
    if (!result.ok) {
      return data(
        result.field === undefined
          ? { error: result.error }
          : { error: result.error, field: result.field },
        { status: result.status },
      );
    }
    return data({ passkeyPasswordAccepted: true as const });
  }

  if (intent === "delete-passkey") {
    const id = String(form.get("id") ?? "");
    if (id === "") return data({ error: t("auth:errors.passkeyDeleteFailed") }, { status: 400 });
    const result = await deleteCandidatePasskey(request, { id });
    if (!result.ok) return data({ error: result.error }, { status: result.status });
    return data({ passkeyDeleted: true as const });
  }

  return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
}

/**
 * A refused two-factor verb: its sentence, and the start face's stage when
 * the session has not passed the start.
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

/** A read cut off before the server's answer stays in the tab that reads it (D-295). */
export async function clientLoader({ serverLoader }: Route.ClientLoaderArgs) {
  return guardRead(serverLoader);
}

/** A send cut off before the server's verdict stays in the tab (D-248). */
export async function clientAction({ serverAction }: Route.ClientActionArgs) {
  return guardTransport(serverAction);
}
