import { data } from "react-router";
import { guardRead } from "../lib/transport-failure";
import { loadMessageThreadWindow, type MessageThreadWindow } from "../messages.server";
import { requireFullStaff } from "../org.server";
import type { Route } from "./+types/message-thread-window";

/**
 * `GET /messages/:threadId/window` — the reply card's chat SlideOver read: the thread's latest
 * few messages plus the facets the panel
 * titles itself with, the SAME organization-scoped read the thread page
 * makes and nothing the page bundles around it. Unknown, cross-organization,
 * malformed and invisible-job threads are one indistinguishable not-found —
 * a status-404 `window: null` RETURNED, never thrown, so the host surface
 * reading this through a fetcher keeps its own page intact (the job
 * reference's posture). Participanthood is a WRITE rule (`postMessage`),
 * not a read gate: the whole organization reads here, as on the thread
 * page. Nothing is recorded. No default export: wire, never a page.
 */

export interface WindowSupply {
  window: MessageThreadWindow | null;
}

export async function loader({ request, params, context }: Route.LoaderArgs) {
  const session = await requireFullStaff(request, context);
  const threadWindow = await loadMessageThreadWindow(
    { organizationId: session.organizationId },
    session.personId,
    params.threadId,
  );
  if (threadWindow === null) return data({ window: null } satisfies WindowSupply, { status: 404 });
  return { window: threadWindow } satisfies WindowSupply;
}

/** A read cut off before the server's answer stays in the open chat panel (D-295). */
export async function clientLoader({ serverLoader }: Route.ClientLoaderArgs) {
  return guardRead(serverLoader);
}

export async function action() {
  return new Response(null, { status: 405, headers: { Allow: "GET" } });
}

// A selection move of the hosting surface re-reads nothing here — the decision surfaces keep this read resident while the chat window is mounted, and a
// navigation waits for every read it carries.
export { shouldRevalidateResidentRead as shouldRevalidate } from "../lib/selection-revalidate";
