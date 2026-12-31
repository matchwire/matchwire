import net from "node:net";
import dgram from "node:dgram";
import { syncBuiltinESMExports } from "node:module";

const LOOPBACK_HOST = "127.0.0.1";

/**
 * Preloaded in every product process a quality world owns. The only dialable endpoint is
 * the clone's DB; the delivery worker is also given its world's two loopback sinks by
 * port, and one origin whose fetches are handed to the webhook sink.
 */
const database = new URL(process.env.DATABASE_URL ?? "");
if (database.hostname !== LOOPBACK_HOST || !database.pathname.startsWith("/mw_test_")) {
  throw new Error("quality server requires an owned local clone");
}
const sinkPort = (name: string) => {
  const value = process.env[name];
  if (value === undefined) return undefined;
  if (!/^[1-9]\d{0,4}$/.test(value)) throw new Error("quality sink port malformed");
  return value;
};
const mailPort = sinkPort("QUALITY_MAIL_SINK_PORT");
const webhookPort = sinkPort("QUALITY_WEBHOOK_SINK_PORT");
const webhookOrigin = process.env.QUALITY_WEBHOOK_ORIGIN;
if ((webhookOrigin === undefined) !== (webhookPort === undefined))
  throw new Error("quality webhook route incomplete");
const dialable = [database.port || "5432", mailPort, webhookPort];
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
  // `net.connect(options)` arrives here as one already-normalized `[options, callback]` list.
  // A list that names a target itself is read by Node as the options, so it is never unwrapped.
  const head = args[0];
  const list = Array.isArray(head) ? (head as unknown[] & Record<string, unknown>) : undefined;
  if (list && ["host", "port", "path"].some((key) => list[key] !== undefined))
    throw new Error("quality server outbound connection blocked");
  const first: unknown = list ? list[0] : head;
  const options =
    typeof first === "object" && first !== null
      ? (first as { host?: unknown; port?: unknown; path?: unknown })
      : { port: first, host: typeof args[1] === "string" ? args[1] : "localhost" };
  const isOutboundConnection =
    options.path !== undefined ||
    options.host !== LOOPBACK_HOST ||
    !dialable.includes(String(options.port));
  if (isOutboundConnection) {
    throw new Error("quality server outbound connection blocked");
  }
  return Reflect.apply(connect, this, args);
} as typeof connect;
const outbound = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  // The product posts to the registered name; only that origin is carried to the sink,
  // by path, and the name itself is never resolved.
  const target = typeof input === "string" || input instanceof URL ? new URL(input) : undefined;
  if (!target || webhookOrigin === undefined || target.origin !== webhookOrigin)
    throw new Error("quality server outbound fetch blocked");
  return outbound(`http://${LOOPBACK_HOST}:${webhookPort}${target.pathname}${target.search}`, init);
};
dgram.createSocket = (() => {
  throw new Error("quality server outbound datagram blocked");
}) as typeof dgram.createSocket;
// The public constructor bypasses createSocket; forbid both construction and sends.
dgram.Socket.prototype.send = (() => {
  throw new Error("quality server outbound datagram blocked");
}) as typeof dgram.Socket.prototype.send;
dgram.Socket = new Proxy(dgram.Socket, {
  construct() {
    throw new Error("quality server outbound datagram blocked");
  },
});
syncBuiltinESMExports();
