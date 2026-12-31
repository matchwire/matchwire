import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { SCRUB_FAILED_MESSAGE } from "@matchwire/observability/scrub-hooks";
import {
  type EnvelopeItem,
  PROBE_ORG_ID,
  startEnvelopeSink,
  startProbeChild,
  startProbePeer,
  THROWING_SCRUB_PREAMBLE,
} from "@matchwire/observability/testing";
import { describe, expect, it } from "vitest";

/**
 * What the browser's events carry, read off the wire. A child process resolves
 * packages the way a browser bundle does (`--conditions=browser`), stands a
 * jsdom page up as its global object and calls the init in `sentry.client.ts`
 * — the one `entry.client.tsx` calls — so the SDK instruments that page.
 * jsdom has no performance timeline: the spans a real browser derives from one
 * (page load, resources), and the elements it names in a page load's
 * attributes and in an interaction's span, are outside this test.
 */
const WEB_ROOT = fileURLToPath(new URL("..", import.meta.url));
// Each under a key no name-based SDK filter would hide.
const MARKS = {
  page: "probe-page-mark",
  fragment: "probe-fragment-mark",
  referrer: "probe-referrer-mark",
  fetched: "probe-fetched-mark",
  hash: "probe-hash-mark",
  // The path of a fetch to another origin — a receiver's path, which the
  // page's own fetches keep and a call to another host loses.
  hooked: "probe-hooked-mark",
  pushed: "probe-pushed-mark",
  named: "probe-named-mark",
  tab: "probe-tab-mark",
  routed: "probe-routed-mark",
  // URLs the page writes into a log line: a place with no field name, which
  // only the shape rule reaches — a / word, and an absolute URL with
  // credentials.
  logged: "probe-logged-mark",
  credential: "probe-credential-mark",
  // Address-shaped values where the text patterns reached nothing before: the
  // copy of a logged object and of a logged error a breadcrumb keeps in its
  // data, and the copy of a captured non-error value the SDK nests in extra.
  data: "probe-data-mark@example.test",
  error: "probe-error-mark@example.test",
  extra: "probe-extra-mark@example.test",
};

// A page at `url` that runs `steps` under the init and then sends what is
// left. `navigate` starts a navigation through the function the SDK's router
// instrumentation calls, as the child has no router, and during it sends a
// span on its own the way the SDK's interaction handler sends one: named after
// the navigation in flight. Clock and timers stay Node's own; an envelope the
// page sends to the tunnel is handed to the sink, and every other request is
// answered in place — except one whose URL carries `probe-fetch-fails`, which
// fails the way a request does with the line down. `domClasses` are the page's classes the child's global
// object holds as well, the way a browser's does: the SDK tells an element
// and a DOM event from other values by them. Three inits: the one under test,
// a bare one with no hook, and one with the scrubber on the event hooks
// directly and no guard — the sensitivity control for a scrub that throws.
const probePage = (url: string, referrer: string, steps: string, domClasses: string[] = []) => `
import { JSDOM } from "jsdom";
const toSink = globalThis.fetch;
const { window } = new JSDOM("", { url: "${url}", referrer: "${referrer}" });
for (const key of ["document", "location", "history", "navigator", ${domClasses.map((name) => `"${name}"`).join(", ")}]) {
  Object.defineProperty(globalThis, key, { value: window[key], configurable: true });
}
globalThis.addEventListener = window.addEventListener.bind(window);
globalThis.removeEventListener = window.removeEventListener.bind(window);
globalThis.fetch = async (input, init) => {
  if (String(input).endsWith("/api/tunnel")) {
    await toSink(process.env.PROBE_SINK, { method: "POST", body: init.body });
  }
  if (String(input).includes("probe-fetch-fails")) throw new TypeError("Failed to fetch");
  return new Response("{}");
};
const Sentry = await import("@sentry/react-router");
if (process.env.PROBE_BARE_INIT) {
  Sentry.init({
    dsn: process.env.PROBE_DSN,
    integrations: [Sentry.reactRouterTracingIntegration()],
    tracesSampleRate: 1,
    tunnel: "/api/tunnel",
  });
} else if (process.env.PROBE_DIRECT_INIT) {
  const { scrubSentryEvent } = await import("@matchwire/observability/scrub");
  Sentry.init({
    dsn: process.env.PROBE_DSN,
    integrations: [Sentry.reactRouterTracingIntegration()],
    tracesSampleRate: 1,
    tunnel: "/api/tunnel",
    beforeSend: (event) => scrubSentryEvent(event),
    beforeSendTransaction: (event) => scrubSentryEvent(event),
  });
} else {
  const { initBrowserSentry } = await import("./app/sentry.client.ts");
  initBrowserSentry({ dsn: process.env.PROBE_DSN, environment: "probe", tracesSampleRate: undefined });
}
const inFlight = () => Sentry.getRootSpan(Sentry.getActiveSpan());
const navigate = (name, source = "url") => {
  inFlight().end();
  Sentry.startBrowserTracingNavigationSpan(Sentry.getClient(), {
    name,
    attributes: { "sentry.source": source, "sentry.op": "navigation" },
  });
  Sentry.startInactiveSpan({
    name: "probe interaction",
    attributes: { transaction: Sentry.spanToJSON(inFlight()).description },
    experimental: { standalone: true },
  }).end();
};
${steps}
inFlight().end();
await Sentry.flush(10_000);
console.log("PORT=0");
process.stdin.resume().once("end", () => process.exit(0));
`;

// The page: a fetch of its own origin and one of another, a log line, a
// history navigation with a query, then three
// navigations — one named by a path with a query, one that changes only the
// query, and one whose name's source is not a URL, the case in which the
// envelope header repeats the name. Then two more log lines — an object and an
// error — and a captured value that is no error. Last, a captured error.
const PROBE_PAGE = probePage(
  `https://app.test/page/path?k=${MARKS.page}#${MARKS.fragment}`,
  `https://ref.test/from?k=${MARKS.referrer}`,
  `
await fetch("https://app.test/api/data?k=${MARKS.fetched}#${MARKS.hash}");
await fetch("https://hooks.example.test/services/${MARKS.hooked}");
console.log(
  "probe saw /seen/path?k=${MARKS.logged} and https://probe:${MARKS.credential}@seen.test/seen/path#${MARKS.logged}",
);
window.history.pushState({}, "", "/next/page?k=${MARKS.pushed}");
navigate("/next/page?k=${MARKS.named}");
navigate("?tab=${MARKS.tab}");
navigate("/next/page?k=${MARKS.routed}", "route");
console.log("probe logged", { note: "${MARKS.data}" });
console.error(new Error("probe failed for ${MARKS.error}"));
Sentry.captureException({ note: "${MARKS.extra}", kept: "probe kept text" });
Sentry.captureException(new Error("probe"));
`,
);

// The secret segment of a path, in each place the page's own URL reaches.
const PATH_MARKS = {
  page: "probe-page-path-mark",
  fetched: "probe-fetched-path-mark",
  pushed: "probe-pushed-path-mark",
  named: "probe-named-path-mark",
  routed: "probe-routed-path-mark",
};

// A page opened from an invitation link: it fetches the route's data, then a
// history navigation and a navigation named by such a link, each with a
// query, a data fetch during that navigation, and one more navigation whose
// name's source is not a URL. Last, a captured error.
const PROBE_INVITE_PAGE = probePage(
  `https://app.test/org/invite/${PATH_MARKS.page}`,
  "https://ref.test/from",
  `
await fetch("https://app.test/org/invite/${PATH_MARKS.fetched}.data");
window.history.pushState({}, "", "/org/invite/${PATH_MARKS.pushed}?k=v");
navigate("/org/invite/${PATH_MARKS.named}?k=v");
await fetch("/org/invite/${PATH_MARKS.fetched}.data?k=v");
navigate("/org/invite/${PATH_MARKS.routed}", "route");
Sentry.captureException(new Error("probe"));
`,
);

// Text in the attributes the SDK reads when it writes an element as a string.
// No value has a shape the text patterns redact.
const ATTRIBUTE_MARKS = {
  label: "probe aria-label mark",
  title: "probe title mark",
  name: "probe name mark",
  alt: "probe alt mark",
  inputLabel: "probe input aria-label mark",
  inputName: "probe input name mark",
};

// Text where the SDK does not read: other attributes, an element's content,
// the value of a field and the characters typed into it.
const UNREAD_MARKS = {
  placeholder: "probe placeholder mark",
  value: "probe value mark",
  dataset: "probe dataset mark",
  content: "probe content mark",
  typed: "probe typed mark",
};

// A page with a button around an image, and a field. The image and the button
// are pressed and a key goes into the field; the button is logged; a click
// event taken from the button is captured as it is, then an error.
const PROBE_ELEMENT_PAGE = probePage(
  "https://app.test/page/path",
  "https://ref.test/from",
  `
document.body.innerHTML = \`
  <button id="probe-button" class="probe-class" type="button" data-probe="${UNREAD_MARKS.dataset}"
    aria-label="${ATTRIBUTE_MARKS.label}" title="${ATTRIBUTE_MARKS.title}" name="${ATTRIBUTE_MARKS.name}">
    <img id="probe-image" alt="${ATTRIBUTE_MARKS.alt}">${UNREAD_MARKS.content}
  </button>
  <input id="probe-input" type="text" placeholder="${UNREAD_MARKS.placeholder}" value="${UNREAD_MARKS.value}"
    aria-label="${ATTRIBUTE_MARKS.inputLabel}" name="${ATTRIBUTE_MARKS.inputName}">
\`;
const button = document.getElementById("probe-button");
const input = document.getElementById("probe-input");
document.getElementById("probe-image").click();
button.click();
for (const key of "${UNREAD_MARKS.typed}") {
  input.dispatchEvent(new window.KeyboardEvent("keypress", { key, bubbles: true }));
  input.value += key;
}
console.log(button);
button.addEventListener("click", (event) => Sentry.captureException(event), { once: true });
button.click();
Sentry.captureException(new Error("probe"));
`,
  ["Element", "HTMLElement", "Event"],
);

// Files of the app's own build, each fetched under a name of its own: from
// the root, in full, one that fails, and one during a navigation.
const BUILD_FILE_MARKS = {
  rooted: "probe-rooted-file-mark",
  full: "probe-full-file-mark",
  failed: "probe-failed-file-mark-probe-fetch-fails",
  navigated: "probe-navigated-file-mark",
};
// The same path on another host, which is not the app's build.
const OTHER_HOST_FILE_MARK = "probe-other-host-file-mark";
// How long the navigation's last own read has been over when the page reads
// the build file — inside the second after which an idle navigation ends by
// itself — and well under it: where the navigation must still end.
const BUILD_FILE_LATER_MS = 500;
const NAVIGATION_OVER_BY_S = 0.25;

// A page that reads four files of its own build the way the read-ahead does —
// three while it loads, one of them failing, and one during a navigation —
// beside what is no file of its build: a read of its own data in each trace,
// a path that only starts like the build's directory, the same path on
// another host and on a host one character away from its own. The file read
// during the navigation comes half a second after the navigation's last
// other read. Then it captures an error.
const PROBE_BUILD_FILE_PAGE = probePage(
  "https://app.test/page/path",
  "https://ref.test/from",
  `
await fetch("/assets/${BUILD_FILE_MARKS.rooted}.js");
await fetch("https://app.test/assets/${BUILD_FILE_MARKS.full}.js");
await fetch("/assets/${BUILD_FILE_MARKS.failed}.js").catch(() => {});
await fetch("/api/loaded");
await fetch("/assetsx/loaded");
await fetch("https://cdn.example.test/assets/${OTHER_HOST_FILE_MARK}.js");
await fetch("https://appxtest/assets/${OTHER_HOST_FILE_MARK}.js");
navigate("/next/page");
await fetch("/api/navigated");
await new Promise((resolve) => setTimeout(resolve, ${BUILD_FILE_LATER_MS}));
await fetch("/assets/${BUILD_FILE_MARKS.navigated}.js");
Sentry.captureException(new Error("probe"));
`,
);

interface WirePayload {
  message?: string;
  tags?: Record<string, string>;
  transaction?: string;
  request?: { url?: string };
  contexts?: { trace?: { op?: string; links?: unknown[] } };
  start_timestamp?: number;
  timestamp?: number;
  spans?: { description?: string }[];
  breadcrumbs?: { category?: string; message?: string; data?: Record<string, unknown> }[];
  exception?: {
    values?: { type?: string; value?: string; mechanism?: { type?: string; handled?: boolean } }[];
  };
  extra?: Record<string, unknown>;
  // A span sent on its own is its own payload.
  data?: Record<string, unknown>;
}

async function capturePage(
  init: "client" | "bare" | "direct",
  script = PROBE_PAGE,
  // With a mark, the preamble swaps the built scrubber for one that throws on it.
  scrubThrowsOn?: string,
) {
  const sink = await startEnvelopeSink();
  try {
    const child = await startProbeChild({
      cwd: WEB_ROOT,
      nodeArgs: [
        "--conditions=browser",
        ...(scrubThrowsOn === undefined ? [] : ["--import", THROWING_SCRUB_PREAMBLE]),
      ],
      script,
      env: {
        PROBE_DSN: sink.dsn,
        PROBE_SINK: sink.dsn.replace("probe@", ""),
        ...(init === "bare" ? { PROBE_BARE_INIT: "1" } : {}),
        ...(init === "direct" ? { PROBE_DIRECT_INIT: "1" } : {}),
        ...(scrubThrowsOn === undefined ? {} : { PROBE_SCRUB_THROW_MARK: scrubThrowsOn }),
      },
    });
    await child.finish();
    const payloads = (type: string) =>
      sink
        .items()
        .filter((item: EnvelopeItem) => item.type === type)
        .map((item) => item.payload as WirePayload);
    return {
      wire: sink.raw().join("\n"),
      events: payloads("event"),
      transactions: payloads("transaction"),
      spans: payloads("span"),
    };
  } finally {
    await sink.close();
  }
}

// This file's first child, started here in the collect phase, where no test
// timeout runs: a child is its own process and opens every file of its graph
// itself, whatever this worker has loaded (ADR-0178). The first body below
// inspects the result; a failure is held and raised there, never at collect.
const FIRST_PAGE = await capturePage("client").then(
  (page) => () => page,
  (error: unknown) => () => {
    throw error;
  },
);

describe("sentry.client.ts URL content on events", () => {
  it("sends an error event, the transactions and the spans sent on their own with no URL marker", () => {
    const { wire, events, transactions, spans } = FIRST_PAGE();

    expect(events).toHaveLength(2);
    expect(transactions).toHaveLength(4);
    const byOp = (op: string) => transactions.filter(({ contexts }) => contexts?.trace?.op === op);
    const [pageload] = byOp("pageload");
    const navigations = byOp("navigation");
    // Not vacuous: the places the markers would sit in are there, down to the path.
    expect(pageload?.transaction).toBe("/page/path");
    expect(pageload?.request?.url).toBe("https://app.test/page/path");
    expect(pageload?.spans?.map(({ description }) => description)).toEqual(
      expect.arrayContaining(["GET https://app.test/api/data", "GET https://hooks.example.test"]),
    );
    expect(navigations.map(({ transaction }) => transaction)).toEqual([
      "/next/page",
      "/next/page",
      "/next/page",
    ]);
    // The init costs a transaction nothing the SDK put on it: each navigation
    // still links to the trace before it.
    expect(navigations.map(({ contexts }) => contexts?.trace?.links?.length)).toEqual([1, 1, 1]);
    expect(spans.map(({ data }) => data?.transaction)).toEqual([
      "/next/page",
      "(query-only navigation)",
      "/next/page",
    ]);
    const [captured, error] = events;
    expect(error?.exception?.values?.map(({ value }) => value)).toEqual(["probe"]);
    expect(error?.transaction).toBe("/next/page");
    expect(error?.request?.url).toBe("https://app.test/next/page");
    // The places the text patterns newly reach are there, with the text around
    // each value: the two log lines' copies in breadcrumb data, and the copy of
    // the captured value the SDK nests in extra.
    expect(error?.breadcrumbs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          category: "console",
          message: "probe logged [object Object]",
          data: expect.objectContaining({ arguments: ["probe logged", { note: "[REDACTED]" }] }),
        }),
        expect.objectContaining({
          category: "console",
          message: "Error: probe failed for [REDACTED]",
          data: expect.objectContaining({
            arguments: [
              expect.objectContaining({
                message: "probe failed for [REDACTED]",
                stack: expect.stringContaining("probe failed for [REDACTED]"),
              }),
            ],
          }),
        }),
      ]),
    );
    expect(captured?.extra).toEqual({
      __serialized__: { note: "[REDACTED]", kept: "probe kept text" },
    });
    expect(error?.breadcrumbs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          category: "fetch",
          data: expect.objectContaining({ url: "https://app.test/api/data" }),
        }),
        expect.objectContaining({
          category: "fetch",
          data: expect.objectContaining({ url: "https://hooks.example.test" }),
        }),
        expect.objectContaining({
          category: "navigation",
          data: { from: "/page/path", to: "/next/page" },
        }),
      ]),
    );
    for (const mark of Object.values(MARKS)) expect(wire).not.toContain(mark);
  });

  // Sensitivity control: the same page under an init with no hook sends every
  // marker. If this goes red, an SDK default moved and the test above may be
  // looking at nothing.
  it("control: a bare init sends every marker", async () => {
    const { wire } = await capturePage("bare");

    for (const mark of Object.values(MARKS)) expect(wire).toContain(mark);
  });

  it("sends a page opened from an invitation link with no secret path segment", async () => {
    const SHAPE = "/org/invite/:token";
    const { wire, events, transactions, spans } = await capturePage("client", PROBE_INVITE_PAGE);

    const byOp = (op: string) => transactions.filter(({ contexts }) => contexts?.trace?.op === op);
    const [pageload] = byOp("pageload");
    // Not vacuous: each place the segment would sit in is there, and reads as
    // the route's pattern.
    expect(pageload?.transaction).toBe(SHAPE);
    expect(pageload?.request?.url).toBe(`https://app.test${SHAPE}`);
    expect(pageload?.spans?.map(({ description }) => description)).toContain(
      `GET https://app.test${SHAPE}`,
    );
    const navigations = byOp("navigation");
    expect(navigations.map(({ transaction }) => transaction)).toEqual([SHAPE, SHAPE]);
    expect(navigations[0]?.spans?.map(({ description }) => description)).toContain(`GET ${SHAPE}`);
    expect(spans.map(({ data }) => data?.transaction)).toEqual([SHAPE, SHAPE]);
    expect(events).toHaveLength(1);
    const [error] = events;
    expect(error?.transaction).toBe(SHAPE);
    expect(error?.request?.url).toBe(`https://app.test${SHAPE}`);
    expect(error?.breadcrumbs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          category: "fetch",
          data: expect.objectContaining({ url: `https://app.test${SHAPE}` }),
        }),
        expect.objectContaining({
          category: "fetch",
          data: expect.objectContaining({ url: SHAPE }),
        }),
        expect.objectContaining({ category: "navigation", data: { from: SHAPE, to: SHAPE } }),
      ]),
    );
    for (const mark of Object.values(PATH_MARKS)) expect(wire).not.toContain(mark);
  });

  // Sensitivity control for the page above, as for the first one.
  it("control: a bare init sends every secret path segment", async () => {
    const { wire } = await capturePage("bare", PROBE_INVITE_PAGE);

    for (const mark of Object.values(PATH_MARKS)) expect(wire).toContain(mark);
  });

  it("keeps the init out of entry.client.tsx, where no test could load it", () => {
    const entry = readFileSync(new URL("./entry.client.tsx", import.meta.url), "utf8");

    expect(entry).toContain("initBrowserSentry(");
    // The SDK enters the file once, as a namespace, and that namespace is used
    // for one thing — so no spelling of an init fits in.
    expect(entry.match(/@sentry\//g)).toHaveLength(1);
    expect(entry).toContain('import * as Sentry from "@sentry/react-router";');
    expect(entry.match(/\bSentry\b(?!\.sentryOnError\b)/g)).toHaveLength(1);
  });
});

describe("sentry.client.ts reads of the app's own build files", () => {
  const fetched = (payload: WirePayload | undefined) =>
    (payload?.breadcrumbs ?? [])
      .filter(({ category }) => category === "fetch")
      .map(({ data }) => String(data?.url));
  const described = (payload: WirePayload | undefined) =>
    (payload?.spans ?? []).map(({ description }) => String(description));
  const byOp = (transactions: WirePayload[], op: string) =>
    transactions.find(({ contexts }) => contexts?.trace?.op === op);
  const seconds = (payload: WirePayload | undefined) =>
    (payload?.timestamp ?? Number.NaN) - (payload?.start_timestamp ?? Number.NaN);

  it("records no breadcrumb and no span for them, failed or not, and keeps every other fetch", async () => {
    const { wire, events, transactions } = await capturePage("client", PROBE_BUILD_FILE_PAGE);

    for (const mark of Object.values(BUILD_FILE_MARKS)) expect(wire).not.toContain(mark);
    // Not vacuous: the event and both traces are there, with the page's other
    // reads in them — its own with their paths, another host's without.
    expect(events).toHaveLength(1);
    expect(fetched(events[0])).toEqual([
      "/api/loaded",
      "/assetsx/loaded",
      "https://cdn.example.test",
      "https://appxtest",
      "/api/navigated",
    ]);
    expect(described(byOp(transactions, "pageload"))).toEqual(
      expect.arrayContaining([
        "GET /api/loaded",
        "GET /assetsx/loaded",
        "GET https://cdn.example.test",
        "GET https://appxtest",
      ]),
    );
    const navigation = byOp(transactions, "navigation");
    expect(described(navigation)).toContain("GET /api/navigated");
    // The file read half a second later did not move the navigation's end to its own.
    expect(seconds(navigation)).toBeLessThan(NAVIGATION_OVER_BY_S);
  });

  it("control: a bare init records a breadcrumb and a span for each, and ends the navigation on the last", async () => {
    const { events, transactions } = await capturePage("bare", PROBE_BUILD_FILE_PAGE);

    const { rooted, full, failed, navigated } = BUILD_FILE_MARKS;
    expect(fetched(events[0])).toEqual([
      `/assets/${rooted}.js`,
      `https://app.test/assets/${full}.js`,
      `/assets/${failed}.js`,
      "/api/loaded",
      "/assetsx/loaded",
      `https://cdn.example.test/assets/${OTHER_HOST_FILE_MARK}.js`,
      `https://appxtest/assets/${OTHER_HOST_FILE_MARK}.js`,
      "/api/navigated",
      `/assets/${navigated}.js`,
    ]);
    expect(described(byOp(transactions, "pageload"))).toEqual(
      expect.arrayContaining([
        `GET /assets/${rooted}.js`,
        `GET https://app.test/assets/${full}.js`,
        `GET /assets/${failed}.js`,
      ]),
    );
    const navigation = byOp(transactions, "navigation");
    expect(described(navigation)).toContain(`GET /assets/${navigated}.js`);
    expect(seconds(navigation)).toBeGreaterThan(NAVIGATION_OVER_BY_S);
  });
});

describe("sentry.client.ts element strings on events", () => {
  const PRESSED = "button#probe-button.probe-class[REDACTED]";
  const PRINTED = `[HTMLElement: ${PRESSED}`;

  // What the page's own actions left on a payload, in order.
  const pageCrumbs = (payload: WirePayload | undefined) =>
    payload?.breadcrumbs
      ?.filter(({ category }) => category?.startsWith("ui.") || category === "console")
      .map(({ category, message, data }) => ({ category, message, arguments: data?.arguments }));

  it("sends the events and the transaction of a page with no attribute value, each element still told apart", async () => {
    const { wire, events, transactions } = await capturePage("client", PROBE_ELEMENT_PAGE);

    expect(events).toHaveLength(2);
    expect(transactions).toHaveLength(1);
    const [captured, error] = events;
    // Not vacuous: each place an element's string sits in is there, and ends
    // at the element's first attribute.
    for (const payload of [error, transactions[0]]) {
      expect(pageCrumbs(payload)).toEqual([
        { category: "ui.click", message: "img#probe-image[REDACTED]" },
        { category: "ui.click", message: PRESSED },
        { category: "ui.input", message: "input#probe-input[REDACTED]" },
        { category: "console", message: PRINTED, arguments: [PRINTED] },
        { category: "ui.click", message: PRESSED },
      ]);
    }
    expect(captured?.extra).toEqual({
      __serialized__: { type: "click", target: PRINTED, currentTarget: PRINTED, isTrusted: false },
    });
    expect(error?.exception?.values?.map(({ value }) => value)).toEqual(["probe"]);
    for (const mark of Object.values(ATTRIBUTE_MARKS)) expect(wire).not.toContain(mark);
    for (const mark of Object.values(UNREAD_MARKS)) expect(wire).not.toContain(mark);
  });

  // Sensitivity control: the same page under an init with no hook sends every
  // attribute's value, and nothing of what the SDK does not read. If the
  // second half goes red, the SDK reads a new place of an element.
  it("control: a bare init sends every attribute value, and no other text of an element", async () => {
    const { wire } = await capturePage("bare", PROBE_ELEMENT_PAGE);

    for (const mark of Object.values(ATTRIBUTE_MARKS)) expect(wire).toContain(mark);
    for (const mark of Object.values(UNREAD_MARKS)) expect(wire).not.toContain(mark);
  });
});

/**
 * What leaves when the scrub itself throws. The mark goes where the SDK's own
 * substitute event would carry it — a logged line, which becomes a breadcrumb,
 * and extra — and where only the envelope exit reads: the name of a navigation,
 * which the span sent on its own during it repeats. Then an error is captured.
 */
const SCRUB_MARK = "probe-scrub-fail-mark";
const PROBE_SCRUB_FAILURE_PAGE = probePage(
  "https://app.test/page/path",
  "https://ref.test/from",
  `
console.log("probe noted ${SCRUB_MARK}");
navigate("/next/${SCRUB_MARK}");
Sentry.captureException(new Error("probe scrub failure"), { extra: { note: "${SCRUB_MARK}" } });
`,
);

describe("sentry.client.ts when the scrub throws", () => {
  it("sends no event, transaction or span carrying the marker, only the reports of constants", async () => {
    const { wire, events, transactions, spans } = await capturePage(
      "client",
      PROBE_SCRUB_FAILURE_PAGE,
      SCRUB_MARK,
    );

    const reports = events.filter(({ message }) => message === SCRUB_FAILED_MESSAGE);
    expect(reports.length).toBeGreaterThanOrEqual(1);
    for (const report of reports) {
      expect(report.tags).toEqual({
        scrub_hook: expect.stringMatching(/^(beforeSend|beforeSendTransaction|beforeEnvelope)$/),
        scrub_error: "RangeError",
      });
      expect(report).not.toHaveProperty("breadcrumbs");
      expect(report).not.toHaveProperty("extra");
    }
    // The envelope exit failed too — on the span sent on its own — and reported.
    expect(reports.some(({ tags }) => tags?.scrub_hook === "beforeEnvelope")).toBe(true);
    // Nothing but the reports left: no substitute event, no transaction, no span.
    // An event hook that let its event through would not show here on its own
    // — the envelope exit, failing on the same mark, empties that envelope too
    // — so the event hooks' own guard is read by the two server wire tests and
    // by scrub-hooks.test.ts; this test reads the envelope exit and the whole.
    expect(events).toEqual(reports);
    expect(transactions).toEqual([]);
    expect(spans).toEqual([]);
    expect(wire).not.toContain(SCRUB_MARK);
  });

  // Sensitivity control: the scrubber wired to the event hooks directly, with
  // no guard, lets the SDK send its substitute for the dropped event — which
  // carries the scope's breadcrumbs unscrubbed. If this goes red, the SDK's
  // behaviour moved and the test above may be looking at nothing. (The
  // envelope exit is left off this init: unguarded, a throw there is resent
  // by the SDK's own unhandled-rejection handler, throws again, and the
  // process never exits.)
  it("control: the scrubber on the event hooks by itself lets an event carry the marker", async () => {
    const { events } = await capturePage("direct", PROBE_SCRUB_FAILURE_PAGE, SCRUB_MARK);

    expect(events.map((event) => JSON.stringify(event)).some((e) => e.includes(SCRUB_MARK))).toBe(
      true,
    );
  });
});

/**
 * What leaves when the SDK's own processing of an event throws, outside the
 * hooks: an event processor that throws on the captured event. The SDK sends
 * the thrown value as a substitute event that skips `beforeSend`; the mark —
 * address-shaped, which the scrub replaces wherever it reads — sits in a
 * logged line (a breadcrumb), in the scope's extra and in the thrown value's
 * message: the substitute carries the scope's data, not the capture's own.
 */
const INTERNAL_MARK = "probe-internal-mark@example.test";
const PROBE_PROCESSOR_FAILURE_PAGE = probePage(
  "https://app.test/page/path",
  "https://ref.test/from",
  `
Sentry.addEventProcessor((event) => {
  if (event.type === undefined && JSON.stringify(event).includes("${INTERNAL_MARK}")) {
    throw new TypeError("probe processor failed on ${INTERNAL_MARK}");
  }
  return event;
});
console.log("probe noted ${INTERNAL_MARK}");
Sentry.setExtra("note", "${INTERNAL_MARK}");
Sentry.captureException(new Error("probe processor failure"));
`,
);

const isInternal = ({ mechanism }: { mechanism?: { type?: string; handled?: boolean } }) =>
  mechanism?.type === "internal" && mechanism.handled === false;
const substitutesOf = (events: WirePayload[]) =>
  events.filter(({ exception }) => exception?.values?.some(isInternal));

describe("sentry.client.ts when the SDK's own event processing throws", () => {
  it("sends the SDK's substitute event scrubbed as every event is", async () => {
    const { wire, events } = await capturePage("client", PROBE_PROCESSOR_FAILURE_PAGE);

    const substitutes = substitutesOf(events);
    expect(substitutes.length).toBeGreaterThanOrEqual(1);
    for (const event of substitutes) {
      expect(event.exception?.values?.find(isInternal)).toMatchObject({
        type: "TypeError",
        value: "probe processor failed on [REDACTED]",
      });
      expect(event.breadcrumbs?.map(({ message }) => message)).toContain("probe noted [REDACTED]");
      expect(event.extra?.note).toBe("[REDACTED]");
    }
    expect(wire).not.toContain("probe-internal-mark");
  });

  // Sensitivity control: the scrubber on the event hooks by itself, with no
  // envelope exit, lets the substitute event carry the mark out. If this goes
  // red, the SDK's behaviour moved and the test above may be looking at nothing.
  it("control: the scrubber on the event hooks by itself lets the substitute event carry the marker", async () => {
    const { events } = await capturePage("direct", PROBE_PROCESSOR_FAILURE_PAGE);

    const substitutes = substitutesOf(events);
    expect(substitutes.length).toBeGreaterThanOrEqual(1);
    expect(substitutes.some((event) => JSON.stringify(event).includes(INTERNAL_MARK))).toBe(true);
  });
});

/**
 * What the page's own requests carry to the server when the browser has
 * decided not to sample — the server continues only a trace whose `baggage`
 * names its own organisation (ADR-0020), so the browser's decision reaches it
 * only as long as the browser SDK writes that id. The page's `fetch` is the
 * child's stand-in, which repeats each call's two trace headers to a peer
 * under the path `/<host of the call>`; the DSN's host is made up and nothing
 * is sent to it: the init's envelopes go to the tunnel.
 */
const PROBE_UNSAMPLED_PAGE = `
import { JSDOM } from "jsdom";
const toPeer = globalThis.fetch;
const { window } = new JSDOM("", { url: "https://app.test/page/path" });
for (const key of ["document", "location", "history", "navigator"]) {
  Object.defineProperty(globalThis, key, { value: window[key], configurable: true });
}
globalThis.addEventListener = window.addEventListener.bind(window);
globalThis.removeEventListener = window.removeEventListener.bind(window);
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
  if (url.pathname !== "/api/tunnel") {
    const sent = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const headers = {};
    for (const name of ["sentry-trace", "baggage"]) {
      if (sent.has(name)) headers[name] = sent.get(name);
    }
    await (await toPeer(process.env.PROBE_PEER + "/" + url.host, { headers })).text();
  }
  return new Response("{}");
};
const Sentry = await import("@sentry/react-router");
const { initBrowserSentry } = await import("./app/sentry.client.ts");
initBrowserSentry({ dsn: process.env.PROBE_DSN, environment: "probe", tracesSampleRate: "0" });
await fetch("https://app.test/api/data");
await fetch("https://hooks.example.test/services/hook");
await Sentry.flush(10_000);
console.log("PORT=0");
process.stdin.resume().once("end", () => process.exit(0));
`;

describe("sentry.client.ts trace headers on the page's own requests", () => {
  it("at rate 0 names its decision and the DSN's organisation to its own origin, and sends neither header to another", async () => {
    const sink = await startEnvelopeSink();
    const peer = await startProbePeer();
    try {
      const child = await startProbeChild({
        cwd: WEB_ROOT,
        nodeArgs: ["--conditions=browser"],
        script: PROBE_UNSAMPLED_PAGE,
        env: { PROBE_DSN: sink.orgDsn, PROBE_PEER: peer.origin },
      });
      await child.finish();

      const [own, other] = peer.received();
      expect([own?.path, other?.path]).toEqual(["/app.test", "/hooks.example.test"]);
      expect(own?.headers["sentry-trace"]).toMatch(/^[0-9a-f]{32}-[0-9a-f]{16}-0$/);
      expect(String(own?.headers.baggage).split(",")).toEqual(
        expect.arrayContaining([`sentry-org_id=${PROBE_ORG_ID}`, "sentry-sampled=false"]),
      );
      expect(other?.headers).not.toHaveProperty("sentry-trace");
      expect(other?.headers).not.toHaveProperty("baggage");
    } finally {
      await peer.close();
      await sink.close();
    }
  });
});
