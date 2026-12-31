import assert from "node:assert/strict";
import { test, mock } from "node:test";
import childProcess from "node:child_process";
import http, { createServer, request, type Server } from "node:http";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium, type Browser, type BrowserContext } from "@playwright/test";
import { stopQualityProcess } from "../../backend/src/testing/quality-process.ts";
import { failureReason } from "../../backend/src/testing/quality-resources.ts";
import { ownedCookies, QualityBrowserOwner } from "./quality-browser-owner.ts";

async function serve(server: Server) {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
}
async function stop(server: Server) {
  server.closeAllConnections();
  await new Promise<void>((done) => server.close(() => done()));
  assert.equal(server.listening, false);
}
function owner(signal = new AbortController().signal) {
  return new QualityBrowserOwner({
    deadline: Date.now() + 60_000,
    signal,
    locale: "en-US",
    timezoneId: "Asia/Tokyo",
  });
}

test("redirect-boundary / native-http-semantics / capability-boundary", async () => {
  let received = 0,
    connections = 0,
    upgrades = 0,
    workers = 0;
  const other = createServer((_req, res) => {
    received++;
    res.end("outside");
  });
  other.on("connection", () => connections++);
  other.on("upgrade", (_req, socket) => {
    upgrades++;
    socket.destroy();
  });
  const outside = await serve(other);
  const methods: string[] = [];
  const app = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    if (req.url === "/sw.js") workers++;
    const route = req.url ?? "/";
    if (route === "/escape" || route === "/hop") {
      res.writeHead(302, { location: route === "/hop" ? "/escape" : outside }).end();
      return;
    }
    if (route === "/same") {
      res.writeHead(302, { location: "/" }).end();
      return;
    }
    if (route.startsWith("/post")) {
      res.writeHead(Number(route.slice(5)), { location: "/echo" }).end();
      return;
    }
    if (route === "/echo") methods.push(`${req.method}:${body}`);
    if (route === "/cookies") res.setHeader("Set-Cookie", ["a=one; Path=/", "b=two; Path=/"]);
    res.setHeader("Content-Type", "text/html");
    res.end(
      `<body>${req.headers.cookie ?? "empty"}<script>document.body.dataset.hydrated='yes'</script></body>`,
    );
  });
  const origin = await serve(app);
  const owned = owner();
  const temp = await mkdtemp(join(tmpdir(), "mw-browser-owner-"));
  let connects = 0;
  let browser: Browser | undefined,
    proxy: Server | undefined,
    proxyAddress = "";
  const create = http.createServer;
  const proxySpy = mock.method(http, "createServer", (...args: Parameters<typeof create>) => {
    proxy = create(...args);
    proxy.on("connect", () => connects++);
    return proxy;
  });
  const launch = chromium.launch.bind(chromium);
  const launchSpy = mock.method(
    chromium,
    "launch",
    async (options: Parameters<typeof chromium.launch>[0]) => {
      proxyAddress = options?.proxy?.server ?? "";
      browser = await launch(options);
      return browser;
    },
  );
  try {
    await owned.startBrowser(origin);
    proxySpy.mock.restore();
    launchSpy.mock.restore();
    const page = await owned.page(origin),
      isolated = await owned.page(origin);
    assert.equal(page.url(), "about:blank");
    for (const path of ["/", "/same", "/cookies"]) await page.goto(path);
    await page.reload();
    assert.equal(await page.locator("body").innerText(), "a=one; b=two");
    assert.equal(await page.locator("body").getAttribute("data-hydrated"), "yes");
    await isolated.goto("/");
    assert.equal(await isolated.locator("body").innerText(), "empty");
    for (const status of [303, 307])
      await page.evaluate(async (status) => {
        await fetch(`/post${status}`, { method: "POST", body: "payload" });
      }, status);
    assert.deepEqual(methods, ["GET:", "POST:payload"]);
    const before = connects;
    assert.equal((await page.request.get("/calendar.ics")).status(), 403);
    assert.equal(connects, before + 1);
    assert.equal(await page.evaluate(async () => (await fetch("/calendar.ics")).status), 200);
    for (const url of [outside, `${origin}/escape`, `${origin}/hop`]) {
      const denied = await page.context().newPage();
      await denied.goto(url).catch(() => {});
      await denied.close();
    }
    await page.goto(origin);
    const popupPromise = page.waitForEvent("popup");
    await page.evaluate((url) => {
      window.open(url);
      const frame = document.createElement("iframe");
      frame.src = url;
      document.body.append(frame);
    }, `${origin}/escape`);
    const popup = await popupPromise;
    await popup.waitForLoadState().catch(() => {});
    await page.waitForLoadState("networkidle");
    assert.equal(received, 0);
    assert.equal(owned.blocked, true);
    // Reach CONNECT without context routing, as redirects do.
    await page.context().unrouteAll();
    for (const protocol of ["ws:", "wss:"])
      await page.evaluate(
        (url) =>
          new Promise<void>((done) => {
            const socket = new WebSocket(url);
            socket.onerror = () => done();
            socket.onclose = () => done();
          }),
        outside.replace("http:", protocol),
      );
    const raw = await browser!.newContext();
    const rawPage = await raw.newPage();
    for (const protocol of ["ws:", "wss:"])
      await rawPage.evaluate(
        (url) =>
          new Promise<void>((done) => {
            const socket = new WebSocket(url);
            socket.onerror = () => done();
          }),
        outside.replace("http:", protocol),
      );
    await rawPage.goto(outside.replace("http:", "https:")).catch(() => {});
    await raw.close();
    assert.deepEqual([received, connections, upgrades], [0, 0, 0]);
    await page.goto(origin);
    await page.evaluate(async () => {
      await navigator.serviceWorker.register("/sw.js").catch(() => {});
    });
    assert.equal(workers, 0);
    assert.equal(await page.evaluate(() => navigator.serviceWorker.controller), null);
    const file = join(temp, "document.html");
    await writeFile(file, "<body>local</body>");
    for (const url of ["data:text/html,<body>local</body>", pathToFileURL(file).href]) {
      await page.goto(url);
      assert.equal(await page.locator("body").innerText(), "local");
      await page.evaluate(async (url) => {
        await fetch(url).catch(() => {});
      }, outside);
    }
    await new Promise<void>((done, fail) => {
      const req = request(
        proxyAddress,
        { headers: { Connection: "Upgrade", Upgrade: "websocket" } },
        (res) => {
          assert.equal(res.statusCode, 403);
          res.resume();
          res.on("end", done);
        },
      );
      req.on("error", fail);
      req.end();
    });
    await stop(proxy!);
    await page.goto(outside).catch(() => {});
    assert.equal(received, 0);
    assert.equal(connections, 0);
    const context = page.context();
    let closed = false;
    context.once("close", () => {
      closed = true;
    });
    const closing = owned.close();
    assert.equal(owned.close(), closing);
    assert.equal(await closing, true);
    assert.equal(await owned.close(), true);
    assert.equal(closed, true);
    assert.equal(browser!.isConnected(), false);
  } finally {
    proxySpy.mock.restore();
    launchSpy.mock.restore();
    await owned.close();
    await stop(app);
    await stop(other);
    await rm(temp, { recursive: true, force: true });
  }
});

test("owned-cookies: the jar is read by host, Secure or not, and never for another host", async () => {
  // What a pinless production server sets on the loopback origin, beside a
  // cookie a pinned or non-production server would set.
  const app = createServer((_req, res) => {
    res.setHeader("Set-Cookie", [
      "__Secure-owned.session_token=secure-value; Path=/; Secure; HttpOnly; SameSite=Lax",
      "owned.plain=plain-value; Path=/; HttpOnly; SameSite=Lax",
    ]);
    res.end("ready");
  });
  const origin = await serve(app);
  const owned = owner();
  try {
    await owned.startBrowser(origin);
    const page = await owned.page(origin);
    await page.goto("/");
    const context = page.context();
    await context.addCookies([
      { name: "elsewhere", value: "other-host", domain: "localhost", path: "/" },
    ]);
    assert.equal((await context.cookies()).length, 3);
    const cookies = await ownedCookies(context, origin);
    assert.deepEqual(
      cookies
        .map(({ name, value, domain, secure, httpOnly }) => ({
          name,
          value,
          domain,
          secure,
          httpOnly,
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      [
        {
          name: "__Secure-owned.session_token",
          value: "secure-value",
          domain: "127.0.0.1",
          secure: true,
          httpOnly: true,
        },
        {
          name: "owned.plain",
          value: "plain-value",
          domain: "127.0.0.1",
          secure: false,
          httpOnly: true,
        },
      ],
    );
    assert.equal(await owned.close(), true);
  } finally {
    await owned.close();
    await stop(app);
  }
});

test("owned-lifecycle: partial acquisition, abort, cleanup failure, repeat close", async () => {
  for (const stage of ["launch", "context", "acquired", "cleanup"] as const) {
    const controller = new AbortController(),
      owned = owner(controller.signal);
    const app = createServer((_req, res) => res.end("ready"));
    const origin = await serve(app);
    let proxy: Server | undefined;
    const create = http.createServer;
    const proxySpy = mock.method(http, "createServer", (...args: Parameters<typeof create>) => {
      proxy = create(...args);
      return proxy;
    });
    let browser: Browser | undefined,
      context: BrowserContext | undefined,
      closed = false;
    const launch = chromium.launch.bind(chromium);
    const launchSpy = mock.method(
      chromium,
      "launch",
      async (options: Parameters<typeof chromium.launch>[0]) => {
        browser = await launch(options);
        if (stage === "launch") controller.abort();
        const createContext = browser.newContext.bind(browser);
        mock.method(
          browser,
          "newContext",
          async (options: Parameters<Browser["newContext"]>[0]) => {
            context = await createContext(options);
            context.once("close", () => {
              closed = true;
            });
            if (stage === "context") controller.abort();
            if (stage === "cleanup") {
              const close = context.close.bind(context);
              mock.method(context, "close", async () => {
                await close();
                throw new Error("release failed");
              });
            }
            return context;
          },
        );
        return browser;
      },
    );
    try {
      if (stage === "launch") await assert.rejects(owned.startBrowser(origin));
      else {
        await owned.startBrowser(origin);
        if (stage === "context") await assert.rejects(owned.page(origin));
        else await owned.page(origin);
      }
      if (stage === "acquired") controller.abort();
      const closing = owned.close();
      assert.equal(owned.close(), closing);
      assert.equal(await closing, stage !== "cleanup");
      assert.equal(browser?.isConnected(), false);
      assert.equal(proxy?.listening, false);
      if (context) assert.equal(closed, true);
    } finally {
      launchSpy.mock.restore();
      proxySpy.mock.restore();
      await owned.close();
      await stop(app);
    }
  }
  const spawn = childProcess.spawn;
  {
    // The parent chooses no port: the child binds 127.0.0.1:0, prints the
    // origin it bound, and that line is the origin startWeb returns.
    const owned = owner();
    let child: ReturnType<typeof spawn> | undefined;
    const spy = mock.method(
      childProcess,
      "spawn",
      (_command: string, _args: string[], options: childProcess.SpawnOptions) => {
        child = spawn(
          process.execPath,
          [
            "-e",
            `const server = require("node:http").createServer((req, res) => {
            res.statusCode = req.url === "/signin" ? 200 : 404;
            res.end("quality");
          });
          server.listen(0, "127.0.0.1", () => {
            process.stdout.write("[web] listening on http://127.0.0.1:" + server.address().port + "\\n");
          });`,
          ],
          { ...options, stdio: ["ignore", "pipe", "ignore"] },
        );
        return child;
      },
    );
    try {
      const origin = await owned.startWeb("postgres://localhost/mw_test_owner");
      assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
      const call = spy.mock.calls[0];
      assert.ok(call);
      const env = (call.arguments[2] as { env: Record<string, string> }).env;
      assert.equal(env.PORT, "0");
      assert.equal(env.HOST, "127.0.0.1");
      assert.equal(env.BETTER_AUTH_URL, undefined);
      const response = await fetch(`${origin}/signin`);
      assert.equal(await response.text(), "quality");
      assert.equal(await owned.close(), true);
      if (child?.pid) assert.throws(() => process.kill(-child!.pid!, 0), { code: "ESRCH" });
    } finally {
      spy.mock.restore();
      await owned.close();
    }
  }
  for (const failure of ["spawn", "readiness"] as const) {
    const controller = new AbortController(),
      owned = owner(controller.signal);
    let child: ReturnType<typeof spawn> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let started = false;
    let spawnError: string | undefined;
    let group: string | undefined;
    const spy = mock.method(childProcess, "spawn", () => {
      child = spawn(
        failure === "spawn" ? "/nonexistent-quality-executable" : process.execPath,
        ["-e", "setInterval(() => {}, 1000)"],
        { detached: true, stdio: "ignore" },
      );
      child.once("error", (error: NodeJS.ErrnoException) => {
        spawnError = error.code;
      });
      child.once("spawn", () => {
        started = true;
        if (failure === "readiness") timer = setTimeout(() => controller.abort(), 150);
      });
      return child;
    });
    try {
      const rejection = await owned
        .startWeb("postgres://localhost/mw_test_owner")
        .then(() => "unexpected success", failureReason);
      const clean = await owned.close();
      if (child?.pid) {
        try {
          process.kill(-child.pid, 0);
          group = "present";
        } catch (error) {
          group = (error as NodeJS.ErrnoException).code ?? "unknown";
        }
      }
      const missing = failure === "spawn";
      assert.deepEqual(
        {
          started,
          spawnError,
          aborted: controller.signal.aborted,
          rejection,
          clean,
          failures: owned.releaseFailures(),
          group,
        },
        {
          started: !missing,
          spawnError: missing ? "ENOENT" : undefined,
          aborted: !missing,
          rejection: missing ? "quality server unavailable" : "quality browser deadline",
          clean: true,
          failures: [],
          group: missing ? undefined : "ESRCH",
        },
        failure,
      );
    } finally {
      clearTimeout(timer);
      spy.mock.restore();
      await owned.close();
      if (child?.pid && group !== "ESRCH") await stopQualityProcess(child);
    }
  }
});
