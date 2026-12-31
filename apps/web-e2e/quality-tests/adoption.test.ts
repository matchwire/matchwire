import assert from "node:assert/strict";
import { test, mock } from "node:test";
import { createServer } from "node:http";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConnection } from "@playwright/mcp";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { chromium, type Page } from "quality-playwright";
import { QualityBrowserOwner } from "../helpers/quality-browser-owner.ts";
import { assertUiManifest } from "../helpers/quality-ui-boundary.ts";

test("public owned context adopts upstream tools, native form and hydration without output files", async () => {
  const posts: string[] = [];
  const app = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    if (request.method === "POST") posts.push(body);
    response.setHeader("Content-Type", "text/html");
    response.setHeader("Set-Cookie", "synthetic=present; Path=/; HttpOnly");
    response.end(`<title>Owned UI</title><h1>Own conversation</h1>
      <form method="post"><label>Message<input name="message"></label><button>Send</button></form>
      <a href="/next">Next</a><p>${request.headers.cookie ?? "empty"}</p>
      <script>document.body.dataset.hydrated='yes'</script>`);
  });
  await new Promise<void>((done) => app.listen(0, "127.0.0.1", done));
  const address = app.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  const output = await mkdtemp(join(tmpdir(), "mw-ui-adoption-"));
  const owner = new QualityBrowserOwner({
    deadline: Date.now() + 60_000,
    signal: new AbortController().signal,
    locale: "en-US",
    timezoneId: "Asia/Tokyo",
  });
  const client = new Client({ name: "adoption", version: "1" });
  let server: Awaited<ReturnType<typeof createConnection>> | undefined;
  try {
    const lane = await owner.startBrowserWith<Page>(origin, (options) => chromium.launch(options));
    const page = await lane.page();
    await page.goto(origin);
    server = await createConnection(
      {
        capabilities: ["testing"],
        outputDir: output,
        snapshot: { mode: "none" },
        saveSession: false,
        imageResponses: "omit",
        codegen: "none",
      },
      async () => page.context(),
    );
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b);
    await client.connect(a);
    const manifest = await client.listTools();
    assertUiManifest(manifest);
    assert.throws(() => assertUiManifest({ tools: manifest.tools.slice(1) }));
    const first = manifest.tools[0];
    assert.ok(first);
    assert.throws(() => assertUiManifest({ tools: [...manifest.tools, first] }));
    const widened = structuredClone(manifest);
    assert.ok(widened.tools[0]);
    widened.tools[0].inputSchema.properties = { unexpected: { type: "string" } };
    assert.throws(() => assertUiManifest(widened));
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const result = await client.callTool({ name, arguments: args });
      assert.notEqual(result.isError, true, JSON.stringify(result));
      return result;
    };
    await call("browser_snapshot");
    await call("browser_navigate", { url: `${origin}/next` });
    await call("browser_navigate_back");
    await call("browser_type", {
      target: "getByRole('textbox', { name: 'Message' })",
      text: "Synthetic office days",
    });
    await call("browser_press_key", { key: "End" });
    await call("browser_generate_locator", { target: "getByRole('button', { name: 'Send' })" });
    await call("browser_click", { target: "getByRole('button', { name: 'Send' })" });
    await call("browser_wait_for", { time: 0.01 });
    await call("browser_snapshot");
    assert.deepEqual(posts, ["message=Synthetic+office+days"]);
    assert.match(await page.locator("body").innerText(), /synthetic=present/);
    assert.equal(await page.locator("body").getAttribute("data-hydrated"), "yes");
    assert.equal(page.context().pages().length, 1);
    await client.close();
    await server.close();
    assert.equal(page.isClosed(), false);
    assert.deepEqual(await readdir(output), []);
    assert.equal(owner.blocked, false);
  } finally {
    await client.close();
    await server?.close();
    assert.equal(await owner.close(), true);
    app.closeAllConnections();
    await new Promise<void>((done) => app.close(() => done()));
    await rm(output, { recursive: true, force: true });
  }
});

test("injected browser preserves redirect, popup, frame, WebSocket and worker refusal", async () => {
  let received = 0,
    workers = 0;
  const outside = createServer((_req, res) => {
    received++;
    res.end("outside");
  });
  const app = createServer((req, res) => {
    if (req.url === "/hop") {
      res.writeHead(302, { location: destination }).end();
      return;
    }
    if (req.url === "/worker.js") workers++;
    res.setHeader("Content-Type", "text/html");
    res.end("<body>owned</body>");
  });
  const listen = async (server: ReturnType<typeof createServer>) => {
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    return `http://127.0.0.1:${address.port}`;
  };
  const destination = await listen(outside),
    origin = await listen(app);
  const owner = new QualityBrowserOwner({
    deadline: Date.now() + 60_000,
    signal: new AbortController().signal,
    locale: "en-US",
    timezoneId: "Asia/Tokyo",
  });
  try {
    const lane = await owner.startBrowserWith<Page>(origin, (options) => chromium.launch(options));
    const page = await lane.page();
    for (const url of [destination, `${origin}/hop`]) {
      const denied = await page.context().newPage();
      await denied.goto(url).catch(() => {});
      await denied.close();
    }
    await page.goto(origin);
    const popup = page.waitForEvent("popup");
    await page.evaluate((url) => {
      window.open(url);
      const frame = document.createElement("iframe");
      frame.src = url;
      document.body.append(frame);
    }, `${origin}/hop`);
    await (await popup).waitForLoadState().catch(() => {});
    await page.waitForLoadState("networkidle");
    await page.evaluate(
      async (url) => {
        await new Promise<void>((done) => {
          const socket = new WebSocket(url);
          socket.onerror = () => done();
          socket.onclose = () => done();
        });
        await navigator.serviceWorker.register("/worker.js").catch(() => {});
      },
      destination.replace("http:", "ws:"),
    );
    assert.equal(owner.blocked, true);
    assert.deepEqual([received, workers], [0, 0]);
  } finally {
    assert.equal(await owner.close(), true);
    for (const server of [app, outside]) {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    }
  }
});

test("injected browser joins late acquisition, abort and failed release", async () => {
  for (const stage of ["launch", "context", "cleanup"] as const) {
    const abort = new AbortController();
    const owner = new QualityBrowserOwner({
      deadline: Date.now() + 60_000,
      signal: abort.signal,
      locale: "en-US",
      timezoneId: "Asia/Tokyo",
    });
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    try {
      const start = owner.startBrowserWith<Page>("http://127.0.0.1:1", async (options) => {
        browser = await chromium.launch(options);
        if (stage === "launch") abort.abort();
        const original = browser.newContext.bind(browser);
        mock.method(browser, "newContext", async (...args: Parameters<typeof original>) => {
          const context = await original(...args);
          if (stage === "context") abort.abort();
          if (stage === "cleanup") {
            const close = context.close.bind(context);
            mock.method(context, "close", async () => {
              await close();
              throw new Error("release failed");
            });
          }
          return context;
        });
        return browser;
      });
      if (stage === "launch") await assert.rejects(start);
      else {
        const lane = await start;
        if (stage === "context") await assert.rejects(lane.page());
        else await lane.page();
      }
      const closing = owner.close();
      assert.equal(owner.close(), closing);
      assert.equal(await closing, stage !== "cleanup");
      assert.equal(browser?.isConnected(), false);
    } finally {
      await owner.close();
      mock.restoreAll();
    }
  }
});
