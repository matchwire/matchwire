// Acceptance tests for update-reader/egress-proxy.mjs: which requests reach the
// package registry, and what of them does (docs/decisions/0209). The real relay
// runs as a child beside a certificate made here, because it reads the one of
// the image from its own directory. A preloaded module makes its `listen` take
// a free port on 127.0.0.1 and turns every connection it opens to the stand-in
// for the registry: both addresses are fixed in the relay and it gets no
// setting for a test.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { connect as tlsConnect } from "node:tls";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const REGISTRY = "registry.npmjs.org";
const RELAY = fileURLToPath(new URL("../update-reader/egress-proxy.mjs", import.meta.url));
const FORWARDED = {
  accept: "application/json",
  "accept-encoding": "gzip",
  "if-none-match": '"an-etag"',
  "if-modified-since": "Sun, 27 Dec 2020 00:00:00 GMT",
};
/** A connection that is never answered fails its test instead of holding the lane. */
const LIMIT = { timeout: 60_000 };
let directory;
let certificate;
before(() => {
  directory = mkdtempSync(join(tmpdir(), "mw-egress-proxy-test-"));
  copyFileSync(RELAY, join(directory, "egress-proxy.mjs"));
  execFileSync(
    "openssl",
    [
      ...["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2"],
      ...["-subj", `/CN=${REGISTRY}`, "-addext", `subjectAltName=DNS:${REGISTRY}`],
      ...["-keyout", join(directory, "registry.key"), "-out", join(directory, "registry.crt")],
    ],
    { stdio: "ignore" },
  );
  certificate = readFileSync(join(directory, "registry.crt"));
});
after(() => rmSync(directory, { recursive: true, force: true }));

/** The registry's stand-in: `received` is every request it got, answered by `answer`. */
async function startRegistry(t, answer) {
  const received = [];
  const key = readFileSync(join(directory, "registry.key"));
  const server = createServer({ key, cert: certificate }, (request, response) => {
    const { method, url, headers } = request;
    received.push({ method, url, headers });
    answer(response, request);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { port: server.address().port, received };
}

const preload = (registryPort) =>
  `data:text/javascript,${encodeURIComponent(`
  import { Server, Socket } from "node:net";
  const { listen } = Server.prototype;
  Server.prototype.listen = function () {
    return listen.call(this, 0, "127.0.0.1", () => process.send(this.address().port));
  };
  const { connect } = Socket.prototype;
  Socket.prototype.connect = function (...args) {
    const connected = args.filter((arg) => typeof arg === "function");
    return connect.call(this, { host: "127.0.0.1", port: ${registryPort} }, ...connected);
  };
`)}`;

/**
 * The relay in front of the stand-in. `tunnel` opens the TLS connection a
 * client of the registry would, `ask` sends one request inside one, and `stop`
 * waits for the number of lines expected, because an answer can arrive before
 * its line is printed, and returns every line without its time.
 */
async function startRelay(t, registry, { trusts = true } = {}) {
  const { NODE_EXTRA_CA_CERTS: _, ...env } = process.env;
  if (trusts) env.NODE_EXTRA_CA_CERTS = join(directory, "registry.crt");
  const relay = join(directory, "egress-proxy.mjs");
  const child = spawn(process.execPath, ["--import", preload(registry.port), relay], {
    env,
    stdio: ["ignore", "pipe", "inherit", "ipc"],
  });
  t.after(() => child.kill());
  let printed = "";
  child.stdout.on("data", (chunk) => {
    printed += chunk;
  });
  const [port] = await once(child, "message");
  const address = { agent: false, host: "127.0.0.1", port };

  /** Sends one request and returns its answer; a CONNECT's has the bare socket. */
  const send = (options, body) =>
    new Promise((resolve, reject) => {
      const request = httpRequest(options);
      request.on("response", resolve).on("error", reject);
      request.on("connect", (response, socket) => resolve(Object.assign(response, { socket })));
      request.end(body);
    });
  const connect = (target) =>
    send({ ...address, method: "CONNECT", path: target }).then((response) => {
      t.after(() => response.socket.destroy());
      return response;
    });
  const tunnel = async () => {
    const { statusCode, socket } = await connect(`${REGISTRY}:443`);
    assert.equal(statusCode, 200);
    const inside = tlsConnect({ socket, servername: REGISTRY, ca: certificate });
    await once(inside, "secureConnect");
    return inside;
  };
  return {
    connect,
    plain: (path) => send({ ...address, path }),
    ask: async (method, path, { headers = {}, body } = {}) => {
      const inside = await tunnel();
      return send({ createConnection: () => inside, method, path, headers }, body);
    },
    stop: async (expected) => {
      const signal = AbortSignal.timeout(10_000);
      while (printed.split("\n").length <= expected) await once(child.stdout, "data", { signal });
      const closed = once(child, "close");
      child.kill();
      await closed;
      return printed
        .trim()
        .split("\n")
        .map((line) => {
          const { at, ...entry } = JSON.parse(line);
          assert.ok(at);
          return entry;
        });
    },
  };
}

async function bytesOf(response) {
  const chunks = [];
  for await (const chunk of response) chunks.push(chunk);
  return Buffer.concat(chunks);
}

const READS = [
  "/left-pad",
  "/@scope/name",
  "/@scope%2fname",
  "/@scope%2Fname",
  "/JSONStream",
  "/left-pad/-/left-pad-1.3.0.tgz",
  "/@scope/name/-/name-1.0.0-rc.1.tgz",
  "/-/npm/v1/attestations/left-pad@1.3.0",
  "/-/npm/v1/attestations/@scope%2fname@1.0.0-rc.1",
];

test("a read of a package reaches the registry with four headers at most", LIMIT, async (t) => {
  const registry = await startRegistry(t, (response) => {
    response.writeHead(200, { "set-cookie": "a=b", etag: '"an-etag"' }).end("the answer");
  });
  const relay = await startRelay(t, registry);
  const headers = {
    ...FORWARDED,
    authorization: "Bearer placeholder",
    cookie: "a=b",
    "user-agent": "a-client",
    "npm-command": "install",
    "x-other": "other",
  };
  const asked = ["GET", "HEAD"].flatMap((method) => READS.map((path) => ({ method, path })));
  for (const { method, path } of asked) {
    const response = await relay.ask(method, path, { headers });
    assert.equal(response.statusCode, 200, path);
    assert.equal(response.headers.etag, '"an-etag"');
    assert.equal(response.headers["set-cookie"], undefined);
    assert.equal((await bytesOf(response)).toString(), method === "GET" ? "the answer" : "");
  }
  assert.deepEqual(
    registry.received.map(({ method, url }) => ({ method, path: url })),
    asked,
  );
  for (const request of registry.received) {
    const { host, connection: _, ...sent } = request.headers;
    assert.equal(host, REGISTRY);
    assert.deepEqual(sent, FORWARDED);
  }
  assert.deepEqual(
    await relay.stop(asked.length),
    asked.map((request) => ({ ...request, status: 200 })),
  );
});

test("every other request is refused and the registry receives none of it", LIMIT, async (t) => {
  const registry = await startRegistry(t, (response) => response.end("the answer"));
  const relay = await startRelay(t, registry);
  const read = "/left-pad";
  const cases = [
    ...["PUT", "POST", "PATCH", "DELETE", "OPTIONS", "CONNECT"].map((method) => [method, read]),
    ["PUT", read, { body: "{}" }],
    ["POST", "/-/npm/v1/attestations/left-pad@1.3.0", { body: "{}" }],
    ["GET", read, { headers: { "content-length": "2" }, body: "{}" }, "body"],
    ["HEAD", read, { headers: { "content-length": "2" }, body: "{}" }, "body"],
    ["GET", read, { headers: { "transfer-encoding": "chunked" }, body: "{}" }, "body"],
    ...[
      "/",
      "//left-pad",
      "/left-pad/",
      "/left-pad/1.3.0",
      "/left-pad?a=b",
      "/left-pad/-/left-pad-1.3.0.tgz?a=b",
      "/left-pad/-/left-pad-1.3.0.zip",
      "/left-pad/-/other/left-pad-1.3.0.tgz",
      "/left-pad/../other",
      "/left-pad%2fother",
      "/left-pad%00",
      "/@scope",
      "/@scope/name/other",
      "/@scope%252fname",
      "/-",
      "/_other",
      "/-/ping",
      "/-/whoami",
      "/-/v1/search",
      "/-/npm/v1/user",
      "/-/npm/v1/attestations/left-pad",
      "/-/npm/v1/attestations/left-pad@1.3.0/other",
      `https://${REGISTRY}/left-pad`,
      "https://example.com/left-pad",
      `/${"a".repeat(300)}`,
    ].map((path) => ["GET", path, {}, "path"]),
  ];
  for (const [method, path, options] of cases) {
    const response = await relay.ask(method, path, options);
    assert.equal(response.statusCode, 403, `${method} ${path}`);
    response.resume();
  }
  const targets = [
    "example.com:443",
    `${REGISTRY}:80`,
    `${REGISTRY}.example.com:443`,
    `other.${REGISTRY}:443`,
  ];
  for (const target of targets) assert.equal((await relay.connect(target)).statusCode, 403, target);
  const plain = `http://${REGISTRY}/left-pad`;
  assert.equal((await relay.plain(plain)).statusCode, 403);

  assert.deepEqual(registry.received, []);
  assert.deepEqual(await relay.stop(cases.length + targets.length + 1), [
    ...cases.map(([method, path, , refused = "method"]) => ({ method, path, refused })),
    ...targets.map((path) => ({ method: "CONNECT", path, refused: "host" })),
    { method: "GET", path: plain, refused: "host" },
  ]);
});

test("a path or a header of 300 characters is the longest that is sent on", LIMIT, async (t) => {
  const registry = await startRegistry(t, (response) => response.end());
  const relay = await startRelay(t, registry);
  const longest = `/${"a".repeat(299)}`;
  const headers = { accept: "a".repeat(300), "if-none-match": "a".repeat(301) };
  assert.equal((await relay.ask("GET", longest, { headers })).statusCode, 200);
  assert.equal((await relay.ask("GET", `${longest}a`)).statusCode, 403);
  assert.deepEqual(
    registry.received.map(({ url }) => url),
    [longest],
  );
  assert.equal(registry.received[0].headers.accept, headers.accept);
  assert.equal(registry.received[0].headers["if-none-match"], undefined);
});

test(
  "the registry's answer comes back as it came, and a redirect is not followed",
  LIMIT,
  async (t) => {
    const zipped = gzipSync("the metadata");
    const answers = {
      "/zipped": [200, { "content-encoding": "gzip", "content-length": zipped.length }, zipped],
      "/unchanged": [304, { etag: '"an-etag"' }],
      "/missing": [404, { "content-type": "application/json" }, '{"error":"not found"}'],
      "/moved": [302, { location: "https://example.com/left-pad" }],
    };
    const registry = await startRegistry(t, (response, request) => {
      const [status, headers, body] = answers[request.url];
      response.writeHead(status, headers).end(body);
    });
    const relay = await startRelay(t, registry);
    for (const [path, [status, headers, body = ""]] of Object.entries(answers)) {
      const response = await relay.ask("GET", path);
      assert.equal(response.statusCode, status);
      for (const [name, value] of Object.entries(headers)) {
        assert.equal(response.headers[name], String(value));
      }
      assert.deepEqual(await bytesOf(response), Buffer.from(body));
    }
    assert.equal(registry.received.length, 4);
  },
);

test("an answer that breaks off is not delivered as a complete one", LIMIT, async (t) => {
  const answers = [];
  const registry = await startRegistry(t, (response) => {
    answers.push(response);
    response.write("the first part");
  });
  const relay = await startRelay(t, registry);
  const response = await relay.ask("GET", "/left-pad");
  const [part] = await once(response, "data");
  assert.equal(part.toString(), "the first part");
  answers[0].destroy();
  await assert.rejects(bytesOf(response), { code: "ECONNRESET" });
  const [line, ...more] = await relay.stop(1);
  assert.match(line.broken, /^[A-Z][A-Z_]+$/);
  assert.deepEqual(line, {
    method: "GET",
    path: "/left-pad",
    status: 200,
    broken: line.broken,
  });
  assert.deepEqual(more, []);
});

test("a registry whose certificate no authority vouches for receives nothing", LIMIT, async (t) => {
  const registry = await startRegistry(t, (response) => response.end("the answer"));
  const relay = await startRelay(t, registry, { trusts: false });
  assert.equal((await relay.ask("GET", "/left-pad")).statusCode, 502);
  assert.deepEqual(registry.received, []);
  assert.deepEqual(await relay.stop(1), [
    { method: "GET", path: "/left-pad", status: 502, broken: "DEPTH_ZERO_SELF_SIGNED_CERT" },
  ]);
});
