import { getDb, organizations } from "@matchwire/db";
import { eq } from "drizzle-orm";
import { data } from "react-router";
import {
  changeStaffPassword,
  countStaffBackupCodes,
  deleteStaffPasskey,
  disableStaffTwoFactor,
  enableStaffTwoFactor,
  hasStaffCredential,
  listStaffPasskeys,
  openStaffTwoFactorSetup,
  reissueStaffBackupCodes,
  sealStaffTwoFactorSetup,
  staffTwoFactorStartAsksPassword,
  verifyStaffTwoFactorSetup,
} from "../auth/staff-actions.server";
import { getInstance } from "../i18n/i18next.server";
import { requireStaffSession } from "../staff-session.server";
import { guardRead, guardTransport } from "../lib/transport-failure";
import type { Route } from "./+types/api-org-settings-security";

/**
 * The staff settings modal's security tab: read = the viewer's
 * two-factor state, how many backup codes they still hold (a count only,
 * read for an enrolled viewer and null when it cannot be read), the
 * organization's requirement flag (the P9 face draws
 * no disable verb while it is on), whether the viewer holds a password (a
 * staff member created by single sign-on holds none and is shown a sentence
 * in place of the password change and the two-factor start),
 * whether the two-factor start asks for the password (the start's own rule,
 * docs/decisions/0273), and the registered passkeys; write = the
 * former `/org/security` page's intent vocabulary and server calls, moved
 * verbatim (`change-password` / `enable-2fa` / `activate-2fa` /
 * `disable-2fa` / `delete-passkey`), plus `reissue-backup-codes`
 * (a fresh set over the old one, shown once). Password change, TOTP
 * activation, and TOTP disable all ROTATE the current session, so the
 * returned headers MUST reach the browser — `data(..., { headers })`
 * carries the new cookie through the fetcher response (the candidate
 * `api-settings-security` shape); re-issuing backup codes rotates nothing. The ordinary staff gates run here exactly
 * as they ran on the page: the FORCED flows (first-password change, the
 * organization 2FA requirement for the unenrolled) stay on
 * `/org/onboarding`, so this surface never renders required×unenrolled.
 * No default export: this is wire, never a rendered page.
 */
export async function loader({ request }: Route.LoaderArgs) {
  const session = await requireStaffSession(request);
  const [org] = await getDb()
    .select({ required: organizations.requireStaffTwoFactor })
    .from(organizations)
    .where(eq(organizations.id, session.organizationId))
    .limit(1);
  return {
    twoFactorEnabled: session.twoFactorEnabled,
    twoFactorRequired: org?.required === true,
    hasCredential: await hasStaffCredential(session.authUserId),
    twoFactorStartAsksPassword: await staffTwoFactorStartAsksPassword(request),
    // Decrypting the stored set is the only way to count it, so the read is
    // paid once per open of the tab and only for an enrolled viewer.
    backupCodesRemaining: session.twoFactorEnabled
      ? await countStaffBackupCodes(session.authUserId)
      : null,
    passkeys: await listStaffPasskeys(session.authUserId),
  };
}

/** The disable form's empty refusal: the field's own, never the band. */
function emptyPassword(t: ReturnType<typeof getInstance>["t"]) {
  return data(
    { error: t("auth:errors.passwordRequired"), field: "password" as const },
    { status: 400 },
  );
}

export async function action({ request, context }: Route.ActionArgs) {
  const session = await requireStaffSession(request);
  const { t } = getInstance(context);
  const form = await request.formData();
  const intent = String(form.get("intent") ?? "");

  if (intent === "change-password") {
    // No confirm retype on the modal tab (the candidate face):
    // the wire sends current + new only. An empty field is that field's own
    // refusal (D-216 (g)), named in form order; the helper's all-fields
    // sentence stays its floor for other callers.
    const fields = {
      currentPassword: String(form.get("currentPassword") ?? ""),
      newPassword: String(form.get("newPassword") ?? ""),
    };
    const empty = (["currentPassword", "newPassword"] as const).find((f) => fields[f] === "");
    if (empty !== undefined) {
      return data({ error: t("auth:errors.passwordRequired"), field: empty }, { status: 400 });
    }
    const result = await changeStaffPassword(request, fields);
    if (!result.ok) return data({ error: result.error }, { status: result.status });
    // The session was ROTATED (revokeOtherSessions): hand the new cookie over.
    return data({ passwordChanged: true as const }, { headers: result.headers });
  }

  if (intent === "enable-2fa") {
    // Re-registration rides the same verb: better-auth's enable replaces the
    // TOTP row wholesale (new secret + new backup codes, `verified` carried
    // over), so an enabled account lands directly on the fresh QR — and the
    // old authenticator's codes stop working at once, exactly what the P9
    // copy warns (OQ4). Whether an empty password is refused is the
    // session's to say, inside the start (docs/decisions/0273), so a
    // re-registration is always asked; that refusal names the field and
    // renders under it (D-216 (g)), and a wrong password keeps the Banner.
    const result = await enableStaffTwoFactor(request, {
      password: String(form.get("password") ?? ""),
      passwordFieldSent: form.get("passwordField") !== "absent",
    });
    if (!result.ok) {
      return "field" in result
        ? data({ error: result.error, field: result.field }, { status: result.status })
        : data({ error: result.error }, { status: result.status });
    }
    // Enrollment hands over the QR material only: the backup codes ride the
    // ACTIVATION response, so they are shown once registration succeeded and
    // are worth saving. The seal is what the verification form
    // carries so a rejected code can redraw this same registration.
    const setupToken = await sealStaffTwoFactorSetup(session.authUserId, {
      totpUri: result.totpUri,
      backupCodes: [],
    });
    return data({ totpUri: result.totpUri, setupToken }, { headers: result.headers });
  }

  if (intent === "activate-2fa") {
    const code = String(form.get("code") ?? "").trim();
    // A rejected (or empty) code answers "same registration, wrong code":
    // the seal the form carried is opened and its QR material goes back, so
    // the tab keeps the registration on screen. Nothing is re-issued, and no
    // secret is read from storage (see `openStaffTwoFactorSetup`). A seal
    // that does not open leaves the old answer: the password step.
    const retry = async (status: number, codeError: string) => {
      const setupToken = form.get("setupToken");
      const kept = await openStaffTwoFactorSetup(session.authUserId, setupToken);
      return kept === null
        ? data({ error: t("auth:errors.totpInvalid") }, { status })
        : data({ totpUri: kept.totpUri, setupToken: String(setupToken), codeError }, { status });
    };
    // The empty code keeps the same shape (the no-JavaScript leg stays on
    // the registration) with the field's own sentence (D-226).
    if (code === "") return retry(400, t("auth:errors.codeRequired"));
    const result = await verifyStaffTwoFactorSetup(request, {
      code,
      authUserId: session.authUserId,
    });
    if (!result.ok) {
      if (result.codeRejected) return retry(result.status, t("auth:security.twoFactorCodeRetry"));
      return data({ error: result.error }, { status: result.status });
    }
    // The session was ROTATED: hand the new cookie to the browser.
    return data(
      { activated: true as const, backupCodes: result.backupCodes },
      { headers: result.headers },
    );
  }

  if (intent === "disable-2fa") {
    const password = String(form.get("password") ?? "");
    if (password === "") return emptyPassword(t);
    const result = await disableStaffTwoFactor(request, { password });
    if (!result.ok) return data({ error: result.error }, { status: result.status });
    return data({ disabled: true as const }, { headers: result.headers });
  }

  if (intent === "reissue-backup-codes") {
    const password = String(form.get("password") ?? "");
    // The re-issue field is drawn BESIDE the disable field on the enabled
    // face, so its empty refusal names its own field (D-216 (g)), never the
    // shared `password` the one-at-a-time forms answer to.
    if (password === "") {
      return data(
        { error: t("auth:errors.passwordRequired"), field: "reissuePassword" as const },
        { status: 400 },
      );
    }
    const result = await reissueStaffBackupCodes(request, { password });
    if (!result.ok) return data({ error: result.error }, { status: result.status });
    // The new set is shown ONCE, here; no session rotation, so no headers.
    return data({ reissued: true as const, backupCodes: result.backupCodes });
  }

  if (intent === "delete-passkey") {
    const id = String(form.get("id") ?? "");
    if (id === "") return data({ error: t("auth:errors.passkeyDeleteFailed") }, { status: 400 });
    const result = await deleteStaffPasskey(request, { id });
    if (!result.ok) return data({ error: result.error }, { status: result.status });
    return data({ passkeyDeleted: true as const });
  }

  return data({ error: t("org:errors.unknownAction") }, { status: 400 });
}

/** A read cut off before the server's answer stays in the tab that reads it (D-295). */
export async function clientLoader({ serverLoader }: Route.ClientLoaderArgs) {
  return guardRead(serverLoader);
}

/** A send cut off before the server's verdict stays in the face (D-248). */
export async function clientAction({ serverAction }: Route.ClientActionArgs) {
  return guardTransport(serverAction);
}
