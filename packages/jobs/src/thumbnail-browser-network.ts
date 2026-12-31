import http from "node:http";
import net from "node:net";
import {
  assertFetchableUrl,
  isEnvProxyInEffect,
  type ResolveAddresses,
  type ResolvedAddress,
  resolveFetchableAddresses,
} from "@matchwire/vc";

/**
 * The one way out of the thumbnail browser (ADR-0154). Each URL
 * capture opens this forward proxy on a free loopback port and launches the
 * browser with it as its only proxy, loopback included, so every connection
 * the browser's network stack opens — the navigation, each redirect hop,
 * subresources, workers, TURN over TCP — arrives here as a `CONNECT`.
 *
 * A `CONNECT` target is judged as `https://host:port/` by the same rules as
 * every other fetch target (`assertFetchableUrl`), its name is resolved once,
 * every address it resolved to passes the same rules, and the tunnel opens to
 * a checked address itself — never to the name, so nothing resolves it again.
 * One refused address refuses the tunnel. Anything else (a plain-HTTP proxy
 * request, an upgrade) is dropped unanswered. In a process that sends https
 * through an environment proxy every target is refused, as `guardedFetch`
 * does: behind that proxy the address is the proxy's to choose.
 *
 * TLS stays the browser's end to end: this proxy only moves bytes, so the
 * certificate is still checked against the name by the browser.
 */

/** Opens a TCP connection to one checked address. The default is `net.connect`. */
export type ConnectAddress = (address: ResolvedAddress, port: number) => net.Socket;

export interface ThumbnailNetworkGateOptions {
  /** Every address of a name. Default: the platform resolver `guardedFetch` uses. */
  lookup?: ResolveAddresses;
  /** The upstream connection seam. */
  connect?: ConnectAddress;
}

export interface ThumbnailNetworkGate {
  /** The proxy server to hand the browser, `http://127.0.0.1:<port>`. */
  readonly server: string;
  /** Stops listening and ends every connection the gate holds, both sides. */
  close(): Promise<void>;
}

/** `host:port` as a `CONNECT` line carries it: a name or IPv4 literal, or a bracketed IPv6 one. */
const CONNECT_AUTHORITY = /^(\[[0-9A-Fa-f:.]+\]|[^\s/\\?#@[\]:]+):(\d{1,5})$/;

const defaultConnect: ConnectAddress = (address, port) =>
  net.connect({ host: address.address, port, family: address.family });

function refuse(socket: net.Socket, status: string) {
  if (!socket.destroyed) socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
}

/** Tries each checked address in the resolver's order until one accepts. */
function connectFirst(
  addresses: readonly ResolvedAddress[],
  port: number,
  connect: ConnectAddress,
  track: (socket: net.Socket) => void,
  isOpen: () => boolean,
): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const attempt = (index: number) => {
      const address = addresses[index];
      if (address === undefined || !isOpen()) {
        reject(new Error("no address accepted the connection"));
        return;
      }
      const isLast = index === addresses.length - 1;
      const upstream = connect(address, port);
      track(upstream);
      let settled = false;
      const cap = isLast
        ? undefined
        : setTimeout(() => upstream.destroy(), net.getDefaultAutoSelectFamilyAttemptTimeout());
      // An error, the attempt cap and the gate closing all end in `close`.
      upstream.once("close", () => {
        if (settled) return;
        settled = true;
        clearTimeout(cap);
        attempt(index + 1);
      });
      upstream.once("connect", () => {
        settled = true;
        clearTimeout(cap);
        resolve(upstream);
      });
    };
    attempt(0);
  });
}

export async function openThumbnailNetworkGate(
  options: ThumbnailNetworkGateOptions = {},
): Promise<ThumbnailNetworkGate> {
  const connect = options.connect ?? defaultConnect;
  const sockets = new Set<net.Socket>();
  let closed = false;
  const track = (socket: net.Socket) => {
    // Opened after the gate closed (an attempt that was already under way): end it.
    if (closed) socket.destroy();
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    // A peer's reset must not surface as an unhandled error.
    socket.on("error", () => socket.destroy());
  };

  // A plain-HTTP proxy request and an upgrade get no answer at all: for a
  // plain request, an answer would be the page the browser renders.
  const server = http.createServer((request) => request.socket.destroy());
  server.on("connection", track);
  server.on("upgrade", (_request, socket: net.Socket) => socket.destroy());
  // A request the parser rejects gets no answer either (Node's default writes a 400).
  server.on("clientError", (_error, socket) => socket.destroy());
  // A failed accept (descriptor exhaustion) must not end the worker process.
  server.on("error", () => {});
  server.on("connect", (request: http.IncomingMessage, client: net.Socket, head: Buffer) => {
    void tunnel(request.url ?? "", client, head);
  });

  async function tunnel(authority: string, client: net.Socket, head: Buffer) {
    const parts = CONNECT_AUTHORITY.exec(authority);
    const port = Number(parts?.[2]);
    if (parts === null || !(port >= 1 && port <= 65535)) {
      refuse(client, "400 Bad Request");
      return;
    }
    let addresses: readonly ResolvedAddress[];
    try {
      const raw = `https://${parts[1]}:${port}/`;
      const url = assertFetchableUrl(raw);
      if (isEnvProxyInEffect()) throw new Error("environment proxy in effect");
      addresses = await resolveFetchableAddresses(url, raw, { lookup: options.lookup });
    } catch {
      refuse(client, "403 Forbidden");
      return;
    }
    if (client.destroyed) return;
    let upstream: net.Socket;
    try {
      upstream = await connectFirst(addresses, port, connect, track, () => !closed);
    } catch {
      refuse(client, "502 Bad Gateway");
      return;
    }
    if (client.destroyed) {
      upstream.destroy();
      return;
    }
    client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length > 0) upstream.write(head);
    upstream.pipe(client);
    client.pipe(upstream);
    upstream.once("close", () => client.destroy());
    client.once("close", () => upstream.destroy());
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const { port } = server.address() as net.AddressInfo;

  return {
    server: `http://127.0.0.1:${port}`,
    close: async () => {
      closed = true;
      for (const socket of sockets) socket.destroy();
      if (!server.listening) return;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
