import http from "node:http";
import net, { type AddressInfo } from "node:net";

const LOOPBACK_HOST = "127.0.0.1";
const MAX_WEBHOOK_BYTES = 64 * 1024;

/** What one accepted mail leaves behind; its body is read for a calendar and not kept. */
export type MailReceipt = { to: string[]; subject: string; calendar: boolean };
/** What one accepted webhook post leaves behind; the signature is kept as presence alone. */
export type WebhookReceipt = {
  path: string;
  signed: boolean;
  webhookId: string;
  eventKind: string;
  deliveryId: string;
  kind: string;
};

async function listening<T extends net.Server>(server: T) {
  const sockets = new Set<net.Socket>();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, LOOPBACK_HOST, resolve);
  });
  let closing: Promise<void> | undefined;
  return {
    port: (server.address() as AddressInfo).port,
    /** Stops accepting and drops every open connection; a second call is the first one. */
    close: () =>
      (closing ??= new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        for (const socket of sockets) socket.destroy();
      })),
  };
}

/**
 * The smallest SMTP answer the product's mailer completes a send against: no TLS, no
 * authentication, no extension. Each accepted message is one receipt.
 */
export async function startMailSink() {
  const received: MailReceipt[] = [];
  const server = net.createServer((socket) => {
    let buffer = "";
    let inData = false;
    let to: string[] = [];
    socket.on("error", () => {});
    socket.write("220 quality ESMTP\r\n");
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      for (;;) {
        const end = buffer.indexOf(inData ? "\r\n.\r\n" : "\r\n");
        if (end < 0) return;
        const taken = buffer.slice(0, end);
        buffer = buffer.slice(end + (inData ? 5 : 2));
        if (inData) {
          const headers = taken.split("\r\n\r\n", 1)[0]?.replace(/\r\n[ \t]+/g, " ") ?? "";
          received.push({
            to,
            subject: /^subject:[ \t]*(.*)$/im.exec(headers)?.[1] ?? "",
            calendar: /text\/calendar/i.test(taken),
          });
          to = [];
          inData = false;
          socket.write("250 accepted\r\n");
          continue;
        }
        const verb = taken.slice(0, 4).toUpperCase();
        if (verb === "QUIT") return void socket.end("221 bye\r\n");
        if (verb === "DATA") {
          inData = true;
          socket.write("354 end with a dot\r\n");
          continue;
        }
        const recipient = /^RCPT TO:\s*<([^>]*)>/i.exec(taken)?.[1];
        if (recipient) to.push(recipient);
        socket.write("250 ok\r\n");
      }
    });
  });
  const { port, close } = await listening(server);
  return { port, received, close };
}

/** A plain HTTP answer to the one webhook origin a world registers; every post is one receipt. */
export async function startWebhookSink() {
  const received: WebhookReceipt[] = [];
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_WEBHOOK_BYTES) chunks.push(chunk);
    });
    request.on("end", () => {
      let event: { deliveryId?: unknown; kind?: unknown } = {};
      try {
        event = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        // A body that is not the product's event is still a receipt, with nothing in it.
      }
      const header = (name: string) => {
        const value = request.headers[name];
        return typeof value === "string" ? value : "";
      };
      received.push({
        path: request.url ?? "",
        signed: header("matchwire-signature") !== "",
        webhookId: header("matchwire-webhook-id"),
        eventKind: header("matchwire-event-kind"),
        deliveryId: typeof event.deliveryId === "string" ? event.deliveryId : "",
        kind: typeof event.kind === "string" ? event.kind : "",
      });
      response.writeHead(204).end();
    });
  });
  const { port, close } = await listening(server);
  return { port, received, close };
}
