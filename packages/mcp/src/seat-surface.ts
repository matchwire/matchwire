import { type Database, getOrgMembership } from "@matchwire/db";
import { type ResolvedViewer, toolCredentialOf } from "./auth";
import { employerViewer } from "./employer-viewer";

/**
 * Which listing and which first instructions a connection is SHOWN
 * (ADR-0105, ADR-0091): `"evaluator"` for an employer credential bound to a
 * person whose seat is the evaluator's right now, `"full"` for everybody else
 * — admin and member, an unbound key, the candidate face.
 *
 * Presentation only. What a call may do is decided per call by `seatRefusal`
 * (`tool.ts`), which reads the roster itself and never this value: every tool
 * stays registered on either surface, so a name the evaluator listing leaves
 * out still answers `seat_restricted` when called.
 */
export type SeatSurface = "full" | "evaluator";

/**
 * The seat a caller is shown the server by: one roster read for an employer
 * credential bound to a person, nothing for anyone else.
 *
 * A roster that cannot be read answers `"full"`, the wide surface: this
 * decides what is shown, and narrowing the listing on a failed read would say
 * "evaluator" about a person nobody read. The calls behind the wide listing
 * are still refused one by one.
 */
export async function readSeatSurface(
  db: Database | (() => Database),
  resolved: ResolvedViewer,
): Promise<SeatSurface> {
  const { personId, realm } = toolCredentialOf(resolved);
  if (realm !== "employer" || personId === null) return "full";
  try {
    // A lazy handle is opened in here too: a database that cannot be reached
    // at all is one more roster that could not be read.
    const handle = typeof db === "function" ? db() : db;
    const membership = await getOrgMembership(handle, employerViewer(resolved.viewer), {
      personId,
    });
    return membership?.role === "evaluator" ? "evaluator" : "full";
  } catch {
    return "full";
  }
}

/** The requests whose answer differs by seat: the first instructions, in either family of revisions, and the listing. */
const SURFACE_METHODS: readonly unknown[] = ["initialize", "server/discover", "tools/list"];

/** Whether a JSON-RPC body (one message or a batch) asks for the instructions or the listing. */
function asksForSurface(body: unknown): boolean {
  return (Array.isArray(body) ? body : [body]).some(
    (message) =>
      typeof message === "object" &&
      message !== null &&
      SURFACE_METHODS.includes((message as { method?: unknown }).method),
  );
}

/**
 * The seat surface for ONE request of a stateless entrance, which builds a
 * server per request: the roster is read only when the body asks for the
 * instructions or the listing. A `tools/call` reads nothing here — its own
 * seat check is the one roster read that call spends — and neither does any
 * other method, whose answer does not turn on the seat. Reads `method` of each
 * message and nothing else.
 */
export async function seatSurfaceForRequest(
  db: () => Database,
  resolved: ResolvedViewer,
  body: unknown,
): Promise<SeatSurface> {
  return asksForSurface(body) ? await readSeatSurface(db, resolved) : "full";
}
