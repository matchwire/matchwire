import { QRCodeSVG } from "qrcode.react";
import { type FormEvent, type ReactNode, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Form } from "react-router";
import { Button, buttonVariants } from "../ui/button";
import { Disclosure, DisclosureContent, DisclosureTrigger } from "../ui/disclosure";
import { Field } from "../ui/field";
import { Input } from "../ui/input";
import { useFieldRefusal } from "../ui/use-field-refusal";

/**
 * The TOTP enrollment block both staff surfaces render (the settings modal's
 * security tab, /org/onboarding): scan the QR, fall back to the typed key,
 * confirm with the first code. The otpauth URI itself is never shown — it is
 * a machine string, and asking a person to copy it onto a phone is what this
 * replaces. The manual fallback shows the Base32 secret ONLY:
 * authenticator apps take the account name from what the person types, and
 * spaces in the displayed grouping are ignored on input.
 *
 * A rejected code keeps this block on screen with the SAME QR and key: the
 * verification form carries `setupToken` — the server's opaque seal over the
 * material this block was drawn from — and the action opens it and hands the
 * material back beside `codeError`. The block is drawn from a POST response,
 * so without that carrier the no-JavaScript leg would fall back to the
 * password step — and starting over mints a NEW secret, silently voiding the
 * entry the person just added to their app. The seal is ciphertext: the
 * secret itself never rides a request body.
 *
 * `testIdPrefix` keeps each host's existing probe vocabulary
 * (`security-*` / `onboarding-*`). The form plumbing mirrors
 * `PasswordChangeForm`: a fetcher's Form and a resource-route action for
 * overlay hosts, an in-page save rail's submit handler for page hosts, the
 * navigating Form by default. The empty code is refused HERE before the
 * send (D-226): the form wears `noValidate`, the catalog's sentence sits
 * under the code field and the focus stays there; `codeError` is the
 * action's sentence for the same field, arriving with `answer` (the object
 * whose identity marks an arrival) and clearing as the person types.
 */

export type TwoFactorTestIdPrefix = "security" | "onboarding" | "security-setup";

/** Authenticator apps ignore spacing; grouping is purely for typing accuracy. */
function groupSecret(secret: string): string {
  return (secret.match(/.{1,4}/g) ?? [secret]).join(" ");
}

/** The Base32 secret carried by the otpauth URI, or null if it is malformed. */
function secretOf(totpUri: string): string | null {
  try {
    return new URL(totpUri).searchParams.get("secret");
  } catch {
    return null;
  }
}

/** Client-side copy — SSR-safe (the click handler only runs in the browser). */
function CopyButton({
  value,
  label,
  copiedLabel,
  testId,
}: {
  value: string;
  label: string;
  copiedLabel: string;
  testId: string;
}) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      size="sm"
      variant="outline"
      data-testid={testId}
      onClick={() => {
        void navigator.clipboard?.writeText(value).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 2000);
        });
      }}
    >
      {copied ? copiedLabel : label}
    </Button>
  );
}

export function TwoFactorSetup({
  totpUri,
  busy,
  sending = false,
  testIdPrefix,
  FormComponent = Form,
  action,
  onSubmit,
  manualKeyDefaultOpen = false,
  codeError = null,
  answer,
  setupToken = null,
  children,
}: {
  totpUri: string;
  busy: boolean;
  /** The activation's own send is in flight: the pressed hand spins and keeps focus (§8). */
  sending?: boolean;
  testIdPrefix: TwoFactorTestIdPrefix;
  /** A fetcher's `Form` for overlay hosts; defaults to the navigating Form. */
  FormComponent?: typeof Form;
  action?: string;
  /** An in-page save rail's `submitSave` for hosts that stay on the page. */
  onSubmit?: (event: FormEvent<HTMLFormElement>) => boolean;
  /**
   * Radix cannot expand without JavaScript, and this block is drawn from a
   * POST response — there is no link that reopens it. The gate surface
   * (`/org/onboarding`) therefore starts expanded: someone who cannot scan
   * and has no JavaScript would otherwise be walled out of the product.
   */
  manualKeyDefaultOpen?: boolean;
  /** The last code was rejected: shown under the code field, never in a page band. */
  codeError?: string | null;
  /** The action's answer (`actionData`, a fetcher's data): its identity marks an arrival. */
  answer?: unknown;
  /** The server's seal over this registration; carried so a rejected code redraws it. */
  setupToken?: string | null;
  /** Rendered between the manual key and the verification form. */
  children?: ReactNode;
}) {
  const { t } = useTranslation("auth");
  const secret = secretOf(totpUri);
  const [error, setError] = useFieldRefusal(codeError, answer);
  const codeRef = useRef<HTMLInputElement>(null);
  const refuseEmptyCode = (event: FormEvent<HTMLFormElement>) => {
    if ((codeRef.current?.value ?? "").trim() !== "") {
      // The host's rail owns the send from here; the default Form posts otherwise.
      onSubmit?.(event);
      return;
    }
    event.preventDefault();
    setError(t("errors.codeRequired"));
    codeRef.current?.focus();
  };

  return (
    <div className="flex flex-col gap-4">
      <p className="m-0 text-sub">{t("security.twoFactorScanLead")}</p>
      {/* The QR keeps the library's black-on-white default in both themes:
          scanners need dark modules on a light quiet zone, so this is a
          machine-readable image rather than a themed surface. The 4-module
          margin is the spec's quiet zone, carried INSIDE the image so the
          surrounding surface (dark in the dark theme) cannot eat it. */}
      <div
        className="self-start rounded-input bg-surface p-2"
        data-testid={`${testIdPrefix}-totp-qr`}
      >
        <QRCodeSVG
          value={totpUri}
          size={192}
          marginSize={4}
          level="M"
          title={t("security.twoFactorQrTitle")}
        />
      </div>
      {secret !== null ? (
        <Disclosure defaultOpen={manualKeyDefaultOpen}>
          <DisclosureTrigger data-testid={`${testIdPrefix}-totp-manual-toggle`}>
            {t("security.twoFactorManualToggle")}
          </DisclosureTrigger>
          <DisclosureContent className="mt-2 flex flex-col items-start gap-2">
            <p className="m-0 text-sub">{t("security.twoFactorManualLead")}</p>
            <code
              className="block rounded-input bg-ink-tint px-3 py-2 text-fg text-meta"
              data-testid={`${testIdPrefix}-totp-secret`}
            >
              {groupSecret(secret)}
            </code>
            <CopyButton
              value={secret}
              label={t("security.twoFactorSecretCopy")}
              copiedLabel={t("security.twoFactorSecretCopied")}
              testId={`${testIdPrefix}-totp-secret-copy`}
            />
          </DisclosureContent>
        </Disclosure>
      ) : null}
      {children}
      <FormComponent
        method="post"
        action={action}
        className="flex flex-col gap-3"
        noValidate
        onSubmit={refuseEmptyCode}
      >
        <input type="hidden" name="intent" value="activate-2fa" />
        {setupToken === null ? null : <input type="hidden" name="setupToken" value={setupToken} />}
        <Field
          label={t("totp.code")}
          hint={t("totp.codeHint")}
          error={error}
          errorTestId={`${testIdPrefix}-2fa-code-error`}
          required
        >
          <Input
            ref={codeRef}
            type="text"
            name="code"
            inputMode="numeric"
            autoComplete="one-time-code"
            invalid={error !== null}
            data-testid={`${testIdPrefix}-2fa-code`}
            onChange={() => setError(null)}
          />
        </Field>
        <div>
          <Button
            type="submit"
            variant="solid"
            busy={sending}
            disabled={busy}
            data-testid={`${testIdPrefix}-2fa-activate`}
          >
            {t("security.twoFactorActivate")}
          </Button>
        </div>
      </FormComponent>
    </div>
  );
}

/**
 * The one-time backup codes, with both saving hands the surveyed products
 * offer (copy for a password manager, download for a file). The download is
 * a plain anchor over a data: URI, so it survives the no-JavaScript leg the
 * copy button cannot. `lead` is the host's own sentence: the settings
 * surfaces show these AFTER activation ("this screen will not show them
 * again"), the gate surface BEFORE it ("save these first").
 */
export function TwoFactorBackupCodes({
  codes,
  lead,
  testIdPrefix,
}: {
  codes: string[];
  lead: string;
  testIdPrefix: TwoFactorTestIdPrefix;
}) {
  const { t } = useTranslation("auth");
  const text = codes.join("\n");
  return (
    <div className="flex flex-col items-start gap-2" data-testid={`${testIdPrefix}-backup-block`}>
      <p className="m-0 text-sub">{lead}</p>
      <code
        className="block whitespace-pre-wrap rounded-input bg-ink-tint px-3 py-2 text-fg text-meta"
        data-testid={`${testIdPrefix}-backup-codes`}
      >
        {text}
      </code>
      <div className="flex flex-wrap gap-2">
        <CopyButton
          value={text}
          label={t("security.twoFactorBackupCopy")}
          copiedLabel={t("security.twoFactorBackupCopied")}
          testId={`${testIdPrefix}-backup-codes-copy`}
        />
        <a
          className={buttonVariants({ variant: "outline", size: "sm" })}
          href={`data:text/plain;charset=utf-8,${encodeURIComponent(text)}`}
          download="matchwire-backup-codes.txt"
          data-testid={`${testIdPrefix}-backup-codes-download`}
        >
          {t("security.twoFactorBackupDownload")}
        </a>
      </div>
    </div>
  );
}
