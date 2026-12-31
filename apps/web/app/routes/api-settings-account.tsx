import { timeZoneSchema } from "@matchwire/schema";
import { isStorageConfigured } from "@matchwire/storage";
import { data } from "react-router";
import {
  candidatePhoneDeleteAsksPassword,
  deleteCandidatePhone,
} from "../auth/candidate-actions.server";
import { getCandidateTimeZone, saveTimeZoneForPerson } from "../availability.server";
import { removeAvatar, uploadAvatar } from "../avatar.server";
import { getInstance } from "../i18n/i18next.server";
import {
  cancelPhoneForPerson,
  loadPhoneView,
  type PhoneView,
  phoneErrorStatus,
  registerPhoneContactForPerson,
  resendPhoneForPerson,
  startPhoneForPerson,
  verifyPhoneForPerson,
} from "../phone.server";
import { guardRead, guardTransport } from "../lib/transport-failure";
import { requireCandidateSession } from "../session.server";
import type { Route } from "./+types/api-settings-account";

/**
 * The settings modal's account tab: read = the identity row's email plus
 * the avatar storage degrade flag (unconfigured omits the whole block);
 * write = the avatar verbs, moved off `/profile` with their semantics
 * intact. The cropped avatar arrives as one multipart file;
 * validation is server-side (rate limit → storage gate → size → magic
 * bytes → declared dimensions) with the closed error vocabulary rendered
 * per code. The display URL is deliberately NOT read here — the tab
 * renders shell identity's presign (the header chip's own), which a
 * fetcher save's revalidation refreshes. No default export: this is wire,
 * never a rendered page.
 */
/** The phone row's read: the view, plus whether its delete asks for the password (D-015). */
async function loadPhoneRow(
  personId: string,
): Promise<PhoneView & { deleteAsksPassword: boolean }> {
  return {
    ...(await loadPhoneView(personId)),
    deleteAsksPassword: await candidatePhoneDeleteAsksPassword(personId),
  };
}

export async function loader({ request }: Route.LoaderArgs) {
  const session = await requireCandidateSession(request);
  return {
    email: session.email,
    avatarStorageConfigured: isStorageConfigured(),
    timeZone: await getCandidateTimeZone(session.personId),
    phone: await loadPhoneRow(session.personId),
  };
}

export async function action({ request, context }: Route.ActionArgs) {
  const session = await requireCandidateSession(request);
  const { t } = getInstance(context);
  const form = await request.formData();
  const intent = form.get("_action");

  if (intent === "save-time-zone") {
    const raw = form.get("timeZone");
    if (typeof raw !== "string") {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    const parsed =
      raw === "" ? { success: true as const, data: null } : timeZoneSchema.safeParse(raw);
    if (!parsed.success) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    const result = await saveTimeZoneForPerson({
      personId: session.personId,
      timeZone: parsed.data,
    });
    if ("refused" in result) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    return { ok: true as const };
  }

  if (intent === "upload-avatar") {
    const file = form.get("avatar");
    if (!(file instanceof File) || file.name === "") {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    const result = await uploadAvatar(session.personId, {
      size: file.size,
      bytes: new Uint8Array(await file.arrayBuffer()),
    });
    if (!result.ok) {
      const status =
        result.error === "rate_limited" ? 429 : result.error === "upload_failed" ? 502 : 400;
      return data({ error: t(`settings:avatar.error.${result.error}`) }, { status });
    }
    return { ok: true as const };
  }

  if (intent === "delete-avatar") {
    const removed = await removeAvatar(session.personId);
    if (!removed.ok) {
      // Object-first delete refused (the materials-shelf posture): the ref
      // survives and the block offers the same delete again — never a
      // silent orphan.
      const status = removed.error === "object_delete_failed" ? 502 : 400;
      return data({ error: t(`settings:avatar.deleteError.${removed.error}`) }, { status });
    }
    return { ok: true as const };
  }

  if (intent === "phone-start") {
    const callingCode = form.get("countryCode");
    const nationalNumber = form.get("phoneNumber");
    if (typeof callingCode !== "string" || typeof nationalNumber !== "string") {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    // The route determines contact use. Do not let a form field change the purpose of a
    // phone verification.
    const result = await startPhoneForPerson({
      personId: session.personId,
      callingCode,
      nationalNumber,
      contactUse: true,
    });
    if (!result.ok) {
      const status = phoneErrorStatus(result.error);
      return data({ error: t(`settings:phone.error.${result.error}`) }, { status });
    }
    return { ok: true as const };
  }

  if (intent === "phone-resend") {
    const result = await resendPhoneForPerson(session.personId);
    if (!result.ok) {
      const status = phoneErrorStatus(result.error);
      return data({ error: t(`settings:phone.error.${result.error}`) }, { status });
    }
    return { ok: true as const };
  }

  if (intent === "phone-verify") {
    const code = form.get("code");
    if (typeof code !== "string") {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    const result = await verifyPhoneForPerson({ personId: session.personId, code });
    if (!result.ok) {
      return data({ error: t(`settings:phone.error.${result.error}`) }, { status: 400 });
    }
    return { ok: true as const };
  }

  if (intent === "phone-register-contact") {
    const result = await registerPhoneContactForPerson(session.personId);
    if (!result.ok) {
      return data({ error: t(`settings:phone.error.${result.error}`) }, { status: 400 });
    }
    return { ok: true as const };
  }

  if (intent === "phone-cancel") {
    await cancelPhoneForPerson(session.personId);
    return { ok: true as const };
  }

  if (intent === "phone-delete") {
    // With two-factor on, a password holder confirms the delete with the
    // password (D-015, docs/decisions/0273): a refusal of it names the field.
    const password = form.get("password");
    const result = await deleteCandidatePhone(request, {
      personId: session.personId,
      password: typeof password === "string" ? password : "",
    });
    if (!result.ok) {
      return data(
        { error: result.error, ...(result.field === undefined ? {} : { field: result.field }) },
        { status: result.status },
      );
    }
    return { ok: true as const };
  }

  return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
}

/** A read cut off before the server's answer stays in the tab that reads it (D-295). */
export async function clientLoader({ serverLoader }: Route.ClientLoaderArgs) {
  return guardRead(serverLoader);
}

/** A send cut off before the server's verdict stays in the tab (D-248). */
export async function clientAction({ serverAction }: Route.ClientActionArgs) {
  return guardTransport(serverAction);
}
