import { spawnSync } from "node:child_process";
import { KeyObject } from "node:crypto";
import dns from "node:dns";
import https from "node:https";
import net, { type AddressInfo } from "node:net";
import type { TLSSocket } from "node:tls";
import { gzipSync } from "node:zlib";
import { SubjectAlternativeNameExtension, X509CertificateGenerator } from "@peculiar/x509";
import fc from "fast-check";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createGuardedFetch, type GuardedFetchInit, type ResolvedAddress } from "./guarded-fetch";

/**
 * The guarded fetch against a loopback TLS server. Nothing here leaves the
 * machine: the resolver is a table, every connection the process starts is
 * recorded by the spy below, and one aimed at a labelled public address is
 * carried to the loopback server instead (or refused when no route is set).
 * The certificate is minted per run and trusted only through `ca`.
 */

const NAME = "icons.example.test";
const PUBLIC_V4 = "93.184.216.34";
const PUBLIC_V4_B = "93.184.216.35";
const PUBLIC_V6 = "2606:2800:220:1:248:1893:25c8:1946";
const BODY = Buffer.from("89504e470d0a1a0a", "hex");
const v4 = (address: string): ResolvedAddress => ({ address, family: 4 });
const v6 = (address: string): ResolvedAddress => ({ address, family: 6 });

/** One address per refused block and per spelling the resolver may hand back. */
const REFUSED: ResolvedAddress[] = [
  ...["127.0.0.1", "0.0.0.0", "10.1.2.3", "172.16.0.1", "192.168.0.1", "169.254.169.254"].map(v4),
  ...["100.64.0.1", "198.18.0.1", "192.0.0.1", "192.0.2.1", "192.88.99.1", "198.51.100.1"].map(v4),
  ...["203.0.113.1", "224.0.0.1", "240.0.0.1", "255.255.255.255"].map(v4),
  ...["::1", "::", "fd00::1", "FD00::1", "fe80::1", "fe80::1%lo0", "fec0::1"].map(v6),
  ...["::ffff:127.0.0.1", "::ffff:7f00:1", "0:0:0:0:0:ffff:7f00:1", "::127.0.0.1", "::7f00:1"].map(
    v6,
  ),
  ...["64:ff9b::7f00:1", "64:ff9b:1::7f00:1", "ff02::1", "2002::1", "2001::1"].map(v6),
  ...["2001:db8::1", "3fff::1", "100::1"].map(v6),
];

type Seen = { servername: unknown; host: unknown; path: unknown; connection?: unknown };
const seen: Seen[] = [];
type Posted = { method: unknown; length: unknown; encoding: unknown; body: string };
const posted: Posted[] = [];
const dialled: string[] = [];
const lookups: string[] = [];
/** Where a dialled `address:port` really goes: a loopback port, or nowhere (`hang`). Unset = refused. */
const routes = new Map<string, number | "hang">();

async function mintCertificate(names: string[], addresses: string[]) {
  const algorithm = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" };
  const keys = await crypto.subtle.generateKey(algorithm, true, ["sign", "verify"]);
  const certificate = await X509CertificateGenerator.createSelfSigned({
    // A distinct subject per certificate: trust anchors are found by subject.
    name: `CN=${String(names[0])}`,
    notBefore: new Date(Date.now() - 3_600_000),
    notAfter: new Date(Date.now() + 3_600_000),
    signingAlgorithm: algorithm,
    keys,
    extensions: [
      new SubjectAlternativeNameExtension([
        ...names.map((value) => ({ type: "dns" as const, value })),
        ...addresses.map((value) => ({ type: "ip" as const, value })),
      ]),
    ],
  });
  const key = KeyObject.from(keys.privateKey).export({ type: "pkcs8", format: "pem" });
  return { cert: certificate.toString("pem"), key };
}

async function standIn(tls: { cert: string; key: string | Buffer }) {
  const server = https.createServer(tls, async (request, response) => {
    if (request.method === "POST") {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const body = Buffer.concat(chunks).toString("utf8");
      const { "content-length": length, "transfer-encoding": encoding } = request.headers;
      posted.push({ method: request.method, length, encoding, body });
    }
    const servername = (request.socket as TLSSocket & { servername?: unknown }).servername;
    const connection = request.url === "/once" ? request.headers.connection : undefined;
    seen.push({ servername, host: request.headers.host, path: request.url, connection });
    if (request.url === "/encoded") {
      response.writeHead(200, { "content-encoding": "gzip" }).end(gzipSync(BODY));
    } else if (request.url === "/stalled") {
      response.writeHead(200, { "content-type": "image/png" }).write(BODY);
    } else if (request.url === "/empty") {
      response.writeHead(204).end();
    } else if (request.url === "/moved") {
      response.writeHead(302, { location: "https://elsewhere.example.test/next" }).end();
    } else {
      response.writeHead(200, { "content-type": "image/png" }).end(BODY);
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  return { port: (server.address() as AddressInfo).port, close };
}

function recordConnects() {
  const connect = net.Socket.prototype.connect as (...args: unknown[]) => net.Socket;
  vi.spyOn(net.Socket.prototype, "connect").mockImplementation(function (
    this: net.Socket,
    ...args: unknown[]
  ) {
    const holder = Array.isArray(args[0]) ? (args[0] as unknown[]) : args;
    const target = holder[0] as { host?: string; port?: number; path?: unknown } | null;
    if (target === null || typeof target !== "object" || typeof target.path === "string") {
      return connect.apply(this, args);
    }
    const key = `${String(target.host)}:${String(target.port)}`;
    dialled.push(key);
    const route = routes.get(key);
    if (route === "hang") return this;
    if (route === undefined) {
      const refused = Object.assign(new Error("refused by the test"), { code: "ECONNREFUSED" });
      process.nextTick(() => this.destroy(refused));
      return this;
    }
    holder[0] = { ...target, host: "127.0.0.1", port: route };
    return connect.apply(this, args);
  } as never);
}

const openSockets = () =>
  process.getActiveResourcesInfo().filter((kind) => kind === "TCPSocketWrap" || kind === "TLSWrap")
    .length;

let good: Awaited<ReturnType<typeof standIn>>;
let other: Awaited<ReturnType<typeof standIn>>;
let ca: string;
let socketsBefore: number;

function fetchWith(answers: readonly ResolvedAddress[] | Error | "never", trust = true) {
  return createGuardedFetch({
    ca: trust ? ca : undefined,
    lookup: (hostname) => {
      lookups.push(hostname);
      if (answers === "never") return new Promise(() => undefined);
      return answers instanceof Error ? Promise.reject(answers) : Promise.resolve(answers);
    },
  });
}

beforeAll(async () => {
  const trusted = await mintCertificate([NAME], []);
  // Trusted too, and valid for the dialled address and another name — never for NAME.
  const misnamed = await mintCertificate(["other.example.test"], [PUBLIC_V4_B]);
  ca = `${trusted.cert}\n${misnamed.cert}`;
  good = await standIn(trusted);
  other = await standIn(misnamed);
});
afterAll(async () => {
  await good.close();
  await other.close();
});
beforeEach(() => {
  for (const list of [seen, posted, dialled, lookups]) list.length = 0;
  routes.clear();
  socketsBefore = openSockets();
  recordConnects();
});
afterEach(async () => {
  vi.restoreAllMocks();
  // Every case leaves the process with the sockets it started with.
  await vi.waitFor(() => expect(openSockets()).toBe(socketsBefore), { timeout: 5_000 });
});

describe("guardedFetch — what the name resolves to", () => {
  it.each(REFUSED.map((entry) => [entry.address, entry] as const))(
    "starts no connection when the name resolves to %s",
    async (_address, entry) => {
      await expect(fetchWith([entry])(`https://${NAME}/`)).rejects.toMatchObject({
        name: "UrlGuardError",
        reason: "private_address",
      });
      expect(lookups).toEqual([NAME]);
      expect(dialled).toEqual([]);
    },
  );

  it("refuses the whole answer set when one address is refused, wherever it sits", async () => {
    const allowed = fc.constantFrom(v4(PUBLIC_V4), v4(PUBLIC_V4_B), v6(PUBLIC_V6));
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...REFUSED),
        fc.array(allowed, { maxLength: 3 }),
        fc.nat(3),
        async (refused, others, at) => {
          const answers = [...others];
          answers.splice(Math.min(at, others.length), 0, refused);
          await expect(fetchWith(answers)(`https://${NAME}/`)).rejects.toMatchObject({
            reason: "private_address",
          });
          expect(dialled).toEqual([]);
        },
      ),
    );
  });

  it.each([
    ["no address", []],
    ["something that is not an address", [v4("localhost")]],
    ["an address of another family than stated", [v6(PUBLIC_V4)]],
  ])("starts no connection when the resolver answers %s", async (_label, answers) => {
    await expect(fetchWith(answers)(`https://${NAME}/`)).rejects.toMatchObject({
      reason: "no_usable_address",
    });
    expect(dialled).toEqual([]);
  });

  it("starts no connection when the resolver fails, or is still silent at the caller's signal", async () => {
    const failure = Object.assign(new Error("not found"), { code: "ENOTFOUND" });
    await expect(fetchWith(failure)(`https://${NAME}/`)).rejects.toBe(failure);
    const signal = AbortSignal.timeout(50);
    await expect(fetchWith("never")(`https://${NAME}/`, { signal })).rejects.toMatchObject({
      name: "TimeoutError",
    });
    // A signal that has already fired: not even the lookup starts.
    const aborted = { signal: AbortSignal.abort() };
    await expect(fetchWith([v4(PUBLIC_V4)])(`https://${NAME}/`, aborted)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(lookups).toEqual([NAME, NAME]);
    expect(dialled).toEqual([]);
  });

  it("refuses a target the written-form rules refuse without resolving it", async () => {
    for (const url of ["https://localhost/", `http://${NAME}/`, "https://10.0.0.8/"]) {
      await expect(fetchWith([v4(PUBLIC_V4)])(url)).rejects.toMatchObject({
        name: "UrlGuardError",
      });
    }
    expect(lookups).toEqual([]);
    expect(dialled).toEqual([]);
  });

  it("asks the platform resolver once, for every address, when none is injected", async () => {
    const lookup = vi
      .spyOn(dns, "lookup")
      .mockImplementation(((
        _hostname: string,
        _options: unknown,
        callback: (error: null, addresses: ResolvedAddress[]) => void,
      ) => callback(null, [v4(PUBLIC_V4)])) as never);
    routes.set(`${PUBLIC_V4}:443`, good.port);
    const response = await createGuardedFetch({ ca })(`https://${NAME}/`);
    await response.body?.cancel();
    expect(lookup.mock.calls.map(([hostname, options]) => [hostname, options])).toEqual([
      [NAME, { all: true }],
    ]);
  });
});

describe("guardedFetch — the connection", () => {
  it.each([
    ["IPv4", v4(PUBLIC_V4)],
    ["IPv6", v6(PUBLIC_V6)],
  ])("fetches an ordinary name over %s at the address it checked", async (_label, entry) => {
    routes.set(`${entry.address}:443`, good.port);
    const response = await fetchWith([entry])(`https://${NAME}/icon?size=16`, {
      headers: { accept: "image/*", Host: "ignored.example.test" },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await response.arrayBuffer())).toEqual(BODY);
    expect(lookups).toEqual([NAME]);
    expect(dialled).toEqual([`${entry.address}:443`]);
    expect(seen).toEqual([{ servername: NAME, host: NAME, path: "/icon?size=16" }]);
  });

  it("hands a redirect back unfollowed, and carries the port to the connection and Host", async () => {
    routes.set(`${PUBLIC_V4}:8443`, good.port);
    const response = await fetchWith([v4(PUBLIC_V4)])(`https://${NAME}:8443/moved`);
    await response.body?.cancel();
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("https://elsewhere.example.test/next");
    expect(dialled).toEqual([`${PUBLIC_V4}:8443`]);
    expect(seen).toEqual([{ servername: NAME, host: `${NAME}:8443`, path: "/moved" }]);
  });

  it("verifies the certificate against the name, not the address, and tries no further address", async () => {
    routes.set(`${PUBLIC_V4_B}:443`, other.port).set(`${PUBLIC_V4}:443`, good.port);
    const answers = [v4(PUBLIC_V4_B), v4(PUBLIC_V4)];
    await expect(fetchWith(answers)(`https://${NAME}/`)).rejects.toMatchObject({
      code: "ERR_TLS_CERT_ALTNAME_INVALID",
    });
    expect(dialled).toEqual([`${PUBLIC_V4_B}:443`]);
    // The server with the right certificate is refused where that certificate is not a trust anchor.
    await expect(fetchWith([v4(PUBLIC_V4)], false)(`https://${NAME}/`)).rejects.toMatchObject({
      code: "DEPTH_ZERO_SELF_SIGNED_CERT",
    });
    expect(seen).toEqual([]);
  });

  it.each([
    ["refuses the connection", undefined],
    ["never completes it", "hang" as const],
  ])("moves to the next address when the first %s", async (_label, first) => {
    if (first !== undefined) routes.set(`${PUBLIC_V4_B}:443`, first);
    routes.set(`${PUBLIC_V4}:443`, good.port);
    const response = await fetchWith([v4(PUBLIC_V4_B), v4(PUBLIC_V4)])(`https://${NAME}/`);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(BODY);
    expect(lookups).toEqual([NAME]);
    expect(dialled).toEqual([`${PUBLIC_V4_B}:443`, `${PUBLIC_V4}:443`]);
  });

  it("fails with the last address's error when none accepts", async () => {
    await expect(
      fetchWith([v4(PUBLIC_V4_B), v4(PUBLIC_V4)])(`https://${NAME}/`),
    ).rejects.toMatchObject({ code: "ECONNREFUSED" });
    expect(dialled).toEqual([`${PUBLIC_V4_B}:443`, `${PUBLIC_V4}:443`]);
  });

  it("fails on an encoded body instead of handing it back undecoded", async () => {
    routes.set(`${PUBLIC_V4}:443`, good.port);
    await expect(fetchWith([v4(PUBLIC_V4)])(`https://${NAME}/encoded`)).rejects.toMatchObject({
      reason: "encoded_body",
    });
  });

  it("opens a connection of its own, and hands a body-less answer back as one", async () => {
    routes.set(`${PUBLIC_V4}:443`, good.port);
    await (await fetchWith([v4(PUBLIC_V4)])(`https://${NAME}/once`)).arrayBuffer();
    expect(seen[0]?.connection).toBe("close");
    const empty = await fetchWith([v4(PUBLIC_V4)])(`https://${NAME}/empty`);
    expect(empty.status).toBe(204);
    expect(empty.body).toBeNull();
  });

  it("ends a connection attempt, and a body that stalls, at the caller's signal", async () => {
    routes.set(`${PUBLIC_V4}:443`, "hang");
    // Longer than the attempt time: the last address is bounded by the signal alone.
    const signal = AbortSignal.timeout(net.getDefaultAutoSelectFamilyAttemptTimeout() + 150);
    await expect(fetchWith([v4(PUBLIC_V4)])(`https://${NAME}/`, { signal })).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(dialled).toEqual([`${PUBLIC_V4}:443`]);
    routes.set(`${PUBLIC_V4}:443`, good.port);
    const stalled = await fetchWith([v4(PUBLIC_V4)])(`https://${NAME}/stalled`, {
      signal: AbortSignal.timeout(1_000),
    });
    expect(stalled.status).toBe(200);
    await expect(stalled.arrayBuffer()).rejects.toBeDefined();
  });
});

describe("guardedFetch — a POST, and an answer taken as its status only", () => {
  const PAYLOAD = JSON.stringify({ kind: "notice", name: "Renée" });

  it("sends the method and the body with its length, to the address it checked", async () => {
    routes.set(`${PUBLIC_V4}:443`, good.port);
    const response = await fetchWith([v4(PUBLIC_V4)])(`https://${NAME}/hook`, {
      method: "POST",
      headers: { "content-type": "application/json", "Content-Length": "1" },
      body: PAYLOAD,
    });
    await response.body?.cancel();
    expect(response.status).toBe(200);
    expect(dialled).toEqual([`${PUBLIC_V4}:443`]);
    expect(posted).toEqual([
      {
        method: "POST",
        length: String(Buffer.byteLength(PAYLOAD)),
        encoding: undefined,
        body: PAYLOAD,
      },
    ]);
    // @ts-expect-error a GET carries no body
    const getWithBody: GuardedFetchInit = { body: PAYLOAD };
    expect(getWithBody.method).toBeUndefined();
  });

  it("starts no connection for a POST when one address the name resolves to is refused", async () => {
    const [refused] = REFUSED;
    if (refused === undefined) throw new Error("no refused address");
    const answers = [v4(PUBLIC_V4), refused];
    await expect(
      fetchWith(answers)(`https://${NAME}/hook`, { method: "POST", body: PAYLOAD }),
    ).rejects.toMatchObject({ name: "UrlGuardError", reason: "private_address" });
    expect(dialled).toEqual([]);
  });

  it("sends the body once, to the address that accepted, when the first refuses", async () => {
    routes.set(`${PUBLIC_V4}:443`, good.port);
    const response = await fetchWith([v4(PUBLIC_V4_B), v4(PUBLIC_V4)])(`https://${NAME}/hook`, {
      method: "POST",
      body: PAYLOAD,
    });
    await response.body?.cancel();
    expect(dialled).toEqual([`${PUBLIC_V4_B}:443`, `${PUBLIC_V4}:443`]);
    expect(posted.map((entry) => entry.body)).toEqual([PAYLOAD]);
  });

  it.each([
    ["an encoded body", "/encoded", 200],
    ["a body that stalls", "/stalled", 200],
    ["a redirect", "/moved", 302],
  ])("hands back the status of %s with no body and closes", async (_label, path, status) => {
    routes.set(`${PUBLIC_V4}:443`, good.port);
    const response = await fetchWith([v4(PUBLIC_V4)])(`https://${NAME}${path}`, {
      method: "POST",
      body: PAYLOAD,
      statusOnly: true,
    });
    expect(response.status).toBe(status);
    expect(response.body).toBeNull();
    // The connection is closed: afterEach waits for the process's sockets to return.
  });
});

describe("guardedFetch — a process that sends https through an environment proxy", () => {
  // `NODE_USE_ENV_PROXY` is read at startup, so the state exists only in a child.
  const script = `
    import https from "node:https";
    import { registerHooks } from "node:module";
    import net from "node:net";
    registerHooks({ resolve(specifier, context, next) {
      try { return next(specifier, context); } catch (error) {
        if (specifier.startsWith(".")) return next(specifier + ".ts", context);
        throw error;
      }
    } });
    let connects = 0, lookups = 0;
    net.Socket.prototype.connect = function () {
      connects += 1;
      process.nextTick(() => this.destroy(new Error("refused by the test")));
      return this;
    };
    const { createGuardedFetch } = await import(process.argv[1]);
    const lookup = async () => { lookups += 1; return [{ address: "${PUBLIC_V4}", family: 4 }]; };
    const outcome = await createGuardedFetch({ lookup })("https://${NAME}/").then(
      () => "response", (error) => error.reason ?? error.message);
    const option = typeof https.globalAgent.options.proxyEnv;
    console.log(JSON.stringify({ outcome, lookups, connects, option }));
  `;
  const run = (env: Record<string, string>, ...more: string[]) => {
    const flags = [
      "--experimental-transform-types",
      "--no-warnings",
      "--input-type=module",
      ...more,
    ];
    const module = new URL("./guarded-fetch.ts", import.meta.url).href;
    const child = spawnSync(process.execPath, [...flags, "--eval", script, module], {
      env: { ...process.env, ...env },
      encoding: "utf8",
    });
    return JSON.parse(child.stdout || JSON.stringify({ stderr: child.stderr })) as unknown;
  };

  it("refuses without resolving or connecting, where the same process without a proxy does both", () => {
    const refused = { outcome: "env_proxy", lookups: 0, connects: 0, option: "object" };
    const proxy = { HTTPS_PROXY: "http://127.0.0.1:1", https_proxy: "" };
    // The two ways Node is told to use the proxy. Each run also reports the
    // agent option the check reads: this pins that Node still sets it.
    expect(run({ ...proxy, NODE_USE_ENV_PROXY: "1" })).toEqual(refused);
    expect(run({ ...proxy, NODE_USE_ENV_PROXY: "" }, "--use-env-proxy")).toEqual(refused);
    expect(run({ NODE_USE_ENV_PROXY: "", HTTPS_PROXY: "", https_proxy: "" })).toEqual({
      outcome: "refused by the test",
      lookups: 1,
      connects: 1,
      option: "undefined",
    });
  });
});
