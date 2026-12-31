import { getDb, searchOccupationsSemantic } from "@matchwire/db";
import { EMBEDDING_MODEL, embedTexts } from "@matchwire/rag";
import type { OccupationSemanticHitWire } from "@matchwire/schema";
import { resolveLocale } from "../i18n/locale";
import { guardRead } from "../lib/transport-failure";
import { requireFullStaff } from "../org.server";
import type { Route } from "./+types/api-occupation-suggestions";

/**
 * GET-only occupation suggestions for a job title, read by the
 * brief editor's occupation field. The whole title is the query: embedded
 * ONCE through the rag seam and read through the one meaning-based choke
 * (`searchOccupationsSemantic`, ADR-0237 Decision 2 — the same door
 * `/api/occupations` and MCP `search_occupations` answer), so the employer's
 * candidates come from the same table as the candidate's, named in the
 * viewer's language, exact display-name matches first, and only rows the
 * tidy admitted — an untidied user-added row is in nobody's suggestions. No
 * LLM (product canon §4): the posting's prose is never read, and an
 * embedding is a transformation, not a judgement. Staff-only behind the same
 * gate as the job switcher: the row is an employer surface, and a candidate
 * session never has a job title. Nothing is written. The choke's blank-title
 * short-circuit passes through (`[]`, no seam, no database), and its
 * `exact_only` degradation is answered as its rows alone — the row has no
 * wording for the mode, so the mode is not on the wire. The response echoes
 * the title it answered so the editor can drop a stale reply.
 *
 * The title is the only thing that changes the answer a page can see, and the
 * editor reads when the title changes: the route sits out the page's re-reads
 * with the rule the typed fields' routes share, so a write on the page or a
 * clock's pass does not ask the embedder for the same title again.
 */

/** How many candidates one title yields at most — one readable row, not a list; inside the choke's 1..40. */
const OCCUPATION_SUGGESTION_LIMIT = 5;

export async function loader({ request, context }: Route.LoaderArgs) {
  await requireFullStaff(request, context);
  const title = new URL(request.url).searchParams.get("title") ?? "";
  const { hits } = await searchOccupationsSemantic(getDb(), {
    query: title,
    locale: resolveLocale(request),
    limit: OCCUPATION_SUGGESTION_LIMIT,
    embed: embedTexts,
    model: EMBEDDING_MODEL,
  });
  // The wire projection: the choke's distance stays on the server. The
  // per-hit return type is spelled so excess-property checking runs on the
  // projection — the schema's hit type is the pin.
  return {
    title,
    hits: hits.map(({ id, name, exact }): OccupationSemanticHitWire => ({ id, name, exact })),
  };
}

/** A read cut off before the server's answer leaves the editor without a row of candidates (D-295). */
export async function clientLoader({ serverLoader }: Route.ClientLoaderArgs) {
  return guardRead(serverLoader);
}

export async function action() {
  return new Response(null, { status: 405, headers: { Allow: "GET" } });
}

export { shouldRevalidateTypedSuggestions as shouldRevalidate } from "../lib/typed-suggestion-revalidate";
