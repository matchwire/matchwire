import type { Server } from "node:http";
import { closeConnectionsOnceAnswered } from "@matchwire/observability/server-drain";

/**
 * How the server process stops (ADR-0020). On SIGTERM it answers what it has
 * taken and only then ends:
 *
 * 1. each connection is ended after the last response it owes, a request
 *    that arrives on it after the signal included;
 * 2. the listener closes, so no new connection is taken;
 * 3. once every connection has ended, `end` runs — the span flush and the
 *    exit. The requests in flight are over by then, so the spans they ended
 *    are in the flush.
 *
 * With nothing in flight all three happen at once. No deadline is set: a
 * response that never ends — a client that stopped reading — keeps the
 * process until the platform's kill or a second SIGTERM. The handler is
 * taken once, so a second SIGTERM ends the process where it stands, as a
 * signal nobody handles does.
 */

export function stopOnSigterm(
  server: Server,
  end: () => void,
  source: Pick<NodeJS.Process, "once"> = process,
): void {
  const closeOnceAnswered = closeConnectionsOnceAnswered(server);
  source.once("SIGTERM", () => {
    closeOnceAnswered();
    // The only error is a listener that was not open; the end is the same.
    server.close(() => end());
  });
}
