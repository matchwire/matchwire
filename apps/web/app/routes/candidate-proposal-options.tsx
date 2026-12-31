import { UUID_PATTERN } from "@matchwire/schema";
import { data } from "react-router";
import { getInstance } from "../i18n/i18next.server";
import {
  loadProposalOptionsForPerson,
  loadProposalTermsOptionForPerson,
  type RoomProposalOption,
  type RoomProposalTermsOption,
} from "../intent.server";
import { guardRead } from "../lib/transport-failure";
import { requireFullStaff } from "../org.server";
import type { Route } from "./+types/candidate-proposal-options";

/**
 * The proposal picker's material as a resource: the SAME rows
 * the candidate detail page's picker reads (`loadProposalOptionsForPerson`,
 * every published job of the organization with the write's gates mirrored
 * read-only) plus the terms row, read once when a matched candidate's card
 * or band row opens its picker — never for every card on a page. No
 * assessment fold (the card's fit chips already say the match); the wire
 * carries the picker's rows alone. A malformed id, one's own page and a
 * person outside the premise all read one empty picker. No default export:
 * this is wire, never a rendered page.
 */
export async function loader({ request, params, context }: Route.LoaderArgs) {
  const session = await requireFullStaff(request, context);
  const { t } = getInstance(context);
  if (!UUID_PATTERN.test(params.personId)) {
    throw data(t("candidates:candidateDetail.notFound"), { status: 404 });
  }
  const orgContext = { organizationId: session.organizationId };
  const isSelf = params.personId === session.personId;
  const [options, terms]: [RoomProposalOption[], RoomProposalTermsOption | null] = isSelf
    ? [[], null]
    : await Promise.all([
        loadProposalOptionsForPerson(orgContext, session.personId, {
          personId: params.personId,
          profile: null,
        }),
        loadProposalTermsOptionForPerson(orgContext, session.personId, {
          personId: params.personId,
        }),
      ]);
  return { options, terms };
}

/** A read cut off before the server's answer stays in the open picker (D-295). */
export async function clientLoader({ serverLoader }: Route.ClientLoaderArgs) {
  return guardRead(serverLoader);
}

// A selection move of the hosting surface re-reads nothing here — the decision card keeps this read resident once its picker opened, and a
// navigation waits for every read it carries.
export { shouldRevalidateResidentRead as shouldRevalidate } from "../lib/selection-revalidate";
