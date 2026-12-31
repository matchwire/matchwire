import { getDb, getPersonName } from "@matchwire/db";
import { personDisplayNameSchema, timeZoneSchema } from "@matchwire/schema";
import { isStorageConfigured } from "@matchwire/storage";
import { data } from "react-router";
import { getStaffAuth } from "../auth/staff.server";
import { removeAvatar, uploadAvatar } from "../avatar.server";
import { getInstance } from "../i18n/i18next.server";
import { savePersonNameForStaff } from "../staff-account.server";
import { getStaffTimeZone, saveTimeZoneForStaff } from "../staff-availability.server";
import { requireStaffSession } from "../staff-session.server";
import { guardRead, guardTransport } from "../lib/transport-failure";
import type { Route } from "./+types/api-org-settings-account";

/**
 * The staff settings modal's account tab: read = the identity
 * row's email, the avatar storage degrade flag, and the staff member's
 * saved time zone (its ONE home since the `/org/availability` seat was
 * retired); write = the
 * candidate account tab's exact `_action` vocabulary (`save-time-zone` /
 * `upload-avatar` / `delete-avatar`) over the staff session's person, so
 * the shared `AccountSettings` body posts here unmodified — plus the ONE
 * staff-only verb, `save-name` (ADR-0188): the staff member's display name,
 * one free-form string parsed through the shared display-name contract,
 * written through the profile choke (`savePersonNameForStaff`) and mirrored
 * best-effort into the staff auth bookkeeping name (the candidate side's
 * one-way sync, mirrored). The loader hands the tab the current name to
 * prefill the row from (`getPersonName`, the header pill's own read); the
 * candidate wire never carries it (a candidate's name is profile material). The avatar
 * verbs reuse the person-scoped `uploadAvatar`/`removeAvatar` chokes
 * verbatim (ADR-0157 — the staff extension is self-display only), with
 * the same closed error vocabulary and status mapping as
 * `api-settings-account`. The display URL is deliberately NOT read here —
 * the tab renders shell identity's presign (the staff header pill's own),
 * which a fetcher save's revalidation refreshes. No default export: this
 * is wire, never a rendered page.
 */
export async function loader({ request }: Route.LoaderArgs) {
  const session = await requireStaffSession(request);
  const [timeZone, name] = await Promise.all([
    getStaffTimeZone(session.personId),
    getPersonName(getDb(), session.personId),
  ]);
  return {
    email: session.email,
    avatarStorageConfigured: isStorageConfigured(),
    timeZone,
    name: name ?? "",
  };
}

/**
 * One-way best-effort sync of the composed name into the staff auth user's
 * bookkeeping `name` (the candidate realm's `/profile` helper, mirrored):
 * `persons.name` stays the source of truth, and a sync failure never fails
 * the save that already committed.
 */
async function syncStaffAuthUserName(request: Request, name: string): Promise<void> {
  try {
    await getStaffAuth().api.updateUser({ body: { name }, headers: request.headers });
  } catch (error) {
    console.warn("account: staff auth user.name sync failed — name save stands", error);
  }
}

export async function action({ request, context }: Route.ActionArgs) {
  const session = await requireStaffSession(request);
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
    const result = await saveTimeZoneForStaff({
      personId: session.personId,
      timeZone: parsed.data,
    });
    if ("refused" in result) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    return { ok: true as const };
  }

  if (intent === "save-name") {
    const raw = form.get("name");
    if (typeof raw !== "string") {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    if (raw.trim() === "") {
      return data({ error: t("settings:account.nameRequired") }, { status: 400 });
    }
    const parsed = personDisplayNameSchema.safeParse(raw);
    if (!parsed.success) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    const result = await savePersonNameForStaff({ personId: session.personId, name: parsed.data });
    if ("refused" in result) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    await syncStaffAuthUserName(request, result.name);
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

  return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
}

/** A read cut off before the server's answer stays in the tab that reads it (D-295). */
export async function clientLoader({ serverLoader }: Route.ClientLoaderArgs) {
  return guardRead(serverLoader);
}

/** A send cut off before the server's verdict stays in the face (D-248). */
export async function clientAction({ serverAction }: Route.ClientActionArgs) {
  return guardTransport(serverAction);
}
