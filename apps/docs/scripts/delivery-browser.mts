import { LOOPBACK_SERVER_ARGS, listeningOrigin, spawnTestServer } from "./test-server.mts";
import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "parse5";
import {
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
  type Page,
  chromium,
  devices,
} from "playwright-core";

// What a page load delivers, read from the production build in a real browser:
// no prefetch before the reader touches a link, a bounded amount of script,
// and the walks that must keep working once those are held back.

const DOCS_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SERVER_ENTRY = join(DOCS_ROOT, "server.mts");
const MCP_CONTRACTS = join(DOCS_ROOT, "../../packages/mcp/contracts/tools");
const MCP_CONTRACT_FILE = /^(?<name>.+)\.v\d+\.json$/;
const CHROME =
  process.env.MW_CHROME_PATH ??
  (existsSync("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")
    ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
    : chromium.executablePath());

// Compressed script bytes one page load may deliver. The measured load is
// recorded in README.md beside the rule for moving this number.
const SCRIPT_BUDGET_BYTES = 250_000;
// Compressed bytes of the HTML document itself for the MCP index and for the
// largest MCP tool page, which the script finds by compressing every tool
// page. The measured loads are recorded in README.md beside the rule for
// moving these numbers.
const INDEX_DOCUMENT_BUDGET_BYTES = 125_000;
const TRANSLATED_INDEX_DOCUMENT_BUDGET_BYTES = 130_000;
const TOOL_PAGE_DOCUMENT_BUDGET_BYTES = 75_000;
// The class Fumadocs reads the table of contents
// column's width from; components/toc-column-mark.tsx carries it.
const TOC_COLUMN_CLASS = "xl:layout:[--fd-toc-width:268px]";
const QUIET_MS = 1_000;
const indexes = ["/docs/mcp", "/ja/docs/mcp", "/zh-Hans/docs/mcp", "/zh-Hant/docs/mcp"];
const PAGES = [
  "/",
  "/docs",
  "/docs#guides-by-task",
  "/docs/getting-started",
  "/docs/connect",
  ...indexes,
];
const VIEWPORTS: { name: string; options: BrowserContextOptions }[] = [
  { name: "desktop", options: { viewport: { width: 1350, height: 940 } } },
  { name: "mobile", options: { ...devices["iPhone 13"] } },
];
const SEARCHES = [
  { locale: "en", start: "/docs/faq", term: "Getting started" },
  { locale: "ja", start: "/ja/docs/faq", term: "はじめての利用" },
  { locale: "zh-Hans", start: "/zh-Hans/docs/faq", term: "首次使用" },
  { locale: "zh-Hant", start: "/zh-Hant/docs/faq", term: "首次使用" },
];

let server: ChildProcess | undefined;
let owned: ReturnType<typeof spawnTestServer> | undefined;
let browser: Browser | undefined;
let serverOutput = "";

async function waitUntilReady(child: ChildProcess, url: string) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(serverOutput);
    try {
      if ((await fetch(url)).ok) return;
    } catch {
      // The server already listens, so no throw is expected; one that lasts ends at the deadline.
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`Next.js did not become ready\n${serverOutput}`);
}

// The header a pages-router client sends to fetch a page's data ahead. The
// server does not hand it to Next (docs/decisions/0259), because no page of
// the docs sends it: every request of every context opened below is read for
// it, so a page that starts to send it turns this run red.
const DATA_PREFETCH_HEADER = "x-middleware-prefetch";
type Sent = { requests: number; carrying: string[]; read: Promise<void>[] };
const sentByThePages: Sent[] = [];

function watchHeaders(context: BrowserContext): Sent {
  const sent: Sent = { requests: 0, carrying: [], read: [] };
  context.on("request", (request) => {
    sent.requests += 1;
    sent.read.push(
      request
        .allHeaders()
        // A request that ended before its headers were reported: what the page set is still known.
        .catch(() => request.headers())
        .then((headers) => {
          if (DATA_PREFETCH_HEADER in headers) sent.carrying.push(request.url());
        }),
    );
  });
  return sent;
}

// Every request the page makes, with the moment the network last moved.
function watchNetwork(page: Page) {
  const prefetches: string[] = [];
  const scriptSizes: Promise<[string, number]>[] = [];
  const state = { inFlight: 0, lastActivity: Date.now() };
  page.on("request", (request) => {
    state.inFlight += 1;
    state.lastActivity = Date.now();
    const url = new URL(request.url());
    if (url.searchParams.has("_rsc")) prefetches.push(url.pathname);
  });
  const settled = () => {
    state.inFlight -= 1;
    state.lastActivity = Date.now();
  };
  page.on("requestfailed", settled);
  page.on("requestfinished", (request) => {
    settled();
    if (request.resourceType() !== "script") return;
    scriptSizes.push(
      request
        .sizes()
        .then((sizes) => [request.url(), sizes.responseHeadersSize + sizes.responseBodySize]),
    );
  });
  return {
    prefetches,
    async quiet() {
      const deadline = Date.now() + 30_000;
      while (state.inFlight > 0 || Date.now() - state.lastActivity < QUIET_MS) {
        assert.ok(Date.now() < deadline, "the network never went quiet");
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    },
    async scripts() {
      return new Map(await Promise.all(scriptSizes));
    },
  };
}

async function open(options: BrowserContextOptions, url: string) {
  assert.ok(browser);
  const context = await browser.newContext(options);
  const sent = watchHeaders(context);
  // A context told to add the header to every request is not a page sending it.
  if (options.extraHTTPHeaders?.[DATA_PREFETCH_HEADER] === undefined) sentByThePages.push(sent);
  const page = await context.newPage();
  const network = watchNetwork(page);
  const response = await page.goto(url);
  assert.ok(response);
  assert.equal(response.status(), 200, url);
  const documentBytes = response
    .request()
    .sizes()
    .then((sizes) => sizes.responseHeadersSize + sizes.responseBodySize);
  await page.waitForLoadState("networkidle");
  // Prefetch and the walks below begin with hydration: React has attached its
  // props to the page's links by then, and the quiet window starts after it.
  // The key is React's own name for them; if React renames it, this wait is
  // what times out.
  await page.waitForFunction(() => {
    const link = document.querySelector("a[href]");
    return link !== null && Object.keys(link).some((key) => key.startsWith("__reactProps"));
  });
  await network.quiet();
  return { context, page, network, sent, documentBytes: await documentBytes };
}

async function prefetchOf(network: ReturnType<typeof watchNetwork>, path: string) {
  const deadline = Date.now() + 10_000;
  while (!network.prefetches.includes(path)) {
    assert.ok(
      Date.now() < deadline,
      `no prefetch of ${path}; saw ${network.prefetches.join(", ")}`,
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function sidebarLink(page: Page, path: string) {
  return page.locator(`#nd-sidebar a[href="${path}"], #nd-sidebar-mobile a[href="${path}"]`);
}

async function assertSameDocument(page: Page, action: () => Promise<void>, path: string) {
  await page.evaluate(() => {
    Object.assign(window, { __sameDocument: true });
  });
  await action();
  await page.waitForURL((url) => url.pathname === path);
  assert.equal(
    await page.evaluate(() => "__sameDocument" in window),
    true,
    `${path}: the move reloaded the document`,
  );
}

type Node = {
  nodeName: string;
  childNodes?: Node[];
  value?: string;
  attrs?: { name: string; value: string }[];
};

function attribute(node: Node, name: string) {
  return node.attrs?.find((entry) => entry.name === name)?.value;
}

function elements(node: Node, name: string, found: Node[] = []) {
  if (node.nodeName === name) found.push(node);
  for (const child of node.childNodes ?? []) elements(child, name, found);
  return found;
}

function text(node: Node): string {
  if (node.nodeName === "#text") return node.value ?? "";
  return (node.childNodes ?? []).map(text).join("");
}

// A slow line makes a large page arrive in several chunks, so the browser
// paints before the whole document is in. Fumadocs sizes the table of
// contents column from an element that comes after the article; when that
// element arrives late, the article moves sideways. Only shifts the
// reader did not cause count.
const SLOW_LINE = {
  offline: false,
  latency: 150,
  downloadThroughput: 1_600_000 / 8,
  uploadThroughput: 750_000 / 8,
};

type LayoutShift = {
  value: number;
  startTime: number;
  sources: { node: string; previous: string; current: string }[];
};

// Each shift with what moved, from where to where (x,y,width,height): a red
// names the part without a second run. Chrome reports at most five
// sources per entry, the largest first.
async function layoutShiftsOnSlowLine(options: BrowserContextOptions, url: string) {
  assert.ok(browser);
  const context = await browser.newContext(options);
  sentByThePages.push(watchHeaders(context));
  await context.addInitScript(() => {
    const shifts: LayoutShift[] = [];
    Object.assign(window, { __layoutShifts: shifts });
    const rect = (r: DOMRectReadOnly) =>
      [r.x, r.y, r.width, r.height].map((n) => Math.round(n * 100) / 100).join(",");
    const name = (node: Node | null) => {
      if (!(node instanceof Element)) return node === null ? "(gone)" : node.nodeName;
      const id = node.id === "" ? "" : `#${node.id}`;
      const classes = (node.getAttribute("class") ?? "").slice(0, 80).trim();
      return `${node.tagName}${id}${classes === "" ? "" : `.${classes.replace(/\s+/g, ".")}`}`;
    };
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries() as (PerformanceEntry & {
        hadRecentInput: boolean;
        value: number;
        sources?: {
          node: Node | null;
          previousRect: DOMRectReadOnly;
          currentRect: DOMRectReadOnly;
        }[];
      })[]) {
        if (entry.hadRecentInput) continue;
        shifts.push({
          value: entry.value,
          startTime: Math.round(entry.startTime),
          sources: (entry.sources ?? []).map((source) => ({
            node: name(source.node),
            previous: rect(source.previousRect),
            current: rect(source.currentRect),
          })),
        });
      }
    }).observe({ type: "layout-shift", buffered: true });
  });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send("Network.enable");
  await cdp.send("Network.emulateNetworkConditions", SLOW_LINE);
  const response = await page.goto(url, { timeout: 60_000 });
  assert.equal(response?.status(), 200, url);
  await page.waitForLoadState("networkidle", { timeout: 60_000 });
  const shifts = await page.evaluate(
    () => (window as unknown as { __layoutShifts: LayoutShift[] }).__layoutShifts,
  );
  await context.close();
  return shifts;
}

function describeShifts(shifts: LayoutShift[]) {
  return shifts
    .map(
      ({ value, startTime, sources }) =>
        `\n  ${value} at ${startTime}ms: ${
          sources
            .map(({ node, previous, current }) => `${node} ${previous} -> ${current}`)
            .join("; ") || "no source reported"
        }`,
    )
    .join("");
}

async function served(url: string) {
  const response = await fetch(url);
  assert.equal(response.status, 200, url);
  const [article] = elements(parse(await response.text()) as Node, "article");
  assert.ok(article, `${url}: the served HTML has no article`);
  return article;
}

// Elements in document order up to the first article: the ones the browser
// can paint before the article's own bytes arrive.
function beforeArticle(node: Node, found: Node[] = []): boolean {
  if (node.nodeName === "article") return true;
  found.push(node);
  for (const child of node.childNodes ?? []) if (beforeArticle(child, found)) return true;
  return false;
}

async function tocColumnSetBeforeArticle(url: string) {
  const response = await fetch(url);
  assert.equal(response.status, 200, url);
  const found: Node[] = [];
  const document = parse(await response.text()) as Node;
  assert.ok(beforeArticle(document, found), `${url}: no article`);
  assert.ok(
    found.some((node) => attribute(node, "class")?.split(/\s+/).includes(TOC_COLUMN_CLASS)),
    `${url}: nothing ahead of the article sets the table of contents column`,
  );
  // The first paint waits for an element that sits after the sidebar and
  // ahead of the article, so the header and the sidebar are never drawn half
  // delivered.
  const [head] = elements(document, "head");
  assert.ok(head, `${url}: no head`);
  const held = paintHolds(head);
  assert.equal(held.length, 1, `${url}: ${held.length} links in the head hold the first paint`);
  assert.equal(paintHolds(document).length, 1, `${url}: a link outside the head holds the paint`);
  const href = attribute(held[0] as Node, "href") ?? "";
  assert.match(href, /^#.+/, `${url}: the link that holds the first paint names no element`);
  const mark = found.findIndex((node) => attribute(node, "id") === href.slice(1));
  assert.ok(mark >= 0, `${url}: no element with the id ${href} comes ahead of the article`);
  assert.ok(
    attribute(found[mark] as Node, "class")
      ?.split(/\s+/)
      .includes(TOC_COLUMN_CLASS),
    `${url}: the first paint waits for ${href}, which is not the table of contents mark`,
  );
  const sidebar = found.findIndex((node) => attribute(node, "id") === "nd-sidebar");
  assert.ok(sidebar >= 0, `${url}: no sidebar ahead of the article`);
  assert.ok(
    !holds(found[sidebar] as Node, found[mark] as Node),
    `${url}: the element the first paint waits for is inside the sidebar`,
  );
  assert.ok(mark > sidebar, `${url}: the first paint waits for an element ahead of the sidebar`);
}

// The links that hold the first paint until the element they name is parsed.
function paintHolds(node: Node) {
  return elements(node, "link").filter(
    (link) => tokens(link, "rel").includes("expect") && tokens(link, "blocking").includes("render"),
  );
}

// An attribute's value as the browser reads it: words, in any case.
function tokens(node: Node, name: string) {
  return (attribute(node, name) ?? "").toLowerCase().split(/\s+/).filter(Boolean);
}

function holds(node: Node, target: Node): boolean {
  return node === target || (node.childNodes ?? []).some((child) => holds(child, target));
}

// A page with no mark holds no paint: a link naming an element that never
// arrives would keep the page blank until the whole document is in.
async function firstPaintNotHeld(url: string) {
  const response = await fetch(url);
  assert.equal(response.status, 200, url);
  const held = elements(parse(await response.text()) as Node, "link").filter((link) =>
    tokens(link, "rel").includes("expect"),
  );
  assert.equal(held.length, 0, `${url}: a page without the mark holds its first paint`);
}

try {
  owned = spawnTestServer(
    process.execPath,
    ["--experimental-strip-types", SERVER_ENTRY, ...LOOPBACK_SERVER_ARGS],
    {
      cwd: DOCS_ROOT,
      env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1" },
    },
  );
  server = owned.child;
  await owned.spawned;
  server.stdout?.on("data", (chunk) => {
    serverOutput += chunk;
  });
  server.stderr?.on("data", (chunk) => {
    serverOutput += chunk;
  });
  const baseUrl = await listeningOrigin(server, () => serverOutput);
  await waitUntilReady(server, `${baseUrl}/docs/mcp`);

  // The body is in the HTML the server returns, before any script runs.
  const manual = await served(`${baseUrl}/docs/getting-started`);
  assert.equal(text(elements(manual, "h1")[0] ?? { nodeName: "" }), "Getting started");
  assert.ok(text(elements(manual, "p")[1] ?? { nodeName: "" }).length > 80);

  // The MCP index names every tool and links to its page, with no schema in
  // it; each tool's page carries that tool's schemas whole. The
  // tool set and the schemas are read from the committed contracts.
  const contracts = new Map(
    readdirSync(MCP_CONTRACTS).flatMap((file) => {
      const name = MCP_CONTRACT_FILE.exec(file)?.groups?.name;
      return name === undefined ? [] : [[name, join(MCP_CONTRACTS, file)] as const];
    }),
  );
  assert.ok(contracts.size > 100, `only ${contracts.size} MCP tool contracts found`);
  const mcpIndex = await served(`${baseUrl}/docs/mcp`);
  assert.deepEqual(
    elements(mcpIndex, "h2")
      .map((node) => attribute(node, "id"))
      .filter((id) => id === "read-tools" || id === "write-tools"),
    ["read-tools", "write-tools"],
  );
  const rows = elements(mcpIndex, "h3").filter((node) => attribute(node, "id") !== undefined);
  assert.deepEqual(
    [...rows.map((node) => attribute(node, "id"))].sort(),
    [...contracts.keys()].sort(),
    "/docs/mcp: the index rows are not the contract set",
  );
  for (const row of rows) {
    const name = attribute(row, "id");
    assert.deepEqual(
      elements(row, "a").map((node) => attribute(node, "href")),
      [`/docs/mcp/${name}`],
      `/docs/mcp#${name}: the row does not link to the tool's page`,
    );
  }
  assert.equal(elements(mcpIndex, "details").length, 0, "/docs/mcp: a schema is folded in");
  assert.equal(elements(mcpIndex, "pre").length, 0, "/docs/mcp: a schema is printed");

  // The table of contents column is set ahead of the article on both MCP
  // routes. On a slow line the index's size makes a missing mark visible as
  // a shift below; a tool page may be too small for that, so this reads the
  // order itself.
  await tocColumnSetBeforeArticle(`${baseUrl}/docs/mcp`);
  await tocColumnSetBeforeArticle(`${baseUrl}/docs/mcp/match`);
  await firstPaintNotHeld(`${baseUrl}/`);

  // Every page carries the language switcher's table; the tools' names
  // are stable across languages and stay out of it.
  const connect = await (await fetch(`${baseUrl}/docs/connect`)).text();
  assert.match(
    connect,
    /getting-started\\?":\\?"\/docs\/getting-started/,
    "/docs/connect: the language switcher's table is not in the page",
  );
  assert.ok(
    ![...contracts.keys()].some((name) => connect.includes(`/docs/mcp/${name}`)),
    "/docs/connect carries the tool pages' table",
  );

  // The largest tool page by compressed size is the one held to the budget.
  let largestToolPage = "";
  let largestToolBytes = 0;
  for (const path of indexes.flatMap((index) =>
    [...contracts.keys()].map((name) => `${index}/${name}`),
  )) {
    const response = await fetch(baseUrl + path);
    assert.equal(response.status, 200, path);
    // Written out by the build, like every page: a shared cache may keep it.
    assert.match(response.headers.get("cache-control") ?? "", /s-maxage=\d+/, path);
    const body = Buffer.from(await response.arrayBuffer());
    const [article] = elements(parse(body.toString("utf8")) as Node, "article");
    assert.deepEqual(
      elements(article ?? { nodeName: "" }, "h2").map((node) => attribute(node, "id")),
      ["input-schema", "output-schema"],
      path,
    );
    const bytes = gzipSync(body).length;
    if (bytes > largestToolBytes) [largestToolPage, largestToolBytes] = [path, bytes];
  }
  process.stdout.write(`${largestToolPage} is the largest tool page\n`);
  const documentBudgets: Record<string, number> = {
    ...Object.fromEntries(indexes.map((index) => [index, TRANSLATED_INDEX_DOCUMENT_BUDGET_BYTES])),
    "/docs/mcp": INDEX_DOCUMENT_BUDGET_BYTES,
    [largestToolPage]: TOOL_PAGE_DOCUMENT_BUDGET_BYTES,
  };

  const matchContract = contracts.get("match");
  assert.ok(matchContract, "the match tool has no contract");
  const matchSnapshot = JSON.parse(readFileSync(matchContract, "utf8"));
  const toolPage = await served(`${baseUrl}/docs/mcp/match`);
  assert.equal(text(elements(toolPage, "h1")[0] ?? { nodeName: "" }), "match");
  assert.ok(
    elements(toolPage, "a").some((node) => attribute(node, "href") === "/docs/mcp"),
    "/docs/mcp/match: no link back to the index",
  );
  assert.deepEqual(
    elements(toolPage, "h2").map((node) => attribute(node, "id")),
    ["input-schema", "output-schema"],
  );
  assert.deepEqual(
    elements(toolPage, "pre").map((node) => JSON.parse(text(node))),
    [matchSnapshot.inputSchema, matchSnapshot.outputSchema],
    "/docs/mcp/match: the printed schemas are not the contract's",
  );
  // The tool's own words, from its contract: its Read/Write mark and
  // description on the page, its name and title in the document's head.
  assert.ok(
    elements(toolPage, "span").some((node) => text(node) === "Read"),
    "/docs/mcp/match: no Read mark",
  );
  assert.ok(
    elements(toolPage, "p").some((node) => text(node) === matchSnapshot.description),
    "/docs/mcp/match: the description is not the contract's",
  );
  const toolHead = parse(await (await fetch(`${baseUrl}/docs/mcp/match`)).text()) as Node;
  assert.match(text(elements(toolHead, "title")[0] ?? { nodeName: "" }), /^match — MCP tools\b/);
  assert.equal(
    attribute(
      elements(toolHead, "meta").find((node) => attribute(node, "name") === "description") ?? {
        nodeName: "",
      },
      "content",
    ),
    matchSnapshot.title,
  );

  browser = await chromium.launch({ executablePath: CHROME, headless: true });

  for (const viewport of VIEWPORTS) {
    for (const path of [...PAGES, largestToolPage]) {
      const { context, network, documentBytes } = await open(viewport.options, baseUrl + path);
      const where = `${viewport.name} ${path}`;
      const documentBudget = documentBudgets[path];
      if (documentBudget !== undefined) {
        assert.ok(
          documentBytes <= documentBudget,
          `${where}: a ${documentBytes}-byte document exceeds ${documentBudget}`,
        );
        process.stdout.write(`${where}: ${documentBytes} bytes of document\n`);
      }
      assert.deepEqual(network.prefetches, [], `${where}: prefetched before any touch`);
      const bytes = [...(await network.scripts()).values()].reduce((sum, size) => sum + size, 0);
      assert.ok(bytes > 0, `${where}: no script was measured`);
      assert.ok(
        bytes <= SCRIPT_BUDGET_BYTES,
        `${where}: ${bytes} bytes of script exceed ${SCRIPT_BUDGET_BYTES}`,
      );
      process.stdout.write(`${where}: ${bytes} bytes of script\n`);
      await context.close();
    }
  }

  const [desktopView, mobileView] = VIEWPORTS;
  assert.ok(desktopView && mobileView);

  // At a width that shows the table of contents, the article holds still
  // while a slow line delivers the page in pieces.
  for (const path of ["/docs/mcp", largestToolPage]) {
    const shifts = await layoutShiftsOnSlowLine(desktopView.options, baseUrl + path);
    const shift = shifts.reduce((sum, { value }) => sum + value, 0);
    assert.equal(
      shift,
      0,
      `desktop ${path}: the page moved by ${shift} while it loaded${describeShifts(shifts)}`,
    );
    process.stdout.write(`desktop ${path}: layout shift ${shift} on a slow line\n`);
  }

  // A tool's page is reached from the index, not from the sidebar or site
  // search: those ride in every page, and every tool would weigh on all of them.
  const toolLoad = await open(desktopView.options, `${baseUrl}/docs/mcp/match`);
  assert.equal(await toolLoad.page.locator('#nd-sidebar a[href^="/docs/mcp/"]').count(), 0);
  assert.equal(await toolLoad.page.locator('#nd-sidebar a[href="/docs/mcp"]').count(), 1);
  await toolLoad.context.close();
  const toolSearch = (await (
    await fetch(`${baseUrl}/api/search?locale=en&query=match`)
  ).json()) as { url: string }[];
  assert.ok(
    toolSearch.every(({ url }) => !new URL(url, baseUrl).pathname.startsWith("/docs/mcp/")),
    "site search lists a tool's page",
  );
  // Desktop: the pointer and the keyboard each start one link's prefetch, and
  // a press moves within the same document.
  const desktop = await open(desktopView.options, `${baseUrl}/docs`);
  await sidebarLink(desktop.page, "/docs/faq").filter({ visible: true }).hover();
  await prefetchOf(desktop.network, "/docs/faq");
  await sidebarLink(desktop.page, "/docs/architecture").filter({ visible: true }).focus();
  await prefetchOf(desktop.network, "/docs/architecture");
  await assertSameDocument(
    desktop.page,
    () => sidebarLink(desktop.page, "/docs/getting-started").filter({ visible: true }).click(),
    "/docs/getting-started",
  );
  await desktop.page.getByRole("heading", { name: "Getting started", exact: true }).waitFor();
  const bodyLink = desktop.page.locator('article a[href="/docs/connect"]').first();
  await assertSameDocument(desktop.page, () => bodyLink.click(), "/docs/connect");
  await desktop.page.getByRole("heading", { name: "Connection manual", exact: true }).waitFor();

  // The search dialog's script arrives with the first open, from the shortcut too.
  await desktop.page.keyboard.press("ControlOrMeta+k");
  await desktop.page.getByRole("dialog").locator("input").waitFor();
  await desktop.context.close();

  // The dialog lists what the search route answers, and choosing the first
  // result moves to that page.
  for (const search of SEARCHES) {
    const answer = await fetch(
      `${baseUrl}/api/search?locale=${search.locale}&query=${encodeURIComponent(search.term)}`,
    );
    const [first] = (await answer.json()) as { url: string }[];
    assert.ok(first, `${search.locale}: the search route found nothing`);
    const path = new URL(first.url, baseUrl).pathname;
    assert.notEqual(path, search.start);
    const { context, page } = await open(desktopView.options, baseUrl + search.start);
    await page.locator("button[data-search-full]").filter({ visible: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.locator("input").fill(search.term);
    const result = dialog.getByRole("option").first();
    await result.waitFor();
    await assertSameDocument(page, () => result.click(), path);
    await page.locator("article h1").waitFor();
    await context.close();
  }

  // Mobile: the sidebar opens, a finger on a link starts its prefetch, and a
  // press moves.
  const mobile = await open(mobileView.options, `${baseUrl}/docs`);
  await mobile.page.getByRole("button", { name: "Open Sidebar" }).filter({ visible: true }).click();
  const touched = sidebarLink(mobile.page, "/docs/faq").filter({ visible: true });
  await touched.waitFor();
  assert.deepEqual(mobile.network.prefetches, [], "mobile: the open sidebar prefetched");
  await touched.dispatchEvent("touchstart");
  await prefetchOf(mobile.network, "/docs/faq");
  await assertSameDocument(
    mobile.page,
    () => sidebarLink(mobile.page, "/docs/getting-started").filter({ visible: true }).click(),
    "/docs/getting-started",
  );
  await mobile.page.getByRole("heading", { name: "Getting started", exact: true }).waitFor();
  await mobile.context.close();

  // The router asked to move to a tool that has no page ends at the 404
  // page, and asks for that path a few times, not until the browser gives
  // up: its request for the path's data is answered 404, and it loads the
  // document (docs/decisions/0258). A redirect followed would be a request
  // of its own here.
  // `next.router` is the handle Next's client puts on the window.
  const missing = await open(desktopView.options, `${baseUrl}/docs/mcp`);
  let askedForTheMissingTool = 0;
  missing.page.on("request", (sent) => {
    if (new URL(sent.url()).pathname === "/docs/mcp/no_such_tool") askedForTheMissingTool += 1;
  });
  await missing.page.evaluate(() => {
    (window as unknown as { next: { router: { push(path: string): void } } }).next.router.push(
      "/docs/mcp/no_such_tool",
    );
  });
  await missing.page.waitForURL((url) => url.pathname === "/docs/mcp/no_such_tool");
  await missing.page.waitForFunction(() => document.title.startsWith("404"));
  await missing.network.quiet();
  process.stdout.write(`a tool with no page was asked for ${askedForTheMissingTool} times\n`);
  assert.ok(
    askedForTheMissingTool >= 1 && askedForTheMissingTool <= 3,
    `a tool with no page was asked for ${askedForTheMissingTool} times`,
  );
  await missing.context.close();

  // No page sent the header of a data prefetch, over all the walks above.
  await Promise.all(sentByThePages.flatMap((sent) => sent.read));
  const requests = sentByThePages.reduce((sum, sent) => sum + sent.requests, 0);
  assert.ok(requests >= 200, `only ${requests} requests were read for the header`);
  assert.deepEqual(
    sentByThePages.flatMap((sent) => sent.carrying),
    [],
    `a page sent ${DATA_PREFETCH_HEADER}`,
  );
  // The reading sees the header when it is there — and a reader behind
  // something that adds it to every request still gets pages: the document,
  // a touched link's prefetch, and a press that moves within the document.
  const carried = await open(
    { ...desktopView.options, extraHTTPHeaders: { [DATA_PREFETCH_HEADER]: "1" } },
    `${baseUrl}/docs`,
  );
  await carried.page.locator("article h1").waitFor();
  await sidebarLink(carried.page, "/docs/faq").filter({ visible: true }).hover();
  await prefetchOf(carried.network, "/docs/faq");
  await assertSameDocument(
    carried.page,
    () => sidebarLink(carried.page, "/docs/getting-started").filter({ visible: true }).click(),
    "/docs/getting-started",
  );
  await carried.page.getByRole("heading", { name: "Getting started", exact: true }).waitFor();
  await carried.network.quiet();
  await Promise.all(carried.sent.read);
  const toTheServer = carried.sent.carrying.filter((url) => url.startsWith(baseUrl));
  assert.ok(toTheServer.length >= 3, `the header was seen on ${toTheServer.length} requests`);
  await carried.context.close();

  process.stdout.write("docs delivery browser verification passed\n");
} finally {
  try {
    await browser?.close();
  } finally {
    await owned?.stop();
  }
}
