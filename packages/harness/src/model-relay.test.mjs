// Acceptance tests for update-reader/model-relay.mjs: the record of a request
// (docs/decisions/0209). The real relay runs as a child, and a preloaded module
// makes its `listen` take a free port on 127.0.0.1 and report it, because the
// address is fixed in the relay and it gets no setting for a test.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const RELAY = fileURLToPath(new URL("../update-reader/model-relay.mjs", import.meta.url));
const KEY = "placeholder-for-the-credential";
const MODEL = "model-on-the-list";
const FREE_PORT = `data:text/javascript,${encodeURIComponent(`
  import { Server } from "node:net";
  const { listen } = Server.prototype;
  Server.prototype.listen = function () {
    return listen.call(this, 0, "127.0.0.1", () => process.send(this.address().port));
  };
`)}`;

/** An upstream on a free port that answers with `answer(response)`. */
async function startUpstream(t, answer) {
  const server = createServer((request, response) => {
    request.resume().on("end", () => answer(response));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${server.address().port}`;
}

/** The relay in front of `upstream`: `ask` sends one request, `stop` returns the lines it printed. */
async function startRelay(t, upstream) {
  const child = spawn(process.execPath, ["--import", FREE_PORT, RELAY], {
    env: { ...process.env, MODEL_KEY: KEY, MODEL_ALLOW: MODEL, MODEL_UPSTREAM: upstream },
    stdio: ["ignore", "pipe", "inherit", "ipc"],
  });
  t.after(() => child.kill());
  let printed = "";
  child.stdout.on("data", (chunk) => {
    printed += chunk;
  });
  const [port] = await once(child, "message");
  const body = JSON.stringify({ model: MODEL });
  return {
    received: body.length,
    ask: () => fetch(`http://127.0.0.1:${port}/v1/messages`, { method: "POST", body }),
    stop: async () => {
      const closed = once(child, "close");
      child.kill();
      await closed;
      return printed.trim().split("\n");
    },
  };
}

test("an answer that breaks off has its line, and a complete one keeps the line it had", async (t) => {
  const part = `the first part, with ${KEY} in it`;
  const answers = [];
  const upstream = await startUpstream(t, (response) => {
    answers.push(response);
    response.writeHead(200, { "content-type": "text/plain" });
    if (answers.length === 1) response.end(part);
    else response.write(part);
  });
  const relay = await startRelay(t, upstream);

  assert.equal(await (await relay.ask()).text(), part);

  const broken = (await relay.ask()).body.getReader();
  assert.equal(Buffer.from((await broken.read()).value).toString(), part);
  answers[1].destroy();
  await assert.rejects(broken.read(), "the relay must not end a broken answer as a complete one");

  const lines = await relay.stop();
  assert.ok(!lines.join("\n").includes(KEY), "a line holds the key");
  const [complete, brokenOff, ...more] = lines.map((line) => {
    const { at, ...entry } = JSON.parse(line);
    assert.ok(at);
    return entry;
  });
  const line = {
    path: "/v1/messages",
    model: MODEL,
    status: 200,
    received: relay.received,
    sent: part.length,
  };
  assert.deepEqual(complete, line);
  assert.match(brokenOff?.broken ?? "no line", /^[A-Z][A-Z_]+$/);
  assert.deepEqual(brokenOff, { ...line, broken: brokenOff.broken });
  assert.deepEqual(more, []);
});
