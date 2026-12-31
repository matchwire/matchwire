import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { type Form, useFetcher } from "react-router";
import { candidateAuthClient } from "../../auth/candidate-auth-client";
import {
  type PasskeyRegistration,
  SESSION_NOT_RECENTLY_VERIFIED_CODE,
} from "../../auth/passkey-registration";
import { isTransportFailed } from "../../lib/transport-failure";
import { useLastVerdict } from "../../lib/use-send-failed";
import {
  SmsEnrollmentCodeStage,
  SmsEnrollmentInputStage,
  smsCodeHandSending,
} from "../auth/sms-enrollment";
import { TwoFactorBackupCodes } from "../auth/two-factor-setup";
import {
  isPasswordChangeField,
  PasswordChangeForm,
  type PasswordChangeRefusal,
} from "../password-change-form";
import { LIST_FRAME_PROPS, watchHandPressedInSection } from "../ui/answer-leave-focus";
import { Banner } from "../ui/banner";
import { Button } from "../ui/button";
import { Field } from "../ui/field";
import { Input } from "../ui/input";
import { SendFailedBanner } from "../ui/send-failed-banner";
import { useFieldRefusal } from "../ui/use-field-refusal";
import { PasskeyList } from "./passkey-list";
import { sendingOf } from "./sending-hand";
import { SETTINGS_READ_KEY_PREFIX } from "./settings-modal-shell";

/**
 * The settings modal's security tab body: the shared
 * password-change form plus candidate-chosen SMS 2FA and passkeys —
 * org-security's anatomy on the modal's fetcher rail. Every write posts
 * through ONE latest-wins fetcher to the security resource route; rotated
 * session cookies (password change, 2FA activate/disable) ride the fetcher
 * response's Set-Cookie, so the person stays signed in with the NEW session.
 *
 * The 2FA method is SMS (D-017 — the authenticator-app surface is the
 * employer realm's): the start asks a password holder for the password
 * unless the session was verified a moment ago and nothing is registered
 * yet (D-026, docs/decisions/0273) — the loader says which, and a start
 * refused for an empty password draws the field with the sentence under it;
 * a registered number
 * goes straight to the liveness code stage (D-018), no number renders the
 * input stage with the contact-use declaration (D-013, default ON); the
 * show-once backup codes arrive with ACTIVATION and occupy the section
 * (D-021). The code stage survives reloads server-side (the phone
 * row's posture); the input stage is deliberately client-local so every
 * fresh start re-enters through the start face. With no SMS tap the
 * whole section is omitted for the unenrolled and reduced to the disable verb for the enrolled.
 * Passkey ADDITION is the one client-side ceremony (WebAuthn needs the
 * browser), let through only for a session verified a moment ago — the read
 * says whether to ask for the password first or to ask a person with no
 * password to sign in again (D-462) — list/delete stay server verbs, and the rows are the shared
 * `PasskeyList` (registration time under the name, delete confirms in place).
 * Accounts with no password (signed up through an emailed link or a social
 * sign-in) get the explanation instead of a password form — and their 2FA
 * verbs simply omit the password re-entry (allowPasswordless).
 */

export interface SecuritySettingsData {
  hasCredential: boolean;
  /** Whether the two-factor start asks for the password (docs/decisions/0273). */
  twoFactorStartAsksPassword: boolean;
  twoFactorEnabled: boolean;
  passkeys: { id: string; name: string | null; createdAt: string | null }[];
  /** How adding a passkey stands for this session (docs/decisions/0273). */
  passkeyRegistration: PasskeyRegistration;
  sms: {
    configured: boolean;
    allowedCountries: readonly { alpha2: string; callingCode: string }[];
    phone: string | null;
    enrollment: { stage: "code"; sentTo: string; expiresAt: string } | null;
  };
}

type SaveData =
  // A two-factor step refused for want of a start names the start face.
  // A refusal bound to a field names it: the password change's fields, or
  // the two-factor start's `password`.
  | {
      error: string;
      field?: PasswordChangeRefusal["field"] | "password" | "passkeyPassword";
      twoFactorStage?: "start";
    }
  | { passwordChanged: true }
  | { twoFactorStage: "input" }
  | { twoFactorStage: "code"; sentTo: string; expiresAt: string }
  | { activated: true; backupCodes: string[] }
  | { disabled: true }
  | { passkeyDeleted: true }
  | { passkeyPasswordAccepted: true };

/**
 * The passkey section's add hand (docs/decisions/0273, D-462): the read says
 * how adding a passkey stands for this session. `ready` starts the device's
 * ceremony at the press; `password` draws the current password above the
 * same hand, and an accepted password starts the ceremony at once; a person
 * with no password reads that they sign in again, with no hand. A ceremony
 * refused because the session is no longer recent (a tab left open past the
 * fifteen minutes) draws the face the read would have drawn — the field with
 * the sentence under it, or the sign-in-again sentence — and pulls the read
 * once; it never says the add failed.
 */
function PasskeyAdd({
  registration,
  hasCredential,
  busy,
  sending,
  FormComponent,
  action,
  refusal,
  answer,
  accepted,
  onAdded,
}: {
  registration: PasskeyRegistration;
  hasCredential: boolean;
  busy: boolean;
  /** The section's password is on its way. */
  sending: boolean;
  FormComponent: typeof Form;
  action: string;
  /** The answer's refusal bound to the section's password field, or null. */
  refusal: string | null;
  /** The tab's last answer: its identity marks an arrival. */
  answer: unknown;
  /** The answer that accepted the section's password, or null. */
  accepted: object | null;
  onAdded: () => void;
}) {
  const { t } = useTranslation("auth");
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [ceremonyBusy, setCeremonyBusy] = useState(false);
  // A registration refused for a session no longer recent outranks the read
  // it was drawn from, until the read changes or a password is accepted.
  const [notRecent, setNotRecent] = useState(false);
  const [readSeen, setReadSeen] = useState(registration);
  if (readSeen !== registration) {
    setReadSeen(registration);
    setNotRecent(false);
  }
  const face: PasskeyRegistration = notRecent
    ? hasCredential
      ? "password"
      : "signInAgain"
    : registration;
  const [fieldError, setFieldError] = useFieldRefusal(refusal, answer);
  const fieldRef = useRef<HTMLInputElement>(null);
  // The field takes the focus once it is drawn: after a refusal under it,
  // and after a ceremony refused for a session no longer recent.
  const focusFieldOwed = useRef(false);
  useEffect(() => {
    if (!focusFieldOwed.current || fieldRef.current === null) return;
    focusFieldOwed.current = false;
    fieldRef.current.focus();
  });
  const handledAnswer = useRef<unknown>(undefined);
  useEffect(() => {
    if (handledAnswer.current === answer) return;
    handledAnswer.current = answer;
    if (refusal !== null) fieldRef.current?.focus();
  }, [answer, refusal]);

  const register = async () => {
    setCeremonyBusy(true);
    setMessage(null);
    try {
      const result = await candidateAuthClient.passkey.addPasskey();
      if (!result?.error) {
        setMessage({ kind: "ok", text: t("security.passkeyAdded") });
        onAdded();
        return;
      }
      const code = "code" in result.error ? result.error.code : undefined;
      if (code === SESSION_NOT_RECENTLY_VERIFIED_CODE) {
        setNotRecent(true);
        if (hasCredential) {
          setFieldError(t("errors.passwordRecheckNeeded"));
          focusFieldOwed.current = true;
        }
        onAdded();
        return;
      }
      setMessage({
        kind: "error",
        text:
          code === "ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED"
            ? t("security.passkeyDuplicate")
            : t("security.passkeyAddFailed"),
      });
    } catch {
      setMessage({ kind: "error", text: t("security.passkeyAddFailed") });
    } finally {
      setCeremonyBusy(false);
    }
  };
  const registerRef = useRef(register);
  registerRef.current = register;
  // Start enrollment once for each accepted password response.
  const handledAccept = useRef<object | null>(null);
  useEffect(() => {
    if (accepted === null || handledAccept.current === accepted) return;
    handledAccept.current = accepted;
    // The accepted password made the session recent: nothing outranks the read.
    setNotRecent(false);
    void registerRef.current();
  }, [accepted]);

  /**
   * The client's own empty check before the send (D-216, D-226): an empty
   * field gets the catalog's sentence under it and keeps the focus.
   */
  const refuseEmptyPassword = (event: FormEvent<HTMLFormElement>) => {
    if (face !== "password") {
      event.preventDefault();
      return;
    }
    if ((fieldRef.current?.value ?? "") !== "") return;
    event.preventDefault();
    setFieldError(t("errors.passwordRequired"));
    fieldRef.current?.focus();
  };
  const recheck = t("errors.passwordRecheckNeeded");

  return (
    <div className="mt-3">
      {face === "signInAgain" ? (
        <p className="m-0 text-fg-faint text-sub" data-testid="security-passkey-sign-in-again">
          {t("security.passkeySignInAgain")}
        </p>
      ) : (
        <FormComponent
          method="post"
          action={action}
          className="flex flex-col gap-3"
          noValidate
          onSubmit={refuseEmptyPassword}
        >
          <input type="hidden" name="intent" value="confirm-passkey-password" />
          {face === "password" ? (
            <Field
              label={t("field.password")}
              // One sentence, not two: the refusal that repeats the hint takes its place.
              hint={fieldError === recheck ? undefined : recheck}
              required
              error={fieldError}
              errorTestId="security-passkey-password-error"
            >
              <Input
                ref={fieldRef}
                type="password"
                name="password"
                autoComplete="current-password"
                data-testid="security-passkey-password"
                onChange={() => setFieldError(null)}
              />
            </Field>
          ) : null}
          <div>
            <Button
              type={face === "password" ? "submit" : "button"}
              variant="solid"
              busy={ceremonyBusy || sending}
              disabled={ceremonyBusy || busy}
              data-testid="passkey-add"
              onClick={
                face === "password"
                  ? undefined
                  : () => {
                      // The hand leaves when the answer draws the sign-in-again
                      // sentence: the section takes the focus (D-403).
                      watchHandPressedInSection();
                      void register();
                    }
              }
            >
              {t("security.passkeyAdd")}
            </Button>
          </div>
        </FormComponent>
      )}
      {message !== null ? (
        <Banner
          variant={message.kind === "ok" ? "success" : "error"}
          className="mt-2"
          data-testid="passkey-add-message"
        >
          {message.text}
        </Banner>
      ) : null}
    </div>
  );
}

function codeWindow(saved: SaveData | undefined, data: SecuritySettingsData) {
  const stageData = saved !== undefined && "twoFactorStage" in saved ? saved : null;
  const codeStage =
    stageData !== null && stageData.twoFactorStage === "code"
      ? { sentTo: stageData.sentTo, expiresAt: stageData.expiresAt }
      : stageData?.twoFactorStage !== "start" && data.sms.enrollment !== null
        ? { sentTo: data.sms.enrollment.sentTo, expiresAt: data.sms.enrollment.expiresAt }
        : null;
  return codeStage;
}

export function SecuritySettings({ data, action }: { data: SecuritySettingsData; action: string }) {
  const { t } = useTranslation("settings");
  const { t: tAuth } = useTranslation("auth");
  const fetcher = useFetcher<SaveData>();
  // The SAME keyed fetcher the modal's parent read opened with. The router
  // re-pulls it by itself after every fetcher ACTION (activate/disable/
  // delete revalidate `fetcher.load` data), so the one mutation that needs
  // a manual pull is the passkey ADD — a client-side WebAuthn ceremony the
  // router never sees.
  const read = useFetcher({ key: `${SETTINGS_READ_KEY_PREFIX}${action}` });
  const refresh = () => void read.load(action);
  const busy = fetcher.state !== "idle";
  const sending = sendingOf(fetcher);
  // Each section takes the focus when the hand pressed in it leaves with its
  // answer (§12): named by its heading, reached by script only, no ring.
  const passwordHeadingId = useId();
  const twoFactorHeadingId = useId();
  const passkeyHeadingId = useId();
  // A send cut off before the verdict keeps the step it was on — the SMS code
  // window, its typed code and the activate hand stay, so the retry re-sends
  // the same code (D-248); the stage effect below reads the same answers.
  const saved = useLastVerdict(fetcher.data);
  // A field-bound refusal renders under its field (the shared password
  // form's), never in the band (D-216).
  const refusal =
    saved !== undefined && "error" in saved && saved.field !== undefined ? saved : null;
  const passwordRefusal: PasswordChangeRefusal | null =
    refusal !== null && isPasswordChangeField(refusal.field)
      ? { field: refusal.field, error: refusal.error }
      : null;
  const startPasswordRefusal =
    refusal !== null && refusal.field === "password" ? refusal.error : null;
  const passkeyPasswordRefusal =
    refusal !== null && refusal.field === "passkeyPassword" ? refusal.error : null;
  const passkeyPasswordAccepted =
    saved !== undefined && "passkeyPasswordAccepted" in saved ? saved : null;
  const error = saved !== undefined && "error" in saved && refusal === null ? saved.error : null;
  // The start's password field: drawn when the read says the start asks for
  // it, and from the first answer that asks for it on — a tab opened while
  // the session was recent may send after it is not, and a refused send
  // keeps the read it had.
  const [startAskedHere, setStartAskedHere] = useState(false);
  const startAsksPassword =
    data.hasCredential &&
    (data.twoFactorStartAsksPassword || startAskedHere || startPasswordRefusal !== null);
  const [startPasswordError, setStartPasswordError] = useFieldRefusal(startPasswordRefusal, saved);
  const startPasswordRef = useRef<HTMLInputElement>(null);
  /**
   * The client's own empty check before the send (D-216, D-226): the
   * browser's bubble never speaks (`noValidate`); an empty field gets the
   * catalog's sentence under it and keeps the focus.
   */
  const refuseEmptyStartPassword = (event: FormEvent<HTMLFormElement>) => {
    if (!startAsksPassword || (startPasswordRef.current?.value ?? "") !== "") return;
    event.preventDefault();
    setStartPasswordError(tAuth("errors.passwordRequired"));
    startPasswordRef.current?.focus();
  };
  const passwordChanged = saved !== undefined && "passwordChanged" in saved;
  const activated = saved !== undefined && "activated" in saved ? saved : null;
  const disabled = saved !== undefined && "disabled" in saved;
  const passkeyDeleted = saved !== undefined && "passkeyDeleted" in saved;
  // The write response outranks a stale loader read within this open (the
  // parent read refreshes right behind it) — org-security's derivation.
  const twoFactorOn = (data.twoFactorEnabled || activated !== null) && !disabled;

  // The input stage is client-local (a fresh start always re-enters through
  // the start face — D-026); a refusal on the number keeps the stage, and
  // a step refused for want of a start names the start face, which drops it.
  const [inputStage, setInputStage] = useState(false);
  const [contactUse, setContactUse] = useState(true);
  const [code, setCode] = useState("");
  const handled = useRef<unknown>(undefined);
  useEffect(() => {
    if (fetcher.state !== "idle" || fetcher.data === undefined || handled.current === fetcher.data)
      return;
    handled.current = fetcher.data;
    const outcome = fetcher.data;
    if ("twoFactorStage" in outcome) {
      setInputStage(outcome.twoFactorStage === "input");
      setCode("");
    }
    if ("activated" in outcome || "disabled" in outcome) {
      setInputStage(false);
      setCode("");
    }
    // The start refused for its password: the field is drawn by now and
    // takes the focus, its sentence under it.
    if ("field" in outcome && outcome.field === "password") {
      setStartAskedHere(true);
      startPasswordRef.current?.focus();
    }
  }, [fetcher.state, fetcher.data]);

  // The open code window: the freshest write response wins; the loader's
  // server-derived resume covers reloads and post-error revalidations.
  const codeStage = codeWindow(saved, data);
  // R11: no SMS tap → the unenrolled see no section at all; the enrolled
  // keep exactly the disable verb (the loader never offers a code window).
  const smsVisible = data.sms.configured || twoFactorOn;

  return (
    <div className="space-y-8" onSubmitCapture={watchHandPressedInSection}>
      {error !== null ? (
        <Banner variant="error" data-testid="security-error">
          {error}
        </Banner>
      ) : null}
      {isTransportFailed(fetcher.data) ? <SendFailedBanner failed={fetcher.data} /> : null}
      <section
        {...LIST_FRAME_PROPS}
        aria-labelledby={passwordHeadingId}
        className="space-y-3 outline-none"
        data-testid="security-section-password"
      >
        <h2 id={passwordHeadingId} className="font-semibold text-fg text-section">
          {tAuth("security.passwordSection")}
        </h2>
        {data.hasCredential ? (
          <>
            {passwordChanged ? (
              <Banner variant="success" data-testid="security-password-changed">
                {t("privacy.passwordChanged")}
              </Banner>
            ) : null}
            {/* Remount after success so uncontrolled password inputs retain no credentials. */}
            <PasswordChangeForm
              key={passwordChanged ? "changed" : "initial"}
              busy={busy}
              sending={sending.intent === "change-password"}
              FormComponent={fetcher.Form}
              action={action}
              confirmation={false}
              answer={saved}
              refusal={passwordRefusal}
            />
          </>
        ) : (
          <p className="text-sub" data-testid="security-password-no-credential">
            {t("privacy.passwordNoCredential")}
          </p>
        )}
      </section>
      {smsVisible ? (
        <section
          {...LIST_FRAME_PROPS}
          aria-labelledby={twoFactorHeadingId}
          className="space-y-3 outline-none"
          data-testid="security-section-2fa"
        >
          <h2 id={twoFactorHeadingId} className="font-semibold text-fg text-section">
            {tAuth("security.twoFactorSmsSection")}
          </h2>
          <p className="text-sub" data-testid="security-2fa-status">
            {twoFactorOn ? tAuth("security.twoFactorOn") : tAuth("security.twoFactorOff")}
          </p>
          {activated !== null ? (
            <>
              <Banner variant="success" data-testid="security-2fa-activated">
                {tAuth("security.twoFactorActivated")}
              </Banner>
              {activated.backupCodes.length > 0 ? (
                <TwoFactorBackupCodes
                  codes={activated.backupCodes}
                  lead={tAuth("security.twoFactorSmsBackupSaveLead")}
                  testIdPrefix="security"
                />
              ) : null}
            </>
          ) : null}
          {disabled ? (
            <Banner variant="success" data-testid="security-2fa-disabled">
              {tAuth("security.twoFactorDisabled")}
            </Banner>
          ) : null}
          {/* While the show-once codes are on screen the completion surface
              owns the section: offering "disable" directly under "save these
              codes" invites undoing what was just set up. The ordinary ON
              state returns on the next open (D-021). */}
          {activated !== null ? null : codeStage !== null ? (
            <SmsEnrollmentCodeStage
              sentTo={codeStage.sentTo}
              expiresAt={codeStage.expiresAt}
              allowedCountries={data.sms.allowedCountries}
              busy={busy}
              sending={smsCodeHandSending(sending.intent)}
              code={code}
              onCodeChange={setCode}
              FormComponent={fetcher.Form}
              action={action}
              testIdPrefix="security-2fa"
            />
          ) : inputStage ? (
            <SmsEnrollmentInputStage
              allowedCountries={data.sms.allowedCountries}
              busy={busy}
              sending={sending.intent === "start-2fa-phone"}
              contactUse={contactUse}
              onContactUseChange={setContactUse}
              FormComponent={fetcher.Form}
              action={action}
              testIdPrefix="security-2fa"
            />
          ) : twoFactorOn ? (
            // Keyed apart from the start form below: one form reused for both
            // would carry the typed password into the next step's field.
            <fetcher.Form
              key="disable"
              method="post"
              action={action}
              className="flex flex-col gap-3"
            >
              <input type="hidden" name="intent" value="disable-2fa" />
              {data.hasCredential ? (
                <Field label={tAuth("field.password")} required>
                  <Input
                    type="password"
                    name="password"
                    required
                    autoComplete="current-password"
                    data-testid="security-2fa-disable-password"
                  />
                </Field>
              ) : null}
              <div>
                <Button
                  type="submit"
                  variant="outline"
                  busy={sending.intent === "disable-2fa"}
                  disabled={busy}
                  data-testid="security-2fa-disable"
                >
                  {tAuth("security.twoFactorDisable")}
                </Button>
              </div>
            </fetcher.Form>
          ) : (
            <fetcher.Form
              key="start"
              method="post"
              action={action}
              className="flex flex-col gap-3"
              noValidate
              onSubmit={refuseEmptyStartPassword}
            >
              <input type="hidden" name="intent" value="start-2fa" />
              {startAsksPassword ? (
                <Field
                  label={tAuth("field.password")}
                  hint={tAuth("security.twoFactorStartHint")}
                  required
                  error={startPasswordError}
                  errorTestId="security-2fa-password-error"
                >
                  <Input
                    ref={startPasswordRef}
                    type="password"
                    name="password"
                    autoComplete="current-password"
                    data-testid="security-2fa-password"
                    onChange={() => setStartPasswordError(null)}
                  />
                </Field>
              ) : data.hasCredential ? null : (
                <p
                  className="m-0 text-fg-faint text-sub"
                  data-testid="security-2fa-passwordless-note"
                >
                  {tAuth("security.twoFactorStartPasswordless")}
                </p>
              )}
              <div>
                <Button
                  type="submit"
                  variant="solid"
                  busy={sending.intent === "start-2fa"}
                  disabled={busy}
                  data-testid="security-2fa-start"
                >
                  {tAuth("security.twoFactorStart")}
                </Button>
              </div>
            </fetcher.Form>
          )}
        </section>
      ) : null}
      <section
        {...LIST_FRAME_PROPS}
        aria-labelledby={passkeyHeadingId}
        className="space-y-3 outline-none"
        data-testid="security-section-passkeys"
      >
        <h2 id={passkeyHeadingId} className="font-semibold text-fg text-section">
          {tAuth("security.passkeySection")}
        </h2>
        {passkeyDeleted ? (
          <Banner variant="success" data-testid="security-passkey-deleted">
            {tAuth("security.passkeyDeleted")}
          </Banner>
        ) : null}
        {data.passkeys.length === 0 ? (
          <p className="text-sub" data-testid="passkey-empty">
            {tAuth("security.passkeyEmpty")}
          </p>
        ) : (
          <PasskeyList
            passkeys={data.passkeys}
            action={action}
            busy={busy}
            sendingId={sending.intent === "delete-passkey" ? sending.id : null}
            FormComponent={fetcher.Form}
          />
        )}
        <PasskeyAdd
          registration={data.passkeyRegistration}
          hasCredential={data.hasCredential}
          busy={busy}
          sending={sending.intent === "confirm-passkey-password"}
          FormComponent={fetcher.Form}
          action={action}
          refusal={passkeyPasswordRefusal}
          answer={saved}
          accepted={passkeyPasswordAccepted}
          onAdded={refresh}
        />
      </section>
    </div>
  );
}
