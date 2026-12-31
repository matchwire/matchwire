import assert from "node:assert/strict";
import childProcess, { type ChildProcess } from "node:child_process";
import http, { request, type IncomingHttpHeaders } from "node:http";
import { createRequire } from "node:module";
import type { Socket } from "node:net";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium, type Page } from "@playwright/test";
import {
  qualityProductEnv,
  stopQualityProcess,
} from "../../backend/src/testing/quality-process.ts";
import { QualityResources } from "../../backend/src/testing/quality-resources.ts";
import { listeningOrigin } from "../../web/app/testing/production-server.ts";

const originalFetch = globalThis.fetch;
const require = createRequire(new URL("../../backend/package.json", import.meta.url));
function headers(input: IncomingHttpHeaders) {
  const result = { ...input };
  for (const name of [
    "connection",
    "proxy-connection",
    "proxy-authorization",
    "proxy-authenticate",
    "keep-alive",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
    ...(input.connection ?? "")
      .toLowerCase()
      .split(",")
      .map((s) => s.trim()),
  ])
    delete result[name];
  return result;
}
async function listen(server: http.Server) {
  await new Promise<void>((done, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", done);
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
}

type OwnedContext<P> = {
  once(event: "close", callback: () => void): unknown;
  close(): Promise<void>;
  newPage(): Promise<P>;
  route(
    url: string,
    callback: (route: {
      request(): { url(): string };
      continue(): Promise<void>;
      abort(reason: string): Promise<void>;
    }) => Promise<void>,
  ): Promise<unknown>;
  routeWebSocket(
    url: string,
    callback: (socket: { close(): Promise<void> }) => void,
  ): Promise<unknown>;
};
type OwnedBrowser<P> = {
  close(): Promise<void>;
  newContext(options: {
    baseURL: string;
    locale: string;
    timezoneId: string;
    serviceWorkers: "block";
  }): Promise<OwnedContext<P>>;
};
export type QualityBrowserLauncher<P> = (options: {
  proxy: { server: string; bypass: string };
  timeout: number;
}) => Promise<OwnedBrowser<P>>;

/**
 * The cookies an owned context holds for the owned origin's host, whatever
 * their `Secure` attribute. The jar is read whole and narrowed by host here:
 * Playwright's URL-filtered read drops a `Secure` cookie for a plain-http
 * origin unless the host is `localhost`, and a pinless production server
 * issues exactly that cookie on `127.0.0.1`. Cookies carry no port, so host
 * equality is the whole ownership test.
 */
export async function ownedCookies<C extends { domain: string }>(
  context: { cookies(): Promise<C[]> },
  origin: string,
): Promise<C[]> {
  const host = new URL(origin).hostname;
  return (await context.cookies()).filter((cookie) => cookie.domain === host);
}

/** HTTP egress boundary; callers constrain inputs before giving tools to an actor. */
export class QualityBrowserOwner {
  blocked = false;
  private resources = new QualityResources();
  private browser?: { close(): Promise<void> };
  private defaultPage?: () => Promise<Page>;
  private defaultOrigin?: string;
  private server?: ChildProcess;
  private pending = new Set<Promise<unknown>>();
  private closing?: Promise<boolean>;
  private stopped = false;
  private interruption?: Promise<void>;
  private interruptedClean = true;
  private startupDeadline: number;
  private interrupt: () => void;
  private options: {
    deadline: number;
    signal: AbortSignal;
    locale: string;
    timezoneId: string;
    parentOwnsProcessGroup?: boolean;
  };
  constructor(options: {
    deadline: number;
    signal: AbortSignal;
    locale: string;
    timezoneId: string;
    parentOwnsProcessGroup?: boolean;
  }) {
    this.options = options;
    this.startupDeadline = Math.min(options.deadline, Date.now() + 60_000);
    this.interrupt = () => {
      this.stopped = true;
      this.interruption ??= this.browser?.close().catch(() => {
        this.interruptedClean = false;
      });
      this.server?.kill("SIGTERM");
    };
    options.signal.addEventListener("abort", this.interrupt, { once: true });
  }
  private active() {
    if (this.stopped || this.options.signal.aborted || Date.now() >= this.options.deadline)
      throw new Error("quality browser deadline");
  }
  private acquire<T>(action: () => Promise<T>): Promise<T> {
    const operation = (async () => {
      this.active();
      const value = await action();
      this.active();
      return value;
    })();
    this.pending.add(operation);
    void operation.finally(() => this.pending.delete(operation)).catch(() => {});
    return operation;
  }
  startWeb(databaseUrl: string) {
    return this.acquire(async () => {
      // The child binds the kernel's choice on the loopback address and
      // reports it; a number chosen here would be free until the child's
      // bind, and any listen(0) on the machine could take it meanwhile. With
      // no origin known before the boot there is no BETTER_AUTH_URL pin: the
      // server trusts the request's own origin, as a pinless deployment does.
      const env = {
        ...qualityProductEnv(databaseUrl),
        NODE_ENV: "production",
        PORT: "0",
        HOST: "127.0.0.1",
      };
      const server = childProcess.spawn(
        process.execPath,
        [
          "--import",
          require.resolve("tsx"),
          "--import",
          fileURLToPath(new URL("../../backend/src/testing/quality-network.ts", import.meta.url)),
          fileURLToPath(new URL("../../web/server.ts", import.meta.url)),
        ],
        {
          cwd: fileURLToPath(new URL("../../web/", import.meta.url)),
          env,
          stdio: ["ignore", "pipe", "ignore"],
          detached: !this.options.parentOwnsProcessGroup,
        },
      );
      this.server = server;
      this.resources.add(() => stopQualityProcess(server, !this.options.parentOwnsProcessGroup));
      let failed = false;
      server.on("error", () => {
        failed = true;
      });
      let origin: string | undefined;
      void listeningOrigin(server).then((reported) => {
        origin = reported;
      });
      const deadline = this.startupDeadline;
      for (;;) {
        this.active();
        if (
          failed ||
          server.exitCode !== null ||
          server.signalCode !== null ||
          Date.now() >= deadline
        )
          throw new Error("quality server unavailable");
        if (origin !== undefined) {
          try {
            const response = await originalFetch(`${origin}/signin`, {
              redirect: "manual",
              signal: AbortSignal.any([this.options.signal, AbortSignal.timeout(1000)]),
            });
            await response.body?.cancel();
            if (response.ok) return origin;
          } catch {
            /* readiness only */
          }
        }
        await sleep(100);
      }
    });
  }
  async startBrowser(origin: string) {
    const lane = await this.startBrowserWith<Page>(origin, (options) => chromium.launch(options));
    this.defaultPage = lane.page;
    this.defaultOrigin = origin;
    return origin;
  }
  startBrowserWith<P>(origin: string, launch: QualityBrowserLauncher<P>) {
    return this.acquire(async () => {
      const allowed = new URL(origin);
      assert.equal(allowed.protocol, "http:");
      assert.equal(allowed.hostname, "127.0.0.1");
      assert.equal(allowed.origin, origin);
      const sockets = new Set<Socket>();
      const upstreams = new Set<ReturnType<typeof request>>();
      const proxy = http.createServer((incoming, outgoing) => {
        let target: URL;
        try {
          target = new URL(incoming.url ?? "");
        } catch {
          this.blocked = true;
          outgoing.writeHead(403).end();
          return;
        }
        if (target.origin !== origin || target.username || target.password) {
          this.blocked = true;
          outgoing.writeHead(403).end();
          return;
        }
        const upstream = request(
          target,
          {
            method: incoming.method,
            headers: { ...headers(incoming.headers), host: allowed.host },
          },
          (response) => {
            outgoing.writeHead(response.statusCode ?? 502, headers(response.headers));
            response.on("error", () => outgoing.destroy());
            response.pipe(outgoing);
          },
        );
        upstreams.add(upstream);
        upstream.once("close", () => upstreams.delete(upstream));
        upstream.on("error", () => {
          outgoing.destroy();
        });
        outgoing.once("close", () => upstream.destroy());
        incoming.on("error", () => upstream.destroy());
        incoming.pipe(upstream);
      });
      proxy.on("connection", (socket) => {
        sockets.add(socket);
        socket.once("close", () => sockets.delete(socket));
      });
      for (const event of ["connect", "upgrade"] as const)
        proxy.on(event, (_request, socket) => {
          this.blocked = true;
          socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        });
      this.resources.add(async () => {
        for (const upstream of upstreams) upstream.destroy();
        for (const socket of sockets) socket.destroy();
        if (proxy.listening)
          await new Promise<void>((done, fail) =>
            proxy.close((error) => (error ? fail(error) : done())),
          );
      });
      const address = await listen(proxy);
      this.active();
      const browser = await launch({
        proxy: { server: address, bypass: "<-loopback>" },
        timeout: Math.max(1, this.options.deadline - Date.now()),
      });
      this.browser = browser;
      this.resources.add(() => browser.close());
      return { page: () => this.acquirePage(origin, browser) };
    });
  }
  page(origin: string) {
    assert.equal(origin, this.defaultOrigin);
    assert.ok(this.defaultPage);
    return this.defaultPage();
  }
  private acquirePage<P>(origin: string, browser: OwnedBrowser<P>) {
    return this.acquire(async () => {
      const context = await browser.newContext({
        baseURL: origin,
        locale: this.options.locale,
        timezoneId: this.options.timezoneId,
        serviceWorkers: "block",
      });
      let closed = false;
      context.once("close", () => {
        closed = true;
      });
      this.resources.add(async () => {
        if (!closed) await context.close();
      });
      this.active();
      await context.route("**/*", (route) => {
        if (new URL(route.request().url()).origin === origin) return route.continue();
        this.blocked = true;
        return route.abort("blockedbyclient");
      });
      await context.routeWebSocket("**/*", (socket) => {
        this.blocked = true;
        socket.close();
      });
      return context.newPage();
    });
  }
  releaseFailures() {
    return this.resources.failures();
  }
  close(): Promise<boolean> {
    if (!this.closing) {
      this.stopped = true;
      this.closing = (async () => {
        await Promise.allSettled([...this.pending]);
        this.options.signal.removeEventListener("abort", this.interrupt);
        await this.interruption;
        return (await this.resources.close()) && this.interruptedClean;
      })();
    }
    return this.closing;
  }
}
