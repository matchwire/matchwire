import { type FormEvent, useCallback, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useFetcher } from "react-router";
import { orgAuthClient } from "../../auth/org-auth-client";
import { entryFormFrame, returnToEntryFormDoor } from "../entry-form-door";
import { TwoFactorBackupCodes, TwoFactorSetup } from "../auth/two-factor-setup";
import {
  isPasswordChangeField,
  PasswordChangeForm,
  type PasswordChangeRefusal,
} from "../password-change-form";
import {
  endPressedHandWatch,
  LIST_FRAME_PROPS,
  watchHandPressedInSection,
} from "../ui/answer-leave-focus";
import { Banner } from "../ui/banner";
import { Button } from "../ui/button";
import { Field } from "../ui/field";
import { Input } from "../ui/input";
import { useFieldRefusal } from "../ui/use-field-refusal";
import { PasskeyList } from "./passkey-list";
import { sendingOf } from "./sending-hand";
import { SETTINGS_READ_KEY_PREFIX } from "./settings-modal-shell";
import { SendFailedBanner } from "../ui/send-failed-banner";
import { isTransportFailed } from "../../lib/transport-failure";
import { useLastVerdict } from "../../lib/use-send-failed";

/**
 * The staff settings modal's security tab body: the former
 * `/org/security` page's anatomy — the shared password-change form (no
 * confirm retype, the candidate tab's exact face — one experience across
 * realms), staff TOTP and passkeys — on the modal's fetcher rail. Every write posts through ONE latest-wins fetcher to the
 * staff security resource route; rotated session cookies (password change,
 * TOTP activate/disable) ride the fetcher response's Set-Cookie, so the
 * person stays signed in with the NEW session. Completion reads live
 * in-face as Banners (the page's `useInPageSave` toast rail retired with
 * the page — the modal posture, staff-symmetric). The enable-2fa
 * response renders the shared QR enrollment block in place, a rejected code
 * keeps that same block (same QR, same key) with the error under the code
 * field, and the
 * show-once backup codes arrive with ACTIVATION; passkey ADDITION
 * is the one client-side ceremony (WebAuthn needs the browser), list/delete
 * stay server verbs, and the rows are the shared `PasskeyList` (registration
 * time under the name, delete confirms in place). A second
 * registration from an already-registered device is refused by the
 * authenticator itself (the registration options list this person's staff
 * credentials as `excludeCredentials`); the face only maps that refusal's
 * code to the sentence the candidate tab shows. The ceremony passes no
 * name: a name would replace the account label the device's passkey picker
 * shows, which has to keep naming the account by its email address.
 *
 * P9: while the organization REQUIRES two-factor and the viewer is
 * enrolled, no disable verb exists — the face states the requirement and
 * offers re-registration only. Re-registration reuses the `enable-2fa`
 * verb: better-auth replaces the TOTP secret wholesale, so the old
 * authenticator's codes stop working at once — exactly what the copy warns.
 * Required×unenrolled never renders here: the account-state gate
 * sends that session to `/org/onboarding` before any staff surface loads.
 */

export interface StaffSecuritySettingsData {
  twoFactorEnabled: boolean;
  twoFactorRequired: boolean;
  /**
   * Whether the viewer holds a password. A staff member created by single
   * sign-on holds none: the password section draws a sentence in place of
   * the change form, and the two-factor section (off) a sentence in place
   * of the start, since no password typed there would pass.
   */
  hasCredential: boolean;
  /**
   * Whether the two-factor start asks for the password: the start's own
   * rule read for this session (docs/decisions/0273), read by a password
   * holder's start. The re-registration and disable fields are always drawn.
   */
  twoFactorStartAsksPassword: boolean;
  /**
   * How many backup codes the enrolled viewer still holds; null when not
   * enrolled or when the server could not read the count (the face then
   * draws no count line — "0" is a different, honest answer).
   */
  backupCodesRemaining: number | null;
  passkeys: { id: string; name: string | null; createdAt: string | null }[];
}

type SaveData =
  | { error: string; field?: PasswordChangeRefusal["field"] | "password" | "reissuePassword" }
  | { passwordChanged: true }
  | { totpUri: string; setupToken: string | null; codeError?: string }
  | { activated: true; backupCodes: string[] }
  | { reissued: true; backupCodes: string[] }
  | { disabled: true }
  | { passkeyDeleted: true };

function AddPasskeyButton({ disabled, onAdded }: { disabled: boolean; onAdded: () => void }) {
  const { t } = useTranslation("auth");
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <div className="mt-3">
      <Button
        type="button"
        variant="solid"
        busy={busy}
        disabled={busy || disabled}
        data-testid="passkey-add"
        onClick={async () => {
          setBusy(true);
          setMessage(null);
          try {
            const result = await orgAuthClient.passkey.addPasskey();
            if (result?.error) {
              setMessage({
                kind: "error",
                text:
                  "code" in result.error &&
                  result.error.code === "ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED"
                    ? t("security.passkeyDuplicate")
                    : t("security.passkeyAddFailed"),
              });
            } else {
              setMessage({ kind: "ok", text: t("security.passkeyAdded") });
              onAdded();
            }
          } catch {
            setMessage({ kind: "error", text: t("security.passkeyAddFailed") });
          } finally {
            setBusy(false);
          }
        }}
      >
        {t("security.passkeyAdd")}
      </Button>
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

export function StaffSecuritySettings({
  data,
  action,
}: {
  data: StaffSecuritySettingsData;
  action: string;
}) {
  const { t: tAuth } = useTranslation("auth");
  const { t: tCommon } = useTranslation("common");
  const fetcher = useFetcher<SaveData>();
  // The SAME keyed fetcher the modal's parent read opened with. The router
  // re-pulls it by itself after every fetcher ACTION, so the one mutation
  // that needs a manual pull is the passkey ADD — a client-side WebAuthn
  // ceremony the router never sees.
  const read = useFetcher({ key: `${SETTINGS_READ_KEY_PREFIX}${action}` });
  const refresh = () => void read.load(action);
  const busy = fetcher.state !== "idle";
  const sending = sendingOf(fetcher);
  // Each section takes the focus when the hand pressed in it leaves with its
  // answer (§12): named by its heading, reached by script only, no ring.
  const passwordHeadingId = useId();
  const twoFactorHeadingId = useId();
  const passkeyHeadingId = useId();
  // A send cut off before the verdict keeps the step it was on — the 2FA
  // setup's QR, code field and activate hand stay, so the retry re-sends the
  // same code against the same secret (D-248).
  const saved = useLastVerdict(fetcher.data);
  // A field-bound refusal renders under its field, never in the band (D-216).
  const refusal =
    saved !== undefined && "error" in saved && saved.field !== undefined ? saved : null;
  const error = saved !== undefined && "error" in saved && refusal === null ? saved.error : null;
  const passwordRefusal: PasswordChangeRefusal | null =
    refusal !== null && isPasswordChangeField(refusal.field)
      ? { field: refusal.field, error: refusal.error }
      : null;
  // The three password forms below (re-register / disable / enable) draw one
  // at a time, so one refusal and one ref serve whichever is on screen.
  const [twoFactorPasswordError, setTwoFactorPasswordError] = useFieldRefusal(
    refusal !== null && refusal.field === "password" ? refusal.error : null,
    saved,
  );
  const twoFactorPasswordRef = useRef<HTMLInputElement>(null);
  // The re-issue form is drawn BESIDE the disable form on the enabled face,
  // so it owns its own ref and refusal (`field: "reissuePassword"`), outside
  // the one-at-a-time trio above.
  const [reissuePasswordError, setReissuePasswordError] = useFieldRefusal(
    refusal !== null && refusal.field === "reissuePassword" ? refusal.error : null,
    saved,
  );
  const reissuePasswordRef = useRef<HTMLInputElement>(null);
  const [reissueArmed, setReissueArmed] = useState(false);
  /**
   * The client's own empty check before the send (D-216): the browser's
   * bubble never speaks (`noValidate`); an empty value puts the catalog's
   * sentence under the field and keeps the focus there.
   */
  const refuseEmpty =
    (ref: { current: HTMLInputElement | null }, setError: (error: string | null) => void) =>
    (event: FormEvent<HTMLFormElement>) => {
      if ((ref.current?.value ?? "") !== "") return;
      event.preventDefault();
      setError(tAuth("errors.passwordRequired"));
      ref.current?.focus();
    };
  const refuseEmptyPassword = refuseEmpty(twoFactorPasswordRef, setTwoFactorPasswordError);
  // The start's field: drawn when the read says the start asks for it, and
  // from the first answer that asks for it on — a tab opened while the
  // session was recent may send after it is not, and a refused send keeps
  // the read it had.
  const [startAskedHere, setStartAskedHere] = useState(false);
  const startAsksPassword =
    data.twoFactorStartAsksPassword ||
    startAskedHere ||
    (!data.twoFactorEnabled && refusal !== null && refusal.field === "password");
  const refuseEmptyStartPassword = (event: FormEvent<HTMLFormElement>) => {
    if (startAsksPassword) refuseEmptyPassword(event);
  };
  const handled = useRef<unknown>(undefined);
  useEffect(() => {
    if (fetcher.state !== "idle" || fetcher.data === undefined || handled.current === fetcher.data)
      return;
    handled.current = fetcher.data;
    // The start refused for its password: the field is drawn by now and
    // takes the focus, its sentence under it.
    if (!data.twoFactorEnabled && "field" in fetcher.data && fetcher.data.field === "password") {
      setStartAskedHere(true);
      twoFactorPasswordRef.current?.focus();
    }
  }, [fetcher.state, fetcher.data, data.twoFactorEnabled]);
  const refuseEmptyReissuePassword = refuseEmpty(reissuePasswordRef, setReissuePasswordError);
  const passwordChanged = saved !== undefined && "passwordChanged" in saved;
  // A rejected code answers with the same `totpUri` (and the seal the form
  // carried) plus `codeError`, so the registration stays on screen and the
  // error sits under the code field.
  const setup = saved !== undefined && "totpUri" in saved ? saved : null;
  const activated = saved !== undefined && "activated" in saved ? saved : null;
  const reissued = saved !== undefined && "reissued" in saved ? saved : null;
  const disabled = saved !== undefined && "disabled" in saved;
  const passkeyDeleted = saved !== undefined && "passkeyDeleted" in saved;
  // The write response outranks a stale loader read within this open (the
  // parent read refreshes right behind it) — org-security's derivation.
  const twoFactorOn = (data.twoFactorEnabled || activated !== null) && !disabled;
  // The count line follows the same rule: a fresh set just issued is the
  // count, ahead of the loader's read of the column it replaced.
  const backupCodesRemaining =
    reissued !== null ? reissued.backupCodes.length : data.backupCodesRemaining;
  // The show-once faces (activation, re-issue) own the section while the
  // codes are on screen; the ordinary enabled face returns on the next open.
  const showingCodes = activated !== null || reissued !== null;
  const reissueFormShown = twoFactorOn && !showingCodes && setup === null && reissueArmed;
  // The re-issue form takes its first field only when a press of its door
  // brought it (§12). It stays armed under the show-once codes, so a later
  // answer can draw it again with nobody having opened it; that form places
  // nothing, and the section's landing alone acts.
  const reissueOpenedByDoor = useRef(false);
  useEffect(() => {
    if (!reissueFormShown) reissueOpenedByDoor.current = false;
  }, [reissueFormShown]);
  const reissueFrame = useCallback(
    (frame: HTMLFormElement | null) =>
      reissueOpenedByDoor.current ? entryFormFrame(frame) : () => {},
    [],
  );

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
                {tAuth("security.passwordChanged")}
              </Banner>
            ) : null}
            {/* Remount after success so uncontrolled password inputs retain no secrets. */}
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
            {tAuth("security.passwordSsoNoCredential")}
          </p>
        )}
      </section>
      <section
        {...LIST_FRAME_PROPS}
        aria-labelledby={twoFactorHeadingId}
        className="space-y-3 outline-none"
        data-testid="security-section-2fa"
      >
        <h2 id={twoFactorHeadingId} className="font-semibold text-fg text-section">
          {tAuth("security.twoFactorSection")}
        </h2>
        <p className="text-sub" data-testid="security-2fa-status">
          {twoFactorOn ? tAuth("security.twoFactorOn") : tAuth("security.twoFactorOff")}
        </p>
        {/* The count is a number in neutral text (§6): zero says so in words
            and asks for a re-issue; an unreadable count draws nothing. */}
        {twoFactorOn && backupCodesRemaining !== null ? (
          <p className="text-sub" data-testid="security-2fa-backup-remaining">
            {tAuth("security.twoFactorBackupRemaining", { remaining: backupCodesRemaining })}
          </p>
        ) : null}
        {reissued !== null ? (
          <>
            <Banner variant="success" data-testid="security-2fa-reissued">
              {tAuth("security.twoFactorReissued")}
            </Banner>
            <TwoFactorBackupCodes
              codes={reissued.backupCodes}
              lead={tAuth("security.twoFactorBackupSaveLead")}
              testIdPrefix="security"
            />
          </>
        ) : null}
        {activated !== null ? (
          <>
            <Banner variant="success" data-testid="security-2fa-activated">
              {tAuth("security.twoFactorActivated")}
            </Banner>
            {activated.backupCodes.length > 0 ? (
              <TwoFactorBackupCodes
                codes={activated.backupCodes}
                lead={tAuth("security.twoFactorBackupSaveLead")}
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
        {/* The re-issue hand sits under the count and above the existing
            disable / re-register forms, which stay as they are. Pressing it
            swaps the button for the password field in the same place; the
            cancel puts the button back. */}
        {twoFactorOn && !showingCodes && setup === null ? (
          reissueFormShown ? (
            <fetcher.Form
              ref={reissueFrame}
              method="post"
              action={action}
              className="flex flex-col gap-3"
              noValidate
              onSubmit={refuseEmptyReissuePassword}
              data-testid="security-2fa-reissue-form"
            >
              <input type="hidden" name="intent" value="reissue-backup-codes" />
              <Field
                label={tAuth("field.password")}
                hint={tAuth("security.twoFactorReissueHint")}
                required
                error={reissuePasswordError}
                errorTestId="security-2fa-reissue-password-error"
              >
                <Input
                  ref={reissuePasswordRef}
                  type="password"
                  name="password"
                  autoComplete="current-password"
                  data-testid="security-2fa-reissue-password"
                  onChange={() => setReissuePasswordError(null)}
                />
              </Field>
              <div className="flex flex-wrap gap-2">
                <Button
                  type="submit"
                  variant="outline"
                  busy={sending.intent === "reissue-backup-codes"}
                  disabled={busy}
                  data-testid="security-2fa-reissue-submit"
                >
                  {tAuth("security.twoFactorReissueSubmit")}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  disabled={busy}
                  data-testid="security-2fa-reissue-cancel"
                  onClick={() => {
                    setReissuePasswordError(null);
                    setReissueArmed(false);
                    // The door outranks the section: this press ends the watch
                    // of a hand pressed in the form before it (a refused
                    // send), so only the return to the door places focus.
                    endPressedHandWatch();
                    returnToEntryFormDoor(["security-2fa-reissue"]);
                  }}
                >
                  {tCommon("action.cancel")}
                </Button>
              </div>
            </fetcher.Form>
          ) : (
            <div>
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                data-testid="security-2fa-reissue"
                onClick={() => {
                  reissueOpenedByDoor.current = true;
                  setReissueArmed(true);
                  // As on the cancel: where focus goes after this press is the
                  // form's, never the landing of a hand pressed before it.
                  endPressedHandWatch();
                }}
              >
                {tAuth("security.twoFactorReissue")}
              </Button>
            </div>
          )
        ) : null}
        {/* While the show-once codes are on screen the completion surface owns
            the section: offering re-registration, re-issue or disable directly
            under "save these codes" invites undoing what was just set up. The
            ordinary ON state returns on the next open. */}
        {showingCodes ? null : setup !== null ? (
          <div data-testid="security-2fa-setup">
            <TwoFactorSetup
              totpUri={setup.totpUri}
              busy={busy}
              sending={sending.intent === "activate-2fa"}
              testIdPrefix="security"
              FormComponent={fetcher.Form}
              action={action}
              codeError={setup.codeError ?? null}
              answer={saved}
              setupToken={setup.setupToken}
            />
          </div>
        ) : data.twoFactorRequired && twoFactorOn ? (
          /* P9: the organization requires 2FA — no disable verb exists.
             The one verb re-runs enrollment (QR → activation). 
             The three password forms are keyed apart: one form reused for
             the next would carry the typed password into its field. */
          <fetcher.Form
            key="reenroll"
            method="post"
            action={action}
            className="flex flex-col gap-3"
            noValidate
            onSubmit={refuseEmptyPassword}
          >
            <input type="hidden" name="intent" value="enable-2fa" />
            <p className="m-0 text-sub" data-testid="security-2fa-required-note">
              {tAuth("security.twoFactorRequiredNote")}
            </p>
            <Field
              label={tAuth("field.password")}
              hint={tAuth("security.twoFactorStartHint")}
              required
              error={twoFactorPasswordError}
              errorTestId="security-2fa-reenroll-password-error"
            >
              <Input
                ref={twoFactorPasswordRef}
                type="password"
                name="password"
                autoComplete="current-password"
                data-testid="security-2fa-reenroll-password"
                onChange={() => setTwoFactorPasswordError(null)}
              />
            </Field>
            <div>
              <Button
                type="submit"
                variant="outline"
                busy={sending.intent === "enable-2fa"}
                disabled={busy}
                data-testid="security-2fa-reenroll"
              >
                {tAuth("security.twoFactorReenroll")}
              </Button>
            </div>
          </fetcher.Form>
        ) : twoFactorOn ? (
          <fetcher.Form
            key="disable"
            method="post"
            action={action}
            className="flex flex-col gap-3"
            noValidate
            onSubmit={refuseEmptyPassword}
          >
            <input type="hidden" name="intent" value="disable-2fa" />
            <Field
              label={tAuth("field.password")}
              required
              error={twoFactorPasswordError}
              errorTestId="security-2fa-disable-password-error"
            >
              <Input
                ref={twoFactorPasswordRef}
                type="password"
                name="password"
                autoComplete="current-password"
                data-testid="security-2fa-disable-password"
                onChange={() => setTwoFactorPasswordError(null)}
              />
            </Field>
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
        ) : !data.hasCredential ? (
          // No password to register with (D-226): the start is not
          // drawn, and the sentence says why.
          <p className="text-sub" data-testid="security-2fa-start-unavailable">
            {tAuth("security.twoFactorStartSsoUnavailable")}
          </p>
        ) : (
          <fetcher.Form
            key="start"
            method="post"
            action={action}
            className="flex flex-col gap-3"
            noValidate
            onSubmit={refuseEmptyStartPassword}
          >
            <input type="hidden" name="intent" value="enable-2fa" />
            {startAsksPassword ? (
              <Field
                label={tAuth("field.password")}
                hint={tAuth("security.twoFactorStartHint")}
                required
                error={twoFactorPasswordError}
                errorTestId="security-2fa-password-error"
              >
                <Input
                  ref={twoFactorPasswordRef}
                  type="password"
                  name="password"
                  autoComplete="current-password"
                  data-testid="security-2fa-password"
                  onChange={() => setTwoFactorPasswordError(null)}
                />
              </Field>
            ) : (
              // The form says it drew no field, so a send the session asks
              // again reads as a recheck, not as an empty field.
              <input type="hidden" name="passwordField" value="absent" />
            )}
            <div>
              <Button
                type="submit"
                variant="solid"
                busy={sending.intent === "enable-2fa"}
                disabled={busy}
                data-testid="security-2fa-start"
              >
                {tAuth("security.twoFactorStart")}
              </Button>
            </div>
          </fetcher.Form>
        )}
      </section>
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
        <AddPasskeyButton disabled={busy} onAdded={refresh} />
      </section>
    </div>
  );
}
