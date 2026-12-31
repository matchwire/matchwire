import { proposalRefusalTextPoint } from "@matchwire/edition";
import type { TFunction } from "i18next";
import { proposalRefusalLabel, refusalLabel } from "./components/intent-labels";
import { webFragmentText } from "./edition-web-fragment.server";

/**
 * The sentence the employer reads when a proposal is refused — the 409 or
 * 400 body of the candidate page's and the chat's `propose` action. Resolved
 * here, in server code, because the text point is asked through
 * ./edition-web-fragment.server and the label module is one the browser
 * loads too.
 *
 * A refusal the one question RELAYED (`relayed`) carries a reason word only
 * the module knows: the point `proposal.refusal` is asked for the reader's
 * language's sentence, with the word and the request's translator, and the
 * generic sentence — the word verbatim inside it — stands in when the build
 * has no fragment there or the fragment has no words for the word. The
 * point is handed the word and the translator and nothing else: a relayed
 * refusal's sentence is one per word. The core's own refusals never reach the
 * point — a module cannot reword what the core says.
 */
export function proposalRefusalMessage(
  t: TFunction,
  refusal: { readonly refused: string; readonly terms?: boolean; readonly relayed?: boolean },
): string {
  if (refusal.relayed === true) {
    return (
      webFragmentText(proposalRefusalTextPoint, { reason: refusal.refused, t }) ??
      refusalLabel(t, refusal.refused)
    );
  }
  return proposalRefusalLabel(t, refusal.refused, refusal.terms === true);
}
