import { useEffect, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { Form } from "react-router";
import { displayPhone, flagOf, formatRemaining } from "../settings/phone-settings";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { OTP_LENGTH, OtpInput } from "../ui/otp-input";
import { Select } from "../ui/select";
import { Switch } from "../ui/switch";

/**
 * Share enrollment steps across onboarding and security settings so both flows verify the
 * same phone before activation.
 */

export interface SmsAllowedCountry {
  alpha2: string;
  callingCode: string;
}

const subscribeNothing = () => () => {};

/**
 * Whether the page runs script: false in the server's drawing and through
 * hydration, true from then on — on the first render of a stage mounted
 * after hydration too, so its activate hand never shows pressable for a frame
 * (`useSyncExternalStore`'s client-only-value pattern).
 */
function useScripted(): boolean {
  return useSyncExternalStore(
    subscribeNothing,
    () => true,
    () => false,
  );
}

/** The code stage's remaining-time readout (D-024; masked in VRT — ADR-0194). */
function SmsEnrollmentCountdown({ expiresAt, testId }: { expiresAt: string; testId: string }) {
  const { t } = useTranslation("settings");
  const deadline = new Date(expiresAt).getTime();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const interval = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(interval);
  }, []);
  return (
    <span className="text-fg-muted text-meta" data-testid={testId}>
      {t("phone.remaining", { time: formatRemaining(deadline - now) })}
    </span>
  );
}

/**
 * The number-entry stage: a self-submitting form (`intent=start-2fa-phone`)
 * whose contact-use switch is a field of the form, `contactUse=on` while on
 * (D-012 — the entry lane declares the purpose; default ON is the host's
 * state). It flips without JavaScript too.
 */
export function SmsEnrollmentInputStage({
  allowedCountries,
  busy,
  sending,
  contactUse,
  onContactUseChange,
  FormComponent = Form,
  action,
  testIdPrefix,
}: {
  allowedCountries: readonly SmsAllowedCountry[];
  busy: boolean;
  /** The number's own send (`start-2fa-phone`) is in flight. */
  sending: boolean;
  contactUse: boolean;
  onContactUseChange: (contactUse: boolean) => void;
  /** A fetcher's `Form` for overlay hosts; defaults to the navigating Form. */
  FormComponent?: typeof Form;
  action?: string;
  testIdPrefix: string;
}) {
  const { t } = useTranslation("settings");
  return (
    <FormComponent
      method="post"
      action={action}
      className="flex flex-col gap-2.5"
      data-testid={`${testIdPrefix}-input-stage`}
    >
      <input type="hidden" name="intent" value="start-2fa-phone" />
      <span className="block font-semibold text-body text-fg">{t("phone.rowLabel")}</span>
      <p id={`${testIdPrefix}-sharing`} className="text-fg-muted text-meta">
        {t("phone.smsSharing")}
      </p>
      <span className="flex flex-1 flex-wrap items-center gap-2">
        <label className="max-w-full" htmlFor={`${testIdPrefix}-country-select`}>
          <span className="sr-only">{t("phone.countryCodeLabel")}</span>
          <Select
            id={`${testIdPrefix}-country-select`}
            name="countryCode"
            variant="compact"
            rowHeight="body"
            data-testid={`${testIdPrefix}-country`}
          >
            {allowedCountries.map((country) => (
              <option key={country.alpha2} value={country.callingCode}>
                {`${flagOf(country.alpha2)} +${country.callingCode}`}
              </option>
            ))}
          </Select>
        </label>
        <Input
          type="tel"
          name="phoneNumber"
          required
          autoComplete="tel-national"
          placeholder={t("phone.numberPlaceholder")}
          className="w-44"
          data-testid={`${testIdPrefix}-number-input`}
        />
        <span className="ml-auto">
          <Button
            size="control"
            type="submit"
            variant="solid"
            busy={sending}
            disabled={busy}
            data-testid={`${testIdPrefix}-send-code`}
          >
            {t("phone.sendCode")}
          </Button>
        </span>
      </span>
      {/* The entry lane declares the purpose (D-012): default ON;
          OFF births the number auth-only (D-014). */}
      <span className="flex items-center gap-2">
        <Switch
          name="contactUse"
          checked={contactUse}
          disabled={busy}
          onCheckedChange={onContactUseChange}
          aria-label={t("phone.contactUseSwitch")}
          aria-describedby={`${testIdPrefix}-sharing`}
          data-testid={`${testIdPrefix}-contact-use`}
        />
        <span className="text-body">{t("phone.contactUseSwitch")}</span>
      </span>
    </FormComponent>
  );
}

/** The code stage's sending hand, read from the `intent` a host's send carries. */
export function smsCodeHandSending(intent: string | null): "resend" | "activate" | null {
  if (intent === "resend-2fa-code") return "resend";
  return intent === "activate-2fa" ? "activate" : null;
}

/**
 * The open-code-window stage: sent-to line with the resend verb, the
 * six-box code input, remaining time, and the one solid activate verb
 * (D-024/D-025). Each verb is the submit button of its own form on the
 * host's POST rail (`FormComponent`, `action`): resend sends
 * `intent=resend-2fa-code`, and activate sends `intent=activate-2fa` with
 * the six boxes, each under `code`, which the action reads joined. Two forms,
 * so an Enter in a box sends the activation, never the resend.
 *
 * The activate hand waits for six digits only once the page runs script; the
 * server's drawing stays pressable, and a short code sent without script
 * takes the action's own refusal.
 */
export function SmsEnrollmentCodeStage({
  sentTo,
  expiresAt,
  allowedCountries,
  busy,
  sending,
  code,
  onCodeChange,
  FormComponent = Form,
  action,
  testIdPrefix,
}: {
  sentTo: string;
  expiresAt: string;
  allowedCountries: readonly SmsAllowedCountry[];
  busy: boolean;
  /** Which of the stage's two hands is sending, if the send in flight is one of them. */
  sending: "resend" | "activate" | null;
  code: string;
  onCodeChange: (code: string) => void;
  /** A fetcher's `Form` for overlay hosts; defaults to the navigating Form. */
  FormComponent?: typeof Form;
  action?: string;
  testIdPrefix: string;
}) {
  const { t } = useTranslation("settings");
  const { t: tAuth } = useTranslation("auth");
  const scripted = useScripted();
  return (
    <div className="flex flex-col gap-2.5" data-testid={`${testIdPrefix}-code-stage`}>
      <FormComponent method="post" action={action} className="flex flex-wrap items-center gap-2">
        <input type="hidden" name="intent" value="resend-2fa-code" />
        <span className="text-fg-muted text-meta" data-testid={`${testIdPrefix}-sent-to`}>
          {t("phone.codeSentTo", { phone: displayPhone(sentTo, allowedCountries) })}
        </span>
        <Button
          type="submit"
          variant="outline"
          size="sm"
          className="ml-auto"
          busy={sending === "resend"}
          disabled={busy}
          data-testid={`${testIdPrefix}-resend`}
        >
          {t("phone.resend")}
        </Button>
      </FormComponent>
      <FormComponent method="post" action={action} className="flex flex-col gap-2.5">
        <input type="hidden" name="intent" value="activate-2fa" />
        <p id={`${testIdPrefix}-sharing`} className="text-fg-muted text-meta">
          {t("phone.smsSharing")}
        </p>
        <span className="block font-semibold text-body text-fg">{t("phone.codeLabel")}</span>
        <span className="flex flex-1 flex-wrap items-center gap-2.5">
          <OtpInput
            value={code}
            onChange={onCodeChange}
            boxLabel={(n) => t("phone.codeBoxLabel", { n })}
            disabled={busy}
            name="code"
            data-testid={`${testIdPrefix}-code`}
          />
          <SmsEnrollmentCountdown expiresAt={expiresAt} testId={`${testIdPrefix}-code-remaining`} />
          <span className="ml-auto">
            <Button
              type="submit"
              size="control"
              variant="solid"
              busy={sending === "activate"}
              disabled={busy || (scripted && code.length !== OTP_LENGTH)}
              aria-describedby={`${testIdPrefix}-sharing`}
              data-testid={`${testIdPrefix}-activate`}
            >
              {tAuth("security.twoFactorActivate")}
            </Button>
          </span>
        </span>
      </FormComponent>
    </div>
  );
}
