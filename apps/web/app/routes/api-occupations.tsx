import {
  createOccupationFromText,
  getDb,
  type OccupationLocale,
  OccupationTextInvalidError,
  searchOccupationsSemantic,
} from "@matchwire/db";
import { EMBEDDING_MODEL, embedTexts } from "@matchwire/rag";
import type { OccupationSearchResultWire, OccupationSemanticHitWire } from "@matchwire/schema";
import { data } from "react-router";
import { resolveLocale } from "../i18n/locale";
import { guardRead, guardTransport } from "../lib/transport-failure";
import { getCandidateSession } from "../session.server";
import { getStaffSession } from "../staff-session.server";
import type { Route } from "./+types/api-occupations";

/**
 * The occupation resource route for both candidate and staff sessions: GET
 * is the typeahead, POST is "add as typed" (ADR-0237 Decision 3).
 * The vocabulary is global collector data but remains an authenticated
 * product surface. GET answers the ONE meaning-based choke
 * (`searchOccupationsSemantic`, ADR-0237 Decision 2 — the same door MCP
 * `search_occupations` reads): the typed text is embedded once through the
 * rag seam, exact display-name matches come first, every hit is named in the
 * viewer's language, and the answer is the schema's `{ mode, hits }` wire
 * shape (`occupationSearchResultSchema`, which the combobox parses). The
 * choke owns the empty-query short-circuit, the tidied-rows-only exclusion
 * and the `exact_only` degradation when no embedding can be made; nothing
 * here writes. `createOccupationFromText` owns the row a typed word becomes
 * and hands its number back at once (no LLM, no embedding — the nightly tidy
 * does that, and until then the row is in nobody else's suggestions).
 * Occupation codes are predicates only; this route does not affect ranking
 * (ADR-0072, ADR-0104).
 */

/** Query limit bounds shared with the occupation search choke point. */
const LIMIT_MIN = 1;
const LIMIT_MAX = 20;
const LIMIT_DEFAULT = 10;

/**
 * Maps the UI locale to the occupation vocabulary locale. `OccupationLocale`
 * is derived from the same `SUPPORTED_LOCALES` canon the UI resolves against
 * (`@matchwire/schema`), so the resolution passes through unchanged.
 */
function toOccupationLocale(request: Request): OccupationLocale {
  return resolveLocale(request);
}

function clampLimit(raw: string | null): number {
  if (raw === null || raw === "") return LIMIT_DEFAULT;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return LIMIT_DEFAULT;
  return Math.min(LIMIT_MAX, Math.max(LIMIT_MIN, Math.trunc(parsed)));
}

/** The two-realm gate both methods share: a staff session or a candidate session, else 401. */
async function requireEitherSession(request: Request): Promise<void> {
  const staff = await getStaffSession(request);
  const candidate = staff === null ? await getCandidateSession(request) : null;
  if (staff === null && candidate === null) {
    throw data({ error: "unauthorized" }, { status: 401 });
  }
}

export async function loader({ request }: Route.LoaderArgs) {
  await requireEitherSession(request);
  const url = new URL(request.url);
  const query = url.searchParams.get("q") ?? "";
  const { mode, hits } = await searchOccupationsSemantic(getDb(), {
    query,
    locale: toOccupationLocale(request),
    limit: clampLimit(url.searchParams.get("limit")),
    embed: embedTexts,
    model: EMBEDDING_MODEL,
  });
  // The wire projection: the choke's distance stays on the server (it
  // orders; it means nothing to the person). The per-hit return type is
  // spelled so excess-property checking runs on the projection — the
  // schema's type is the pin.
  const result: OccupationSearchResultWire = {
    mode,
    hits: hits.map(({ id, name, exact }): OccupationSemanticHitWire => ({ id, name, exact })),
  };
  return result;
}

/** A read cut off before the server's answer stays in the field that asked (D-295). */
export async function clientLoader({ serverLoader }: Route.ClientLoaderArgs) {
  return guardRead(serverLoader);
}

/** Read when its field is typed in, never on a page's re-read. */
export { shouldRevalidateTypedSuggestions as shouldRevalidate } from "../lib/typed-suggestion-revalidate";

/** What "add as typed" hands back: the row's number, the typed word, and whether this call made the row. */
export interface CreateOccupationResponse {
  id: string;
  name: string;
  created: boolean;
}

/**
 * POST a form body `text=<word>` → 200 `{ id, name, created }`. A form, not
 * JSON: the root content-type gate admits only the two form media types
 * (ADR-0077) and exempts JSON handlers one by one for nested documents; one
 * typed word is a form field. Three ways the word can fail to become a chip,
 * three seats (D-248):
 *
 * - The refusal (400 `invalid_text`) is RETURNED with its status, never
 *   thrown: the combobox reads it as "no chip" and stays quiet (the person
 *   does not see the failure and may simply type again). `guardTransport`
 *   passes a returned answer through untouched.
 * - A missing session (401) is THROWN: the session is gone, which is a
 *   verdict, and the page's error boundary is where that belongs.
 * - A send cut off before any verdict (the fetch's `TypeError`, a 5xx) is a
 *   write the router submitted, so this module is `guarded` in the write
 *   ledger (`write-transport-coverage.test.ts`): the `clientAction` below
 *   answers `{ transportFailed: true }` into the face instead of letting the
 *   failure unmount the host page through its boundary. The combobox adds no
 *   chip for that answer either; the host page's own `SendFailedBanner`
 *   says it as "another hand" (`useSendFailed`), and typing the word again
 *   is the retry.
 *
 * A body that is not a form, or carries no `text` field, is "nothing typed".
 */
export async function action({ request }: Route.ActionArgs) {
  if (request.method !== "POST") {
    return new Response(null, { status: 405, headers: { Allow: "GET, POST" } });
  }
  await requireEitherSession(request);
  const form = await request.formData().catch(() => null);
  const field = form?.get("text");
  const text = typeof field === "string" ? field : "";
  try {
    const result: CreateOccupationResponse = await createOccupationFromText(getDb(), { text });
    return result;
  } catch (error) {
    if (error instanceof OccupationTextInvalidError) {
      return data({ error: "invalid_text", reason: error.reason }, { status: 400 });
    }
    throw error;
  }
}

/** A send cut off before the server's verdict stays in the host page (D-248). */
export async function clientAction({ serverAction }: Route.ClientActionArgs) {
  return guardTransport(serverAction);
}
