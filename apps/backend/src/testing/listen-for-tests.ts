import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * Listen a test's own HTTP server on a loopback port with NO server-side
 * keep-alive timer.
 *
 * After every response Node arms `keepAliveTimeout + keepAliveTimeoutBuffer` (5 s + 1 s by
 * default) on the socket and destroys it on expiry. The client (undici behind
 * `fetch`, and the MCP SDK transport over it) decides whether to reuse a pooled
 * socket at dispatch time, inside the window the server advertises, and never
 * takes a written request back. The client is a test worker, and a worker that
 * runs synchronously — parsing a megabyte of `tools/list`, compiling its
 * schemas, or `/mcp` assembling a fresh MCP server per request, all stretched
 * by the turbo fan-out — runs no timer of its own, so it cannot drop its idle
 * sockets first. When the stretch outlasts the server's window the server
 * destroys a socket the worker still counts as open, or one that already holds
 * its next request, and the worker's `fetch` fails with `ECONNRESET` (macOS)
 * or `other side closed` (Linux). A server in the worker's own process loses
 * the race in its own timers phase; a server in a child process loses it on
 * its own clock while the worker stands still.
 *
 * `keepAliveTimeout = 0` is the branch in which Node arms no timer at all and
 * sends no `Keep-Alive` hint. An idle socket then lives until the client drops
 * it or `server.close()` ends it (Node 19+ closes idle connections there), so
 * no socket that holds a request is ever cut from the server's side. For a
 * test server whose client is a test worker that reuses a connection across
 * work of its own: in the worker's process, the handler of a sibling request
 * the client holds at the same time; in either process, synchronous work
 * between one response and the next request. A listen site whose worker has
 * nothing between two requests but the await and an assertion, or whose
 * client is not a worker, keeps the default. See docs/decisions/0178.
 */
export async function listenForTests(app: {
  listen(port: number, host: string): Server;
}): Promise<{ server: Server; base: string }> {
  const server = app.listen(0, "127.0.0.1");
  server.keepAliveTimeout = 0;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.once("listening", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;
  return { server, base: `http://127.0.0.1:${port}` };
}
