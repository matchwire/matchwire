import { type FormEvent, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useFetcher } from "react-router";
import type { PhoneView } from "../../phone.server";
import { entryFormFrame, returnToEntryFormDoor } from "../entry-form-door";
import {
  endPressedHandWatch,
  LIST_FRAME_PROPS,
  watchHandPressedInSection,
} from "../ui/answer-leave-focus";
import { Banner } from "../ui/banner";
import { Button } from "../ui/button";
import { Confirm } from "../ui/confirm";
import { Field } from "../ui/field";
import { Input } from "../ui/input";
import { OTP_LENGTH, OtpInput } from "../ui/otp-input";
import { Select } from "../ui/select";
import { useFieldRefusal } from "../ui/use-field-refusal";
import { SETTINGS_READ_KEY_PREFIX } from "./settings-modal-shell";

/**
 * The account tab's phone row: one row-item whose meaning moves
 * by swapping verbs and stages, never by stacking chips (D-027). The stage
 * is derived from the SERVER state — an in-flight verification renders the
 * code stage on any load — with one client-only excursion: Change turns the
 * registered row into the input stage in place (D-015), so two numbers are
 * never shown side by side. Of the hands that send, only the pressed one
 * spins and keeps the focus (§8); when its answer swaps the stage it stood
 * on, the row itself — a frame named phone number — takes the focus (§12). The purpose lane is fixed here (contact,
 * D-012); the auth-only face offers exactly one verb (D-014). Deletion is
 * the armed-confirm anatomy the account-deletion row uses (`Confirm`); with
 * two-factor on, a password holder confirms it with the current password,
 * typed in the armed face (D-015).
 */

export interface PhoneSettingsData extends PhoneView {
  /** True draws the password field in the delete confirm (D-015). */
  deleteAsksPassword: boolean;
}

const REGIONAL_INDICATOR_A_CODE_POINT = 0x1f1e6;
const LATIN_CAPITAL_A_CHAR_CODE = 65;
const SECOND_MS = 1000;

/** Regional-indicator flag for an ISO alpha-2 code (pure codepoint math). */
export function flagOf(alpha2: string): string {
  return String.fromCodePoint(
    ...[...alpha2].map(
      (ch) => REGIONAL_INDICATOR_A_CODE_POINT + ch.charCodeAt(0) - LATIN_CAPITAL_A_CHAR_CODE,
    ),
  );
}

import { displayPhone } from "../../lib/display-phone";
import { SendFailedBanner } from "../ui/send-failed-banner";
import { isTransportFailed } from "../../lib/transport-failure";
export { displayPhone };

/** `9:58` — minutes unpadded, seconds padded (the mock's format). */
export function formatRemaining(msLeft: number): string {
  const sLeft = Math.max(0, Math.ceil(msLeft / SECOND_MS));
  return `${Math.floor(sLeft / 60)}:${String(sLeft % 60).padStart(2, "0")}`;
}

function Countdown({ expiresAt }: { expiresAt: string }) {
  const { t } = useTranslation("settings");
  const deadline = new Date(expiresAt).getTime();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const interval = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(interval);
  }, []);
  return (
    <span className="text-fg-muted text-meta" data-testid="phone-code-remaining">
      {t("phone.remaining", { time: formatRemaining(deadline - now) })}
    </span>
  );
}

export function PhoneSettings({ data, action }: { data: PhoneSettingsData; action: string }) {
  const { t } = useTranslation("settings");
  const { t: tAuth } = useTranslation("auth");
  const fetcher = useFetcher<{ ok?: true; error?: string; field?: "password" }>();
  // The tab's keyed read fetcher (`useSettingsRead`): a successful write
  // re-loads it so the row's stage follows the server state.
  const readFetcher = useFetcher({ key: `${SETTINGS_READ_KEY_PREFIX}${action}` });
  const [changing, setChanging] = useState(false);
  const [code, setCode] = useState("");
  const handled = useRef<unknown>(undefined);
  // The delete confirm's password (D-015): drawn when the read asks for it,
  // or when an answer refused the password of a face drawn without it (two-
  // factor turned on in the meantime), until the confirm is cancelled or a
  // write goes through.
  const [askedByAnswer, setAskedByAnswer] = useState(false);
  const passwordAsked = data.deleteAsksPassword || askedByAnswer;
  const passwordRefusal =
    fetcher.data?.field === "password" && fetcher.data.error !== undefined
      ? fetcher.data.error
      : null;
  const [passwordError, setPasswordError] = useFieldRefusal(passwordRefusal, fetcher.data);
  const passwordRef = useRef<HTMLInputElement>(null);
  // The field takes the focus once it is drawn after a refusal under it.
  const focusPasswordOwed = useRef(false);
  useEffect(() => {
    if (!focusPasswordOwed.current || passwordRef.current === null) return;
    focusPasswordOwed.current = false;
    passwordRef.current.focus();
  });

  useEffect(() => {
    if (fetcher.state !== "idle" || fetcher.data === undefined || handled.current === fetcher.data)
      return;
    handled.current = fetcher.data;
    // A write that went through re-reads the row, and so does a refusal of
    // the password sent from a face drawn without the field.
    let reread = fetcher.data.ok === true;
    if (fetcher.data.ok === true) {
      setChanging(false);
      setCode("");
      // A delete that went through spends the field an answer drew.
      setAskedByAnswer(false);
    } else if (fetcher.data.field === "password") {
      if (passwordRef.current !== null) {
        passwordRef.current.focus();
      } else {
        // Drawn without the field: draw it, focus it once drawn, and re-read
        // so the question names the consequence two-factor now has.
        focusPasswordOwed.current = true;
        setAskedByAnswer(true);
        reread = true;
      }
    }
    if (reread) readFetcher.load(action);
  }, [fetcher.state, fetcher.data, readFetcher, action]);

  /**
   * The client's own empty check before the send (D-216, D-226): an empty
   * password gets the catalog's sentence under the field and keeps the focus.
   */
  const refuseEmptyPassword = (event: FormEvent<HTMLFormElement>) => {
    if (!passwordAsked || (passwordRef.current?.value ?? "") !== "") return;
    event.preventDefault();
    setPasswordError(tAuth("errors.passwordRequired"));
    passwordRef.current?.focus();
  };

  // The hands that send by a press start the watch the form's submit starts.
  const submit = (fields: Record<string, string>) => {
    watchHandPressedInSection();
    const form = new FormData();
    for (const [key, value] of Object.entries(fields)) form.set(key, value);
    fetcher.submit(form, { method: "post", action });
  };

  const busy = fetcher.state !== "idle";
  // Every hand that sends waits out a send; the one whose `_action` is in
  // flight is the pressed one.
  const sendingHand = (sent: string) => ({
    busy: busy && fetcher.formData?.get("_action") === sent,
    disabled: busy,
  });
  // A refusal bound to the password field is said under it, not in the band.
  const error = passwordRefusal === null ? fetcher.data?.error : undefined;
  const stage =
    data.pending !== null
      ? "code"
      : changing || data.phone === null
        ? "input"
        : data.contactUse
          ? "registered"
          : "auth-only";

  const sharingNote = () => {
    if (stage === "auth-only") return t("phone.promoteSharing");
    if (data.phone !== null && data.contactUse) return t("phone.replaceSharing");
    // A code resumed here may come from SMS setup. The pending request
    // does not tell this view whether the number is also for contact.
    return stage === "code" ? t("phone.smsSharing") : t("phone.registerSharing");
  };

  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset draws a border and wants a legend; this is a frame around the row
    <div
      {...LIST_FRAME_PROPS}
      role="group"
      aria-label={t("phone.rowLabel")}
      className="space-y-2 outline-none"
      onSubmitCapture={watchHandPressedInSection}
      data-testid="phone-settings"
    >
      {error === undefined ? null : (
        <Banner variant="error" data-testid="phone-error">
          {error}
        </Banner>
      )}
      {isTransportFailed(fetcher.data) ? <SendFailedBanner failed={fetcher.data} /> : null}

      {stage === "registered" ? null : (
        <p className="text-fg-muted text-meta" id="phone-sharing">
          {sharingNote()}
        </p>
      )}
      {stage === "input" ? (
        <div
          // Change opened this form in place of its door, and its first field
          // takes the focus (§12). The same stage drawn from the start, for a
          // person with no number yet, was opened by nobody and takes none.
          ref={changing ? entryFormFrame : undefined}
          className="flex flex-col gap-2.5"
          data-testid="phone-input-stage"
        >
          <span className="block font-semibold text-body text-fg">{t("phone.rowLabel")}</span>
          <fetcher.Form
            method="post"
            action={action}
            className="flex flex-1 flex-wrap items-center gap-2"
          >
            <input type="hidden" name="_action" value="phone-start" />
            <label className="max-w-full" htmlFor="phone-country-select">
              <span className="sr-only">{t("phone.countryCodeLabel")}</span>
              <Select
                id="phone-country-select"
                name="countryCode"
                variant="compact"
                rowHeight="body"
                data-testid="phone-country"
              >
                {data.allowedCountries.map((country) => (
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
              aria-describedby="phone-sharing"
              data-testid="phone-number-input"
            />
            <span className="ml-auto flex gap-2">
              <Button
                size="control"
                type="submit"
                variant="solid"
                {...sendingHand("phone-start")}
                data-testid="phone-send-code"
              >
                {t("phone.sendCode")}
              </Button>
              {changing ? (
                <Button
                  size="control"
                  variant="outline"
                  onClick={() => {
                    endPressedHandWatch();
                    setChanging(false);
                    returnToEntryFormDoor(["phone-change"]);
                  }}
                >
                  {t("phone.cancel")}
                </Button>
              ) : null}
            </span>
          </fetcher.Form>
        </div>
      ) : null}

      {stage === "code" && data.pending !== null ? (
        <div className="flex flex-col gap-2.5" data-testid="phone-code-stage">
          <span className="flex flex-wrap items-center gap-2">
            <span className="text-fg-muted text-meta" data-testid="phone-code-sent-to">
              {t("phone.codeSentTo", {
                phone: displayPhone(data.pending.phone, data.allowedCountries),
              })}
            </span>
            <Button
              variant="outline"
              size="sm"
              className="ml-auto"
              {...sendingHand("phone-resend")}
              onClick={() => submit({ _action: "phone-resend" })}
              data-testid="phone-resend"
            >
              {t("phone.resend")}
            </Button>
          </span>
          <span className="block font-semibold text-body text-fg">{t("phone.codeLabel")}</span>
          <span className="flex flex-1 flex-wrap items-center gap-2.5">
            <OtpInput
              value={code}
              onChange={setCode}
              boxLabel={(n) => t("phone.codeBoxLabel", { n })}
              disabled={busy}
              data-testid="phone-code-input"
            />
            <Countdown expiresAt={data.pending.expiresAt} />
            <span className="ml-auto flex gap-2">
              <Button
                size="control"
                variant="solid"
                busy={sendingHand("phone-verify").busy}
                disabled={busy || code.length !== OTP_LENGTH}
                onClick={() => submit({ _action: "phone-verify", code })}
                aria-describedby="phone-sharing"
                data-testid="phone-code-submit"
              >
                {data.phone !== null ? t("phone.changeSubmit") : t("phone.registerSubmit")}
              </Button>
              <Button
                size="control"
                variant="outline"
                {...sendingHand("phone-cancel")}
                onClick={() => submit({ _action: "phone-cancel" })}
                data-testid="phone-code-cancel"
              >
                {t("phone.cancel")}
              </Button>
            </span>
          </span>
        </div>
      ) : null}

      {stage === "registered" || stage === "auth-only" ? (
        <div
          className="flex flex-wrap items-center gap-x-4 gap-y-2"
          data-testid="phone-registered-row"
        >
          <span className="min-w-48 flex-1">
            <span className="block font-semibold text-body text-fg">{t("phone.rowLabel")}</span>
            <span className="block text-fg-muted text-meta" data-testid="phone-value">
              {data.phone === null ? null : displayPhone(data.phone, data.allowedCountries)}
            </span>
          </span>
          {stage === "registered" ? (
            <>
              <Button
                variant="outline"
                onClick={() => {
                  endPressedHandWatch();
                  setChanging(true);
                }}
                data-testid="phone-change"
              >
                {t("phone.changeVerb")}
              </Button>
              <Confirm
                variant="danger"
                onCancel={() => {
                  setPasswordError(null);
                  setAskedByAnswer(false);
                }}
                trigger={
                  <Button variant="outline" data-testid="phone-delete-start">
                    {t("phone.deleteVerb")}
                  </Button>
                }
                question={
                  // With SMS 2FA on, the number IS the second factor's
                  // channel — the armed copy names the consequence (D-015).
                  data.twoFactorEnabled
                    ? t("phone.deleteConfirmTwoFactor")
                    : t("phone.deleteConfirm")
                }
              >
                {/* `contents`: the field takes the armed face's whole row, and
                    the hand sits beside the cancel as before. */}
                <fetcher.Form
                  method="post"
                  action={action}
                  className="contents"
                  noValidate
                  onSubmit={refuseEmptyPassword}
                >
                  <input type="hidden" name="_action" value="phone-delete" />
                  {passwordAsked ? (
                    <Field
                      className="basis-full"
                      label={tAuth("field.password")}
                      required
                      error={passwordError}
                      errorTestId="phone-delete-password-error"
                    >
                      <Input
                        ref={passwordRef}
                        type="password"
                        name="password"
                        autoComplete="current-password"
                        data-testid="phone-delete-password"
                        onChange={() => setPasswordError(null)}
                      />
                    </Field>
                  ) : null}
                  <Button
                    type="submit"
                    variant="danger"
                    {...sendingHand("phone-delete")}
                    data-testid="phone-delete-confirm"
                  >
                    {t("phone.deleteConfirmAction")}
                  </Button>
                </fetcher.Form>
              </Confirm>
            </>
          ) : (
            // The auth-only face: one verb, no change/delete (D-014) — this
            // number was entered for authentication, not as a contact.
            <Button
              variant="solid"
              {...sendingHand("phone-register-contact")}
              onClick={() => submit({ _action: "phone-register-contact" })}
              aria-describedby="phone-sharing"
              data-testid="phone-register-contact"
            >
              {t("phone.registerContact")}
            </Button>
          )}
        </div>
      ) : null}
    </div>
  );
}
