import {
  DRAFTING_MOMENTS,
  type DraftingMoment,
  defaultDraftingInstruction,
  draftingInstructionTextSchema,
  draftingMomentSchema,
} from "@matchwire/schema";
import { data } from "react-router";
import type { DraftingSettingsData } from "../components/settings/drafting-settings";
import { loadDraftingInstructions, saveDraftingInstruction } from "../drafting-instructions.server";
import { getInstance, getLocale } from "../i18n/i18next.server";
import { guardRead, guardTransport } from "../lib/transport-failure";
import { requireCandidateSession } from "../session.server";
import type { Route } from "./+types/api-settings-drafting";

/**
 * The CANDIDATE settings modal's drafting instructions tab wire (ADR-0235 §4,
 * D-087): the person's instruction in force per moment — their own text, or
 * the default in the request's locale — plus the defaults themselves for
 * restoring defaults, read by the modal's keyed fetcher; and ONE write, `save`, which
 * stores a moment's instruction through the `@matchwire/db` choke point.
 * A moment outside the vocabulary, or a text that is empty after trimming
 * or over the ceiling, is refused 400 with nothing written. Saving prepares
 * no draft: a standing card keeps its draft until the person empties the
 * box and presses Create draft (D-115). The personId always comes from the session. No default
 * export: this is wire, never a rendered page.
 */
export async function loader({ request, context }: Route.LoaderArgs) {
  const session = await requireCandidateSession(request);
  const locale = getLocale(context);
  const instructions = await loadDraftingInstructions(session.personId, locale);
  const defaults = Object.fromEntries(
    DRAFTING_MOMENTS.map((moment) => [moment, defaultDraftingInstruction(moment, locale)]),
  ) as Record<DraftingMoment, string>;
  return { instructions, defaults } satisfies DraftingSettingsData;
}

export async function action({ request, context }: Route.ActionArgs) {
  const session = await requireCandidateSession(request);
  const { t } = getInstance(context);
  const locale = getLocale(context);
  const form = await request.formData();
  const moment = draftingMomentSchema.safeParse(form.get("moment"));
  const instruction = draftingInstructionTextSchema.safeParse(form.get("instruction"));
  const isInvalidSubmission =
    form.get("_action") !== "save" || !moment.success || !instruction.success;
  if (isInvalidSubmission) {
    return data({ error: t("settings:drafting.invalidSubmission") }, { status: 400 });
  }
  await saveDraftingInstruction({
    personId: session.personId,
    moment: moment.data,
    instruction: instruction.data,
    locale,
  });
  return { ok: true as const, moment: moment.data };
}

/** A read cut off before the server's answer stays in the tab that reads it (D-295). */
export async function clientLoader({ serverLoader }: Route.ClientLoaderArgs) {
  return guardRead(serverLoader);
}

/** A send cut off before the server's verdict stays in the tab (D-248). */
export async function clientAction({ serverAction }: Route.ClientActionArgs) {
  return guardTransport(serverAction);
}
