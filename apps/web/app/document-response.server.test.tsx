import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import * as Sentry from "@sentry/react-router";
import { type ReactNode, Suspense, use } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BOT_USER_AGENT, renderDocument } from "./document-response.server";

/**
 * The rendering of a page into its response, with the real renderer and the
 * real stream bridge, over trees this file writes. Only `setTimeout` and
 * `clearTimeout` are on a fake clock: the renderer schedules its own work
 * with `setImmediate`, so the one timer a render may leave pending is the one
 * that cuts it off, and `vi.getTimerCount()` reads whether it is still there.
 */

const STREAM_TIMEOUT = 5_000;
const CHROME =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";
const GOOGLEBOT = "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)";
const FALLBACK = "fallback-mark-7c1d";
const LATE = "late-mark-52be";

function Page({ children }: { children?: ReactNode }) {
  return (
    <html lang="en">
      <head>
        <title>probe</title>
      </head>
      <body>
        <p>shell-mark</p>
        {children}
      </body>
    </html>
  );
}

/** A boundary whose content waits for `gate`, and counts the times it was rendered past it. */
function gated(gate: Promise<unknown>, afterGate: () => void = () => {}) {
  function Late() {
    use(gate);
    afterGate();
    return <p>{LATE}</p>;
  }
  return (
    <Page>
      <Suspense fallback={<p>{FALLBACK}</p>}>
        <Late />
      </Suspense>
    </Page>
  );
}

const never = () => new Promise<never>(() => {});

/** A gate the test opens with `resolve`. */
function newGate(): { promise: Promise<void>; resolve(): void } {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve: () => resolve() };
}

function render(
  page: ReactNode,
  {
    userAgent,
    isSpaMode = false,
    method = "GET",
  }: { userAgent?: string; isSpaMode?: boolean; method?: string } = {},
) {
  const request = new Request("https://example.test/", {
    method,
    headers: userAgent === undefined ? {} : { "user-agent": userAgent },
  });
  return renderDocument(page, {
    request,
    status: 200,
    headers: new Headers(),
    isSpaMode,
    streamTimeout: STREAM_TIMEOUT,
  });
}

/** Let the renderer and the streams run: both work in immediates and ticks, never timers. */
async function turns(count = 5): Promise<void> {
  for (let i = 0; i < count; i++) await new Promise((resolve) => setImmediate(resolve));
}

/** Whether `promise` has settled by now, and with what. */
async function settled<T>(promise: Promise<T>): Promise<T | "pending"> {
  await turns();
  return Promise.race([promise, Promise.resolve("pending" as const)]);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("the timer that cuts a render off", () => {
  it.each([
    ["a browser", CHROME],
    ["a crawler", GOOGLEBOT],
  ])("is gone once the whole body went out to %s", async (_, userAgent) => {
    const response = await render(<Page />, { userAgent });
    expect(vi.getTimerCount()).toBe(1);
    expect(await response.text()).toMatch(/shell-mark.*<\/html>$/s);
    await turns();
    expect(vi.getTimerCount()).toBe(0);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("text/html");
  });

  it("is gone when the shell cannot be rendered, and the response is refused with that error", async () => {
    const failure = new Error("shell-failure");
    function Broken(): ReactNode {
      throw failure;
    }
    await expect(render(<Broken />, { userAgent: CHROME })).rejects.toBe(failure);
    expect(vi.getTimerCount()).toBe(0);
    // The rejection is the report: React Router hands it to `handleError`.
    expect(console.error).not.toHaveBeenCalled();
  });

  it("is gone when the client stops reading, and nothing more of the page is rendered or reported", async () => {
    const gate = newGate();
    const afterGate = vi.fn();
    const response = await render(gated(gate.promise, afterGate), { userAgent: CHROME });
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain(FALLBACK);
    expect(vi.getTimerCount()).toBe(1);

    await reader.cancel();
    await turns();
    expect(vi.getTimerCount()).toBe(0);

    gate.resolve();
    await turns();
    expect(afterGate).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalled();
  });

  it("is gone when the body is torn down with an error: nothing is thrown at the process, nothing more of the page is rendered, and the error is written once without the properties it carries", async () => {
    const SECRET = "probe-token-mark-9b3f6d";
    const uncaught = vi.fn();
    process.on("uncaughtException", uncaught);
    try {
      const gate = newGate();
      const afterGate = vi.fn();
      const response = await render(gated(gate.promise, afterGate), { userAgent: CHROME });
      const reader = (response.body as ReadableStream<Uint8Array>).getReader();
      const first = await reader.read();
      expect(new TextDecoder().decode(first.value)).toContain(FALLBACK);
      expect(vi.getTimerCount()).toBe(1);

      // What the writer of the response does when the response itself fails.
      await reader.cancel(Object.assign(new Error("write-failure"), { token: SECRET }));
      await turns();
      expect(uncaught).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);

      gate.resolve();
      await turns();
      expect(afterGate).not.toHaveBeenCalled();
      expect(uncaught).not.toHaveBeenCalled();

      expect(console.error).toHaveBeenCalledOnce();
      const [record] = vi.mocked(console.error).mock.calls[0] ?? [];
      expect(record).toMatch(/^Error: write-failure\n\s+at /);
      expect(record).not.toContain(SECRET);
    } finally {
      process.off("uncaughtException", uncaught);
    }
  });

  it("is gone for a HEAD request, whose body React Router never reads: answered as a GET is, and nothing more is rendered or reported", async () => {
    const gate = newGate();
    const afterGate = vi.fn();
    const response = await render(gated(gate.promise, afterGate), {
      userAgent: CHROME,
      method: "HEAD",
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("text/html");
    await turns();
    expect(vi.getTimerCount()).toBe(0);

    gate.resolve();
    await turns();
    expect(afterGate).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalled();
  });

  it("still holds a crawler's HEAD request until everything is rendered", async () => {
    const gate = newGate();
    const pending = render(gated(gate.promise), { userAgent: GOOGLEBOT, method: "HEAD" });
    expect(await settled(pending)).toBe("pending");
    gate.resolve();
    expect((await pending).status).toBe(200);
    await turns();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("still cuts a browser's page off at five seconds: answered 200 from the shell, closed with the fallback in it", async () => {
    const response = await render(gated(never()), { userAgent: CHROME });
    expect(response.status).toBe(200);
    let closed = false;
    const body = response.text().then((text) => {
      closed = true;
      return text;
    });

    vi.advanceTimersByTime(STREAM_TIMEOUT - 1);
    await turns();
    expect(closed).toBe(false);

    vi.advanceTimersByTime(1);
    const text = await body;
    expect(text).toContain(FALLBACK);
    expect(text).not.toContain(LATE);
    await turns();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("still holds a crawler's page until five seconds and answers 500 with the fallback in it", async () => {
    const pending = render(gated(never()), { userAgent: GOOGLEBOT });
    vi.advanceTimersByTime(STREAM_TIMEOUT - 1);
    expect(await settled(pending)).toBe("pending");

    vi.advanceTimersByTime(1);
    const response = await pending;
    expect(response.status).toBe(500);
    const text = await response.text();
    expect(text).toContain(FALLBACK);
    expect(text).not.toContain(LATE);
    await turns();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("who gets the whole page in one piece", () => {
  it.each([
    ["Googlebot/2.1", GOOGLEBOT],
    ["bingbot", "Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)"],
    ["Chrome-Lighthouse", `${CHROME} Chrome-Lighthouse`],
    ["Baiduspider", "Mozilla/5.0 (compatible; Baiduspider/2.0)"],
  ])("%s is answered only once everything is rendered", async (_, userAgent) => {
    const gate = newGate();
    const pending = render(gated(gate.promise), { userAgent });
    expect(await settled(pending)).toBe("pending");

    gate.resolve();
    const text = await (await pending).text();
    expect(text).toContain(LATE);
    expect(text).not.toContain(FALLBACK);
  });

  it.each([
    ["a browser", CHROME],
    ["a request with no user agent", undefined],
  ])("%s is answered from the shell", async (_, userAgent) => {
    const response = await settled(render(gated(never()), { userAgent }));
    expect(response).not.toBe("pending");
  });

  it.each([
    ["a browser", CHROME],
    ["a request with no user agent", undefined],
  ])("single-page-app mode holds the page for %s too", async (_, userAgent) => {
    const pending = render(gated(never()), { userAgent, isSpaMode: true });
    expect(await settled(pending)).toBe("pending");
  });

  it("goes by the expression the installed @sentry/react-router defaults to", () => {
    // The package's entry is `<root>/build/<format>/…`; its `exports` name no other file.
    const entry = createRequire(import.meta.url).resolve("@sentry/react-router");
    const root = entry.slice(0, entry.lastIndexOf(`${join("/", "build", "/")}`));
    const upstream = readFileSync(
      join(root, "build", "esm", "server", "createSentryHandleRequest.js"),
      "utf8",
    );
    const defaults = [...upstream.matchAll(/botRegex = (\/.+\/[a-z]*)\s*$/gm)].map(([, e]) => e);
    expect(defaults).toEqual([String(BOT_USER_AGENT)]);
  });
});

describe("the trace meta tags", () => {
  it("are absent while Sentry is not set up", async () => {
    const text = await (await render(<Page />, { userAgent: CHROME })).text();
    expect(text).toContain("<title>probe</title></head>");
    expect(text).not.toContain("sentry-trace");
    expect(text).not.toContain("baggage");
  });

  it("stand right before </head> once it is", async () => {
    const scope = Sentry.getCurrentScope();
    scope.setClient(
      new Sentry.NodeClient({
        dsn: "https://public@sentry.example.test/1",
        integrations: [],
        stackParser: () => [],
        transport: () => ({ send: async () => ({}), flush: async () => true }),
      }),
    );
    try {
      const text = await (await render(<Page />, { userAgent: CHROME })).text();
      expect(text).toMatch(
        /<meta name="sentry-trace" content="[0-9a-f]{32}-[0-9a-f]{16}(-[01])?"\/>\s*<meta name="baggage" content="[^"]+"\/><\/head>/,
      );
    } finally {
      scope.setClient(undefined);
    }
  });
});

describe("an error after the shell", () => {
  const SECRET = "probe-token-mark-4e8a1c";

  function failing(gate: Promise<unknown>) {
    function Late(): ReactNode {
      use(gate);
      throw Object.assign(new Error("late-failure"), { token: SECRET });
    }
    return (
      <Page>
        <Suspense fallback={<p>{FALLBACK}</p>}>
          <Late />
        </Suspense>
      </Page>
    );
  }

  it("is written by the error writer, without the properties the error carries", async () => {
    const gate = newGate();
    const response = await render(failing(gate.promise), { userAgent: CHROME });
    expect(response.status).toBe(200);
    gate.resolve();
    await response.text();

    expect(console.error).toHaveBeenCalledOnce();
    const [record] = vi.mocked(console.error).mock.calls[0] ?? [];
    expect(record).toMatch(/^Error: late-failure\n\s+at /);
    expect(record).not.toContain(SECRET);
    await turns();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("makes the answer a 500 while its head is still unwritten", async () => {
    const gate = newGate();
    const pending = render(failing(gate.promise), { userAgent: GOOGLEBOT });
    expect(await settled(pending)).toBe("pending");
    gate.resolve();
    const response = await pending;
    expect(response.status).toBe(500);
    expect(await response.text()).toContain(FALLBACK);
  });
});
