import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { Socket } from "node:net";

/**
 * How a `node:http` server lets go of its connections after a stop signal;
 * the web app's production server and the backend's server both stop this way.
 *
 * A closing listener waits for every connection to end. A connection whose
 * request was in flight stays open after the answer until the client closes it
 * or Node's keep-alive timeout does, about six seconds later. So once the stop
 * has begun, each connection is closed when the last response it owes is over
 * — and only that connection: a response another one is still writing is not
 * touched.
 *
 * Node's own `close()` would cut one such response short. It begins by
 * sweeping the idle connections (`closeIdleConnections`), and that sweep takes
 * a connection for idle as soon as its response has been `end()`ed — the tail
 * the client has not read yet, still waiting inside Node, goes with it. So the
 * sweep is held back until no ended response is still being written out.
 * That rests on one thing inside Node: `http.Server.prototype.close` reaches
 * the sweep through the instance's `closeIdleConnections`. Should Node stop
 * doing that, the sweep here is never called and `close()` cuts that tail as
 * it did before — server-drain.test.ts pins the call, so it says so first.
 *
 * It lives in this package because the listener's close is what a process
 * waits for before `shutdownObservability()`, so that the flush holds the
 * spans of the last requests (docs/decisions/0020), and because both servers
 * already load this package. The types above are erased; this entry loads
 * neither `node:http` nor `node:net` — nor anything else — because a server
 * whose Sentry SDK instruments `node:http` as it is first required must not
 * have it resolved earlier by an `import` here.
 */

/**
 * Follow `server`'s connections and responses, and return the function that
 * begins the stop.
 *
 * From that call on, each connection ends with the last response it owes —
 * the one to the request that arrived last, when several are waiting on the
 * same connection. The connection is ended after that response's own
 * `finish`, whatever its head says. When the head is not written yet it is
 * also given `Connection: close`, so the client does not send another request
 * on the connection: that covers the requests in flight at the call and every
 * request that arrives after it. A handler that writes a `Connection` header
 * of its own replaces that one — an event stream that says `keep-alive`, say
 * — and its connection ends after its `finish` all the same.
 *
 * A request that arrives after an earlier response has already said
 * `Connection: close` in its head is not answered: Node closes the connection
 * behind that earlier response, as the header told the client it would.
 *
 * It also replaces the server's sweep of its idle connections, the one
 * `server.close()` begins with: while a response that was `end()`ed is still
 * being written out, the sweep waits, and runs once no such response is left
 * — each written out, or gone with its connection. The connections that were
 * idle at the signal stay open for that long. With no such response it runs
 * at once, as Node's own does.
 *
 * A connection whose response was over while its request was still arriving
 * owes nothing and is not idle yet — a refusal written before the body was
 * read leaves one. It is closed by the same sweep when the rest of that
 * request has arrived: Node discards a body nobody began to read. If the
 * handler read part of the body and paused, Node leaves the rest unread.
 * At shutdown we close that connection once it owes no more responses.
 *
 * Call it once the server exists and before `server.close()`. Every request
 * is followed, whatever answers it: it listens on the server, ahead of the
 * app.
 */
export function closeConnectionsOnceAnswered(server: Server): () => void {
  let stopping = false;
  // Whether a sweep of the idle connections was asked for and is still owed.
  let sweepOwed = false;
  const connections = new Set<Socket>();
  // The responses each connection still owes, in the order their requests
  // arrived. Kept by connection: by `finish` a response has let go of its
  // socket, and one whose request was dropped with the connection never says
  // it is over — it goes when the connection does.
  const owed = new WeakMap<Socket, ServerResponse[]>();

  // The latest request can outlive its response. Only that request can
  // still be arriving on this connection.
  const incoming = new WeakMap<Socket, IncomingMessage>();

  function closePausedUpload(socket: Socket): void {
    const request = incoming.get(socket);
    if (
      request?.readableDidRead &&
      !request.complete &&
      request.isPaused() &&
      owed.get(socket)?.length === 0
    ) {
      // end() alone leaves the paused read side open. As with Node's
      // Connection: close, finish writing and let go of both sides.
      socket.destroySoon();
    }
  }

  const follow = (socket: Socket): ServerResponse[] => {
    let responses = owed.get(socket);
    if (responses === undefined) {
      responses = [];
      owed.set(socket, responses);
      connections.add(socket);
      socket.once("close", () => {
        connections.delete(socket);
        incoming.delete(socket);
        sweepIfOwed();
      });
    }
    return responses;
  };

  /** Make `socket` end with the last response it owes, and with no earlier one. */
  const endWithLast = (socket: Socket): void => {
    const responses = owed.get(socket) ?? [];
    const last = responses.at(-1);
    for (const response of responses) {
      if (response.headersSent) continue;
      if (response === last) response.setHeader("Connection", "close");
      else response.removeHeader("Connection");
    }
    // Still the last at its `finish`: no request has arrived since.
    last?.once("finish", () => {
      if (owed.get(socket)?.at(-1) === last) socket.end();
    });
  };

  // Node's sweep decides which connections are idle; only its moment changes.
  const sweepIdle = server.closeIdleConnections;
  server.closeIdleConnections = () => {
    sweepOwed = [...connections].some((socket) =>
      owed.get(socket)?.some((response) => response.writableEnded && !response.writableFinished),
    );
    if (!sweepOwed) sweepIdle.call(server);
  };
  // Looked at again whenever a response or a connection is over. A response,
  // because the connection of one written out stays until the client lets go
  // of it. A connection, because a response that was waiting behind another
  // one when their connection broke never says it is over.
  function sweepIfOwed(): void {
    if (sweepOwed) server.closeIdleConnections();
  }

  server.on("connection", follow);
  server.prependListener("request", (request: IncomingMessage, response: ServerResponse) => {
    const socket = request.socket;
    const responses = follow(socket);
    responses.push(response);
    incoming.set(socket, request);
    request.on("pause", () => {
      // Let the parser finish this chunk and enqueue any pipelined request.
      if (stopping) queueMicrotask(() => closePausedUpload(socket));
    });
    response.once("close", () => {
      const at = responses.indexOf(response);
      if (at !== -1) responses.splice(at, 1);
      if (stopping) closePausedUpload(socket);
      sweepIfOwed();
    });
    // A response can be over before its request has all arrived: a handler
    // that refuses without reading the body. Such a connection owes nothing,
    // and yet it is not idle for the sweep at the stop, so the sweep is asked
    // again once the rest of that request is in.
    request.once("end", () => {
      if (incoming.get(socket) === request) incoming.delete(socket);
      if (stopping && responses.length === 0) server.closeIdleConnections();
    });
    if (stopping) endWithLast(socket);
  });
  return () => {
    if (stopping) return;
    stopping = true;
    for (const socket of connections) {
      endWithLast(socket);
      closePausedUpload(socket);
    }
  };
}
