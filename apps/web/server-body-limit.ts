import type { NextFunction, Request, Response } from "express";
import type { RouteObject } from "react-router";
import { matchRequest } from "./server-access-log.ts";

/**
 * The most bytes of request body the production server hands the app, per
 * route — the web twin of the backend's `body-limits.ts`.
 *
 * The app reads a form or a text body whole into memory
 * (`request.formData()`, `request.text()`) and only then looks at it, so
 * without this a caller who is not signed in decides how much memory a
 * request takes. The gate stands
 * in front of the framework's handler: a body that states a length over its
 * route's ceiling is answered 413 with none of it read, and a body that
 * states none (chunked) is counted as it arrives and cut at the ceiling.
 *
 * The values are IMMEDIATE, never derived from the product's own limits: a
 * derivation would let a raise of a product limit push the transport ceiling
 * up unreviewed. `app/body-limit.routes.test.ts` holds each one over the
 * arithmetic floor of what its routes promise, so whoever raises a product
 * limit has to look at the number here and decide.
 *
 * `react-router dev` does not run this server and has no gate.
 */

const MIB = 1024 * 1024;

/**
 * Every route not named below, a request no route matches, and the routes an
 * EE module adds: the sign-in and auth-library routes, the Sentry tunnel
 * (1 MiB by its own check), the SAML ACS (512 KiB by its own check) and every
 * plain form. The heaviest form without a file is a 60,000-character paste,
 * 540,000 bytes in the form encoding's worst case. The same seat the backend
 * gives a caller who is not signed in.
 */
export const DEFAULT_BODY_LIMIT_BYTES = MIB;

/** One avatar image: 5 MiB by the product's limit, and the multipart frame around it. */
export const AVATAR_BODY_LIMIT_BYTES = 6 * MIB;

/** One document attached to a decision card: 10 MiB by the product's limit, and the frame. */
export const SINGLE_DOCUMENT_BODY_LIMIT_BYTES = 11 * MIB;

/**
 * One import batch: ten sources of 10 MiB each by the product's limits, and
 * the frame. These routes spool a batch's files to the temp area as they
 * arrive (`app/import-body.server.ts`), so this bounds what one request can
 * have written there, not what it holds in memory.
 */
export const IMPORT_BATCH_BODY_LIMIT_BYTES = 101 * MIB;

/**
 * The routes whose ceiling is raised, by route id — the id the build's
 * manifest carries, which is the route file without its extension unless the
 * route table names one. Each of these checks the session before it reads its
 * body (`app/body-limit.routes.test.ts`), so a caller who is not signed in
 * never has more than the default read. `routes/org-decisions`, the staff
 * registration of the decisions module, takes no file and is not here.
 *
 * A raise is open to `multipart/form-data` alone ({@link bodyLimit}): a file
 * arrives in no other encoding, and any other body of these routes is a plain
 * form the app holds whole in memory.
 */
export const RAISED_BODY_LIMITS: Readonly<Record<string, number>> = {
  "routes/api-settings-account": AVATAR_BODY_LIMIT_BYTES,
  "routes/api-org-settings-account": AVATAR_BODY_LIMIT_BYTES,
  "routes/decisions": SINGLE_DOCUMENT_BODY_LIMIT_BYTES,
  "routes/profile": IMPORT_BATCH_BODY_LIMIT_BYTES,
  "routes/company": IMPORT_BATCH_BODY_LIMIT_BYTES,
  "routes/job-new": IMPORT_BATCH_BODY_LIMIT_BYTES,
  "routes/job-brief": IMPORT_BATCH_BODY_LIMIT_BYTES,
};

/** The ceiling of the route a request path reaches — a data request as the route it reads. */
export function bodyLimitFor(tree: RouteObject[], pathname: string): number {
  const id = matchRequest(tree, pathname).matches?.at(-1)?.route.id;
  if (id === undefined || !Object.hasOwn(RAISED_BODY_LIMITS, id)) return DEFAULT_BODY_LIMIT_BYTES;
  return RAISED_BODY_LIMITS[id] ?? DEFAULT_BODY_LIMIT_BYTES;
}

/**
 * What the app's read of a body the gate cut rejects with. The 413 has been
 * answered by then, so the app's error handler writes and reports nothing for
 * it (`app/entry.server.tsx`) — matched by name, because the server and the
 * bundle each hold their own copy of this module.
 */
export const BODY_LIMIT_CUT = "RequestBodyOverLimit";

export function isBodyLimitCut(error: unknown): boolean {
  return error instanceof Error && error.name === BODY_LIMIT_CUT;
}

/**
 * Whether a request states the one encoding a file arrives in. The media type
 * is compared without its parameters and without regard to case; a request
 * that states no type is not multipart.
 */
function statesMultipart(req: Request): boolean {
  const raw = req.headers["content-type"];
  if (raw === undefined) return false;
  return raw.split(";", 1)[0]?.trim().toLowerCase() === "multipart/form-data";
}

/** The length a request states for its body, when the framing is by length alone. */
function statedLength(req: Request): number | undefined {
  if (req.headers["transfer-encoding"] !== undefined) return undefined;
  const raw = req.headers["content-length"];
  if (raw === undefined || !/^\d+$/.test(raw)) return undefined;
  return Number(raw);
}

/**
 * How long, and for how many bytes, the connection of a request refused on
 * its stated length is kept open after the 413, with what the client is still
 * sending read and dropped chunk by chunk. A connection closed with unread
 * bytes on it is reset, and a client reset in the middle of its send loses
 * the answer it had not read yet; this is the room it is given to read it and
 * stop. The time runs from the refusal and no byte extends it.
 */
export const REFUSED_BODY_LINGER_MS = 5_000;
export const REFUSED_BODY_LINGER_BYTES = 8 * MIB;

/**
 * Express middleware answering 413 for a body over its route's ceiling.
 *
 * A route's raised ceiling holds a `multipart/form-data` body only. Any other
 * body — a form in the URL encoding, JSON, text, a body that states no type —
 * is held to the default on every route: the app keeps such a body whole in
 * memory, and no form without a file comes near the default.
 *
 * A stated length is trusted as a bound because Node's parser enforces it: a
 * request that states 100 bytes is handed 100. Over the ceiling, the 413 is
 * written on the head alone and the app is never called; the body is dropped
 * as it arrives until it is whole — the connection then serves its next
 * request — or until `lingerMs` has passed or `lingerBytes` have been
 * dropped, when the connection is closed. A client that asked for
 * `Connection: close` is not lingered for: Node ends that connection as the
 * answer is written.
 *
 * A body with no stated length is counted on the same stream the framework's
 * handler reads. Over the ceiling the 413 is written with `Connection: close`
 * and, in the same turn, the stream is destroyed with {@link BODY_LIMIT_CUT},
 * the connection with it: a read still waiting in the app ends as a
 * rejection, never as a truncated body an action could act on. Whatever the
 * app answers afterwards is dropped by the framework's handler, which checks
 * for an ended response first. There is no lingering on this path — the app's
 * reader is on the stream and has to be cut at once — so a client still
 * sending may be reset before it has read the 413, and a request cut while an
 * earlier request's response on its connection is unfinished gets no answer
 * at all.
 *
 * `GET` and `HEAD` are passed through: the handler gives the app no body for
 * them.
 */
export function bodyLimit(
  tree: RouteObject[],
  { lingerMs = REFUSED_BODY_LINGER_MS, lingerBytes = REFUSED_BODY_LINGER_BYTES } = {},
) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (req.method === "GET" || req.method === "HEAD") {
      next();
      return;
    }
    const limit = statesMultipart(req)
      ? bodyLimitFor(tree, typeof req.path === "string" ? req.path : "")
      : DEFAULT_BODY_LIMIT_BYTES;
    const stated = statedLength(req);
    if (stated !== undefined) {
      if (stated <= limit) {
        next();
        return;
      }
      res.writeHead(413, { "Content-Length": "0" });
      res.end();
      const { socket } = req;
      let dropped = 0;
      // Each chunk is counted and let go; nothing of the body is kept.
      req.on("data", (chunk: Buffer | string) => {
        dropped += chunk.length;
        if (dropped > lingerBytes) socket.destroy();
      });
      const linger = setTimeout(() => socket.destroy(), lingerMs);
      linger.unref();
      // The request closes when its body has arrived whole, or with its connection.
      req.once("close", () => clearTimeout(linger));
      return;
    }
    let received = 0;
    const count = (chunk: Buffer | string) => {
      received += chunk.length;
      if (received <= limit) return;
      req.off("data", count);
      const cut = new Error("request body over the route's limit");
      cut.name = BODY_LIMIT_CUT;
      // The answer is written only when this response is the one the
      // connection is waiting for; behind an earlier request's unfinished
      // response it could not go out before the cut.
      if (!res.headersSent && res.socket !== null) {
        res.writeHead(413, { Connection: "close", "Content-Length": "0" });
        res.end();
      }
      // In the same turn, never after the answer has gone out: until the
      // stream is destroyed the app's reader keeps pulling from it.
      req.destroy(cut);
    };
    req.on("data", count);
    next();
  };
}
