import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";

// On BSD, a later loopback listener can intercept requests to a wildcard listener on the same
// port.

function portOf(server: Server) {
  return (server.address() as AddressInfo).port;
}

async function listening(server: Server) {
  await new Promise<void>((resolve) => server.once("listening", resolve));
  return server;
}

/** Bind `port` on `127.0.0.1`: the listening server, or the refusal's code. */
async function bindLoopback(port: number, answer: string) {
  const server = createServer((_, res) => res.end(answer));
  return await new Promise<Server | string>((resolve) => {
    server.once("error", (error: NodeJS.ErrnoException) => resolve(error.code ?? "error"));
    server.once("listening", () => resolve(server));
    server.listen(port, "127.0.0.1");
  });
}

function close(server: Server) {
  return new Promise<void>((resolve) => server.close(() => resolve()));
}

describe("a test server bound to 127.0.0.1 keeps its port", () => {
  it("a later 127.0.0.1 bind of the same port is refused", async () => {
    const owner = await listening(
      createServer((_, res) => res.end("owner")).listen(0, "127.0.0.1"),
    );
    try {
      const second = await bindLoopback(portOf(owner), "shadow");
      expect(second).toBe("EADDRINUSE");
      const res = await fetch(`http://127.0.0.1:${portOf(owner)}/`);
      expect(await res.text()).toBe("owner");
    } finally {
      await close(owner);
    }
  });

  // The control that is the rule's reason, on the platform where it holds
  // (BSD semantics; Linux refuses the second bind while the first listens).
  it.skipIf(process.platform !== "darwin")(
    "control: a wildcard listener is shadowed by a later 127.0.0.1 bind of its port",
    async () => {
      const wildcard = await listening(createServer((_, res) => res.end("wildcard")).listen(0));
      const shadow = await bindLoopback(portOf(wildcard), "shadow");
      try {
        expect(typeof shadow).toBe("object");
        const res = await fetch(`http://127.0.0.1:${portOf(wildcard)}/`);
        expect(await res.text()).toBe("shadow");
      } finally {
        if (typeof shadow === "object") await close(shadow);
        await close(wildcard);
      }
    },
  );
});
