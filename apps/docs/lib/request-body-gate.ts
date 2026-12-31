import type { IncomingHttpHeaders, IncomingMessage, Server, ServerResponse } from "node:http";

/**
 * The production docs server reads no request body: every page, route handler
 * and file it serves answers from the request's head. A body sent anyway used
 * to be taken to its last byte — by Next, which copies part of it into memory
 * for its proxy, or by Node, which drops what follows an answer with no bound
 * — so a caller who is nobody decided how much the server received. The gate
 * stands in front of everything the server answers and refuses, on the head
 * alone, any request that states a body.
 *
 * It is a copy of what the web server does for a stated length over its
 * route's ceiling (`apps/web/server-body-limit.ts`), with the ceiling at
 * zero; the two lingering values are the same on purpose and written here
 * directly, because this package depends on no other.
 */

/**
 * How long, and for how many bytes, the connection of a refused request is
 * kept open after the 413, with what the client is still sending read and
 * dropped chunk by chunk. A connection closed with unread bytes on it is
 * reset, and a client reset in the middle of its send loses the answer it had
 * not read yet; this is the room it is given to read it and stop. The time
 * runs from the refusal and no byte extends it.
 */
export const REFUSED_BODY_LINGER_MS = 5_000;
export const REFUSED_BODY_LINGER_BYTES = 8 * 1024 * 1024;

/**
 * Whether a request's head states a body: any `Transfer-Encoding`, or a
 * `Content-Length` that is not zero. The method is not looked at — a `GET`
 * that states a body is sent one all the same.
 */
export function statesBody(headers: IncomingHttpHeaders): boolean {
  if (headers["transfer-encoding"] !== undefined) return true;
  const length = headers["content-length"];
  return length !== undefined && !/^0+$/.test(length);
}

export interface RequestBodyGateOptions {
  /** The development server: Next's own development endpoints read bodies, so nothing is refused. */
  dev: boolean;
  /** Whether this deployment's answers carry `X-Robots-Tag: noindex`, asked at each refusal. */
  noindex: () => boolean;
  lingerMs?: number;
  lingerBytes?: number;
}

type Listener = (request: IncomingMessage, response: ServerResponse) => void;

/**
 * Put `listener` on `server` behind the gate.
 *
 * A request that states a body is answered 413 with no body and `listener`
 * is never called for it. Its body is dropped as it arrives until it is whole
 * — the connection then serves its next request — or until `lingerMs` has
 * passed or `lingerBytes` have been dropped, when the connection is closed.
 * A client that asked for `Connection: close` is not lingered for: Node ends
 * that connection as the answer is written.
 *
 * The same holds for a request that sent `Expect: 100-continue`, which is why
 * the gate takes that event too: left to Node, such a client is told to
 * continue before any listener runs. One that states no body is told to
 * continue and handed on, as Node itself would.
 */
export function listenBehindRequestBodyGate(
  server: Server,
  listener: Listener,
  {
    dev,
    noindex,
    lingerMs = REFUSED_BODY_LINGER_MS,
    lingerBytes = REFUSED_BODY_LINGER_BYTES,
  }: RequestBodyGateOptions,
): void {
  const refused = (request: IncomingMessage, response: ServerResponse): boolean => {
    if (dev || !statesBody(request.headers)) return false;
    response.writeHead(413, {
      "Content-Length": "0",
      ...(noindex() ? { "X-Robots-Tag": "noindex" } : {}),
    });
    response.end();
    const { socket } = request;
    let dropped = 0;
    // Each chunk is counted and let go; nothing of the body is kept.
    request.on("data", (chunk: Buffer | string) => {
      dropped += chunk.length;
      if (dropped > lingerBytes) socket.destroy();
    });
    const linger = setTimeout(() => socket.destroy(), lingerMs);
    linger.unref();
    // The request closes when its body has arrived whole, or with its connection.
    request.once("close", () => clearTimeout(linger));
    return true;
  };
  server.on("request", (request, response) => {
    if (!refused(request, response)) listener(request, response);
  });
  server.on("checkContinue", (request, response) => {
    if (refused(request, response)) return;
    response.writeContinue();
    listener(request, response);
  });
}
