import { spawnSync } from "node:child_process";
import net, { type AddressInfo } from "node:net";
import type { ResolvedAddress } from "@matchwire/vc";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { openThumbnailNetworkGate, type ThumbnailNetworkGate } from "./thumbnail-browser-network";

/**
 * The thumbnail browser's network gate, without a browser. Nothing here
 * leaves the machine: names resolve from a table, and the upstream seam
 * records the checked address it was asked for and carries every tunnel to a
 * loopback echo server instead. The address rules themselves are
 * `@matchwire/vc`'s suite (`guarded-fetch.test.ts`); one refused address and
 * one allowed address are enough here.
 */

const NAME = "pages.example.test";
const PUBLIC_V4 = "93.184.216.34";
const PUBLIC_V4_B = "93.184.216.35";
const REFUSED_V4 = "10.1.2.3";
const v4 = (address: string): ResolvedAddress => ({ address, family: 4 });

let echo: net.Server;
let echoPort = 0;
const echoSockets = new Set<net.Socket>();

beforeAll(async () => {
  echo = net.createServer((socket) => {
    echoSockets.add(socket);
    socket.once("close", () => echoSockets.delete(socket));
    socket.on("error", () => {});
    socket.pipe(socket);
  });
  await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
  echoPort = (echo.address() as AddressInfo).port;
});

afterAll(async () => {
  for (const socket of echoSockets) socket.destroy();
  await new Promise((resolve) => echo.close(resolve));
});

const gates: ThumbnailNetworkGate[] = [];
afterEach(async () => {
  for (const gate of gates.splice(0)) await gate.close();
});

/** A gate whose resolver answers from `table` and whose upstream is the echo server. */
async function gateWith(table: (hostname: string, call: number) => readonly ResolvedAddress[]) {
  const lookups: string[] = [];
  const connects: string[] = [];
  const upstreams: net.Socket[] = [];
  const gate = await openThumbnailNetworkGate({
    lookup: async (hostname) => {
      lookups.push(hostname);
      return table(hostname, lookups.length);
    },
    connect: (address, port) => {
      connects.push(`${address.address}:${port}`);
      const socket = net.connect({ host: "127.0.0.1", port: echoPort });
      upstreams.push(socket);
      return socket;
    },
  });
  gates.push(gate);
  return { gate, lookups, connects, upstreams };
}

/** Writes `head` to the gate and reads back what it answers until the first blank line. */
async function ask(gate: ThumbnailNetworkGate, head: string) {
  const socket = net.connect({ host: "127.0.0.1", port: Number(new URL(gate.server).port) });
  socket.on("error", () => {});
  let received = "";
  const status = await new Promise<string>((resolve) => {
    socket.on("data", (chunk) => {
      received += chunk.toString("latin1");
      if (received.includes("\r\n\r\n")) resolve(received.split("\r\n")[0] ?? "");
    });
    socket.once("close", () => resolve(received.split("\r\n")[0] ?? ""));
    socket.write(head);
  });
  return { status, socket };
}

const connectLine = (authority: string) =>
  `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`;

describe("the thumbnail network gate", () => {
  it("drops everything but CONNECT unanswered, and opens nothing upstream for it", async () => {
    const { gate, lookups, connects } = await gateWith(() => [v4(PUBLIC_V4)]);
    // No answer at all: an answer to a plain request is a page the browser renders.
    const plain = await ask(gate, `GET http://${NAME}/ HTTP/1.1\r\nHost: ${NAME}\r\n\r\n`);
    expect(plain.status).toBe("");
    const upgrade = await ask(
      gate,
      `GET http://${NAME}/ HTTP/1.1\r\nHost: ${NAME}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`,
    );
    expect(upgrade.status).toBe("");
    expect(lookups).toEqual([]);
    expect(connects).toEqual([]);
  });

  it("refuses a target the written-form rules refuse, and a name with one refused address", async () => {
    const { gate, lookups, connects } = await gateWith(() => [v4(PUBLIC_V4), v4(REFUSED_V4)]);
    for (const authority of ["127.0.0.1:443", `${NAME}:443/x`, `user@${NAME}:443`, NAME]) {
      const { status } = await ask(gate, connectLine(authority));
      expect.soft(status, authority).toMatch(/^HTTP\/1\.1 40[03] /);
    }
    expect(lookups).toEqual([]);
    const { status } = await ask(gate, connectLine(`${NAME}:443`));
    expect(status).toBe("HTTP/1.1 403 Forbidden");
    expect(lookups).toEqual([NAME]);
    expect(connects).toEqual([]);
  });

  it("resolves an allowed name once and tunnels to the address it checked", async () => {
    // A resolver that answers differently on every call: the tunnel must go
    // to the first answer, the one that was checked.
    const { gate, lookups, connects } = await gateWith((_name, call) => [
      v4(call === 1 ? PUBLIC_V4 : REFUSED_V4),
    ]);
    const { status, socket } = await ask(gate, connectLine(`${NAME}:8443`));
    expect(status).toBe("HTTP/1.1 200 Connection Established");
    const echoed = new Promise<string>((resolve) => socket.once("data", (d) => resolve(`${d}`)));
    socket.write("through the tunnel");
    expect(await echoed).toBe("through the tunnel");
    socket.destroy();
    expect(lookups).toEqual([NAME]);
    expect(connects).toEqual([`${PUBLIC_V4}:8443`]);
  });

  it("tries the checked addresses in the resolver's order until one accepts", async () => {
    const closed = net.createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const closedPort = (closed.address() as AddressInfo).port;
    await new Promise((resolve) => closed.close(resolve));
    const connects: string[] = [];
    const gate = await openThumbnailNetworkGate({
      lookup: async () => [v4(PUBLIC_V4), v4(PUBLIC_V4_B)],
      connect: (address, port) => {
        connects.push(`${address.address}:${port}`);
        const target = address.address === PUBLIC_V4 ? closedPort : echoPort;
        return net.connect({ host: "127.0.0.1", port: target });
      },
    });
    gates.push(gate);
    const { status, socket } = await ask(gate, connectLine(`${NAME}:443`));
    socket.destroy();
    expect(status).toBe("HTTP/1.1 200 Connection Established");
    expect(connects).toEqual([`${PUBLIC_V4}:443`, `${PUBLIC_V4_B}:443`]);
  });

  it("connects nowhere for a tunnel still resolving when it closes", async () => {
    let answer: ((addresses: readonly ResolvedAddress[]) => void) | undefined;
    const connects: string[] = [];
    const gate = await openThumbnailNetworkGate({
      lookup: () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
      connect: (address, port) => {
        connects.push(`${address.address}:${port}`);
        return net.connect({ host: "127.0.0.1", port: echoPort });
      },
    });
    gates.push(gate);
    const pending = ask(gate, connectLine(`${NAME}:443`));
    await vi.waitFor(() => expect(answer).not.toBe(undefined));
    await gate.close();
    answer?.([v4(PUBLIC_V4)]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await pending).status).toBe("");
    expect(connects).toEqual([]);
  });

  it("ends every tunnel it holds, both sides, and stops listening when it closes", async () => {
    const { gate, upstreams } = await gateWith(() => [v4(PUBLIC_V4)]);
    const { status, socket } = await ask(gate, connectLine(`${NAME}:443`));
    expect(status).toBe("HTTP/1.1 200 Connection Established");
    const clientClosed = new Promise((resolve) => socket.once("close", resolve));
    await gate.close();
    await clientClosed;
    expect(upstreams.map((upstream) => upstream.destroyed)).toEqual([true]);
    const refused = await new Promise<string>((resolve) => {
      const late = net.connect({ host: "127.0.0.1", port: Number(new URL(gate.server).port) });
      late.once("connect", () => resolve("connected"));
      late.once("error", (error: NodeJS.ErrnoException) => resolve(error.code ?? "error"));
    });
    expect(refused).toBe("ECONNREFUSED");
  });
});

describe("the thumbnail network gate in a process that sends https through an environment proxy", () => {
  // `NODE_USE_ENV_PROXY` is read at startup, so the state exists only in a child.
  const script = `
    import net from "node:net";
    const { openThumbnailNetworkGate } = await import(process.argv[1]);
    let lookups = 0, connects = 0;
    const gate = await openThumbnailNetworkGate({
      lookup: async () => { lookups += 1; return [{ address: "${PUBLIC_V4}", family: 4 }]; },
      connect: () => {
        connects += 1;
        const socket = new net.Socket();
        process.nextTick(() => socket.destroy(new Error("refused by the test")));
        return socket;
      },
    });
    const socket = net.connect({ host: "127.0.0.1", port: Number(new URL(gate.server).port) });
    let received = "";
    const status = await new Promise((resolve) => {
      socket.on("data", (chunk) => { received += chunk; });
      socket.once("close", () => resolve(received.split("\\r\\n")[0]));
      socket.write("CONNECT ${NAME}:443 HTTP/1.1\\r\\nHost: ${NAME}:443\\r\\n\\r\\n");
    });
    await gate.close();
    console.log(JSON.stringify({ status, lookups, connects }));
  `;
  const run = (env: Record<string, string>) => {
    const module = new URL("./thumbnail-browser-network.ts", import.meta.url).href;
    const child = spawnSync(
      process.execPath,
      [
        "--experimental-transform-types",
        "--no-warnings",
        "--input-type=module",
        "--eval",
        script,
        module,
      ],
      { env: { ...process.env, ...env }, encoding: "utf8" },
    );
    return JSON.parse(child.stdout || JSON.stringify({ stderr: child.stderr })) as unknown;
  };

  it("refuses every target without resolving or connecting, where the same process without a proxy does both", () => {
    expect(
      run({ HTTPS_PROXY: "http://127.0.0.1:1", https_proxy: "", NODE_USE_ENV_PROXY: "1" }),
    ).toEqual({ status: "HTTP/1.1 403 Forbidden", lookups: 0, connects: 0 });
    expect(run({ NODE_USE_ENV_PROXY: "", HTTPS_PROXY: "", https_proxy: "" })).toEqual({
      status: "HTTP/1.1 502 Bad Gateway",
      lookups: 1,
      connects: 1,
    });
  });
});
