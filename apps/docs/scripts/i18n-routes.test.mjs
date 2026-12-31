import { LOOPBACK_SERVER_ARGS, listeningOrigin, spawnTestServer } from "./test-server.mts";
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync, readdirSync } from "node:fs";
import { JSDOM } from "jsdom";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { parse } from "parse5";
import ts from "typescript";
import translated from "../lib/translated-headings.json" with { type: "json" };
import { mcpLabels } from "../lib/mcp-page-model.ts";

const DOCS_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let next;
let owned;
let baseUrl;
let serverOutput = "";
const DEPLOYED_COMMIT = "0123456789abcdef0123456789abcdef01234567";

async function waitUntilReady(url) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (next.exitCode !== null) {
      throw new Error(`Next.js exited before becoming ready\n${serverOutput}`);
    }
    try {
      const response = await fetch(url);
      if (response.status < 500) return;
    } catch {
      // The server already listens, so no throw is expected; one that lasts ends at the deadline.
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`Next.js did not become ready\n${serverOutput}`);
}

function elements(node, name, result = []) {
  if (node.nodeName === name) result.push(node);
  for (const child of node.childNodes ?? []) elements(child, name, result);
  return result;
}

function attribute(node, name) {
  return node.attrs?.find((entry) => entry.name === name)?.value;
}

async function pageMetadata(pathname, headers) {
  const response = await fetch(`${baseUrl}${pathname}`, { redirect: "manual", headers });
  const document = parse(await response.text());
  const links = elements(document, "link");
  assert.equal(links.filter((node) => attribute(node, "rel") === "canonical").length, 1);
  assert.ok(elements(document, "title")[0]?.childNodes.some((node) => node.value?.trim()));
  assert.ok(
    attribute(
      elements(document, "meta").find((node) => attribute(node, "name") === "description"),
      "content",
    ),
  );
  return {
    status: response.status,
    lang: attribute(elements(document, "html")[0], "lang"),
    canonical: attribute(
      links.find((node) => attribute(node, "rel") === "canonical"),
      "href",
    ),
    alternates: links
      .filter((node) => attribute(node, "rel") === "alternate")
      .map((node) => [attribute(node, "hreflang"), attribute(node, "href")]),
  };
}

function productionProxyConfig() {
  const path = join(DOCS_ROOT, "proxy.ts");
  const source = ts.createSourceFile(
    path,
    ts.sys.readFile(path),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    const declaration = statement.declarationList.declarations[0];
    if (declaration?.name.getText(source) !== "config") continue;
    assert.ok(ts.isObjectLiteralExpression(declaration.initializer));
    const matcher = declaration.initializer.properties.find(
      (property) =>
        ts.isPropertyAssignment(property) && property.name.getText(source) === "matcher",
    );
    assert.ok(matcher && ts.isPropertyAssignment(matcher));
    assert.ok(ts.isArrayLiteralExpression(matcher.initializer));
    return { matcher: matcher.initializer.elements.map((element) => element.text) };
  }
  assert.fail("proxy.ts must export a statically analyzable config object");
}

before(async () => {
  owned = spawnTestServer(
    process.execPath,
    ["--experimental-strip-types", join(DOCS_ROOT, "server.mts"), ...LOOPBACK_SERVER_ARGS],
    {
      cwd: DOCS_ROOT,
      env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1", MW_DEPLOYED_COMMIT: DEPLOYED_COMMIT },
    },
  );
  next = owned.child;
  await owned.spawned;
  next.stdout.on("data", (chunk) => {
    serverOutput += chunk;
  });
  next.stderr.on("data", (chunk) => {
    serverOutput += chunk;
  });
  baseUrl = await listeningOrigin(next, () => serverOutput);
  await waitUntilReady(`${baseUrl}/docs/mcp`);
});

after(async () => {
  await owned?.stop();
});

test("proxy matcher excludes APIs and applies to documentation pages", async () => {
  globalThis.AsyncLocalStorage = AsyncLocalStorage;
  const { unstable_doesMiddlewareMatch } = await import("next/experimental/testing/server.js");
  const docsProxyConfig = productionProxyConfig();
  assert.equal(
    unstable_doesMiddlewareMatch({ config: docsProxyConfig, nextConfig: {}, url: "/docs/mcp" }),
    true,
  );
  assert.equal(
    unstable_doesMiddlewareMatch({ config: docsProxyConfig, nextConfig: {}, url: "/api/search" }),
    false,
  );
  assert.equal(
    unstable_doesMiddlewareMatch({
      config: docsProxyConfig,
      nextConfig: {},
      url: "/schema/foo/1",
    }),
    false,
  );
});

test("native default-locale routes are 200 while explicit /en remains normalized", async () => {
  for (const slug of [
    "faq",
    "connect",
    "connect/claude",
    "connect/codex",
    "connect/chatgpt",
    "connect/org",
  ]) {
    const response = await fetch(`${baseUrl}/docs/${slug}?source=native`, { redirect: "manual" });
    assert.equal(response.status, 200, `/docs/${slug} must not redirect`);
    assert.equal(response.url, `${baseUrl}/docs/${slug}?source=native`);
  }
  const prefixedDefault = await fetch(`${baseUrl}/en/docs/mcp`, { redirect: "manual" });
  assert.equal(prefixedDefault.status, 307);
  assert.equal(prefixedDefault.headers.get("location"), "/docs/mcp");
  const spoofed = await fetch(`${baseUrl}/en/docs/mcp`, {
    redirect: "manual",
    headers: { "x-matchwire-docs-default-locale": "en" },
  });
  assert.equal(spoofed.status, 307);
  assert.equal(spoofed.headers.get("location"), "/docs/mcp");
});

test("real search route partitions results and rejects unknown locales", async () => {
  for (const [locale, term] of Object.entries({
    en: "agent",
    ja: "企業",
    "zh-Hans": "候选人",
    "zh-Hant": "候選人",
  })) {
    const root = pathFor({ locale, key: "" });
    for (const query of [term, "matchwire"]) {
      const response = await fetch(
        `${baseUrl}/api/search?locale=${locale}&query=${encodeURIComponent(query)}`,
      );
      assert.equal(response.status, 200);
      const paths = (await response.json()).map((result) => new URL(result.url, baseUrl).pathname);
      assert.ok(paths.length > 0, locale);
      assert.ok(
        paths.every((path) => path === root || path.startsWith(`${root}/`)),
        locale,
      );
      if (query === "matchwire") assert.ok(paths.includes(root), locale);
    }
  }
  for (const params of ["locale=unknown&", ""]) {
    assert.equal((await fetch(`${baseUrl}/api/search?${params}query=agent`)).status, 400);
  }
});

// Independent expectation: filesystem identities.
const locales = ["en", "ja", "zh-Hans", "zh-Hant"];
const origin = "https://matchwire.dev";
const inventory = readdirSync(join(DOCS_ROOT, "content/docs"), { recursive: true })
  .filter((path) => path.endsWith(".mdx"))
  .map((path) => {
    const [locale, ...parts] = path.replaceAll("\\", "/").split("/");
    parts[parts.length - 1] = parts.at(-1).slice(0, -4);
    if (parts.at(-1) === "index") parts.pop();
    return { locale, key: parts.join("/") };
  });
// One page per language per MCP tool, named by the committed contract files
// (packages/mcp/contracts/tools/<name>.v<major>.json), not by the aggregate
// the site itself reads.
const mcpToolNames = readdirSync(join(DOCS_ROOT, "../../packages/mcp/contracts/tools"))
  .map((file) => /^(?<name>.+)\.v\d+\.json$/.exec(file)?.groups?.name)
  .filter((name) => name !== undefined);
assert.ok(mcpToolNames.length > 100, `only ${mcpToolNames.length} MCP tool contracts found`);
for (const locale of locales)
  for (const name of mcpToolNames) inventory.push({ locale, key: `mcp/${name}` });
function pathFor({ locale, key }) {
  return `${locale === "en" ? "" : `/${locale}`}/docs${key ? `/${key}` : ""}`;
}
function expectedAlternates(key) {
  return locales.flatMap((locale) => {
    const page = inventory.find((page) => page.locale === locale && page.key === key);
    return page ? [[locale, origin + pathFor(page)]] : [];
  });
}

const homes = locales.map((locale) => [locale, locale === "en" ? "/" : `/${locale}`]);
test("every home and manual index serves its own language on first and repeat visits", async () => {
  const alternates = homes.map(([locale, path]) => [locale, origin + path]);
  for (const [locale, home] of homes) {
    const index = pathFor({ locale, key: "" });
    for (const path of [home, index]) {
      for (const round of ["first", "repeat"]) {
        assert.deepEqual(
          await pageMetadata(path),
          {
            status: 200,
            lang: locale,
            canonical: origin + path,
            alternates: path === home ? alternates : expectedAlternates(""),
          },
          `${path} ${round}`,
        );
      }
    }
  }
});

const { tools } = JSON.parse(readFileSync(join(DOCS_ROOT, "mcp-tools.json"), "utf8"));
const translations = Object.fromEntries(
  locales
    .slice(1)
    .map((locale) => [
      locale,
      JSON.parse(readFileSync(join(DOCS_ROOT, `lib/translations/mcp-${locale}.json`), "utf8")),
    ]),
);
const text = (node) => node.value ?? (node.childNodes ?? []).map(text).join("");
const href = (node) => attribute(node, "href");

function checkReference(doc, { locale, key }) {
  const labels = mcpLabels[locale];
  const index = pathFor({ locale, key: "mcp" });
  const [article] = elements(doc, "article");
  const copy = (tool) => (locale === "en" ? tool : translations[locale][tool.name]);
  const read = (tool) => tool.annotations?.readOnlyHint === true;
  const mark = (tool) => (read(tool) ? labels.read : labels.write);
  if (key === "mcp" || key === "mcp/propose_jobs") {
    const example = pathFor({ locale, key: "mcp-by-example" });
    const note = elements(article, "a").find((n) => text(n) === labels.proposal.text);
    assert.equal(decodeURI(href(note)), `${example}#${labels.proposal.fragment}`);
  }
  if (key === "mcp") {
    const rows = elements(article, "section");
    assert.equal(text(elements(article, "h1")[0]), labels.index);
    const grouped = tools.toSorted(
      (a, b) => Number(read(b)) - Number(read(a)) || (a.name < b.name ? -1 : 1),
    );
    const count = tools.filter(read).length;
    assert.deepEqual(
      elements(article, "h2").map((node) => [
        attribute(node, "id"),
        text(elements(node, "a")[0] ?? node),
      ]),
      [
        [
          translated.mcp[0][locales.indexOf(locale)],
          ["Document schemas", "文書スキーマ", "文档模式", "文件結構描述"][locales.indexOf(locale)],
        ],
        ["read-tools", labels.readGroup.replace("{count}", count)],
        ["write-tools", labels.writeGroup.replace("{count}", tools.length - count)],
      ],
    );
    assert.equal(elements(article, "pre").length, 0);
    assert.equal(elements(article, "details").length, 0);
    assert.equal(rows.length, grouped.length);
    for (const [i, tool] of grouped.entries()) {
      const row = rows[i];
      const [heading] = elements(row, "h3");
      const [link] = elements(row, "a");
      assert.deepEqual(
        [attribute(heading, "id"), text(link), href(link), text(elements(heading, "span")[0])],
        [tool.name, tool.name, `${index}/${tool.name}`, mark(tool)],
      );
      assert.deepEqual(elements(row, "p").map(text), [copy(tool).title, copy(tool).description]);
    }
  } else {
    const tool = tools.find((item) => key === `mcp/${item.name}`);
    const { title, description } = copy(tool);
    assert.equal(text(elements(doc, "title")[0]), `${tool.name} — ${labels.index} — matchwire`);
    assert.equal(
      attribute(
        elements(doc, "meta").find((n) => attribute(n, "name") === "description"),
        "content",
      ),
      title,
    );
    assert.equal(text(elements(article, "h1")[0]), tool.name);
    const [subtitle, back, body] = elements(article, "p");
    assert.deepEqual(
      [text(subtitle), text(back), text(body)],
      [title, labels.back + mark(tool), description],
    );
    const links = elements(article, "a").filter((link) => href(link) === index);
    assert.deepEqual(links.map(href), [index, index]);
    assert.equal(text(elements(links[1], "p")[0]), labels.index);
    const sections = [
      ["#input-schema", labels.input],
      ["#output-schema", labels.output],
    ];
    assert.deepEqual(
      elements(article, "h2").map((n) => [`#${attribute(n, "id")}`, text(n)]),
      sections,
    );
    assert.deepEqual(
      elements(doc, "a")
        .filter((n) => href(n)?.startsWith("#") && href(n).endsWith("-schema"))
        .map((n) => [href(n), text(n)]),
      sections,
    );
    assert.deepEqual(
      elements(article, "pre").map(text),
      [tool.inputSchema, tool.outputSchema].map((schema) => JSON.stringify(schema, null, 2)),
    );
  }
}

test("built references show each localized contract and all links reach native pages and fragments", async () => {
  const targets = new Map();
  const links = [];
  for (const page of inventory) {
    const path = pathFor(page);
    const doc = parse(await (await fetch(baseUrl + path)).text());
    if (page.key === "mcp" || page.key.startsWith("mcp/")) checkReference(doc, page);
    const ids = new Set();
    function collect(node) {
      const id = attribute(node, "id");
      if (id) ids.add(id);
      for (const child of node.childNodes ?? []) collect(child);
    }
    collect(doc);
    targets.set(path, ids);
    const headings = translated[page.key];
    if (page.key !== "mcp" && !page.key.startsWith("mcp/")) {
      const rendered = elements(doc, "article").flatMap((article) =>
        ["h2", "h3", "h4"].flatMap((tag) =>
          elements(article, tag).map((node) => attribute(node, "id")),
        ),
      );
      assert.deepEqual(
        (headings ?? []).map((row) => row[locales.indexOf(page.locale)]).sort(),
        rendered.sort(),
        path,
      );
    }
    const prefix = pathFor({ ...page, key: "" });
    for (const node of elements(doc, "a")) {
      const href = attribute(node, "href");
      if (!href) continue;
      const url = new URL(href, origin + path);
      if (url.origin !== origin || !/^\/(?:[^/]+\/)?docs(?:\/|$)/.test(url.pathname)) continue;
      assert.ok(
        url.pathname === prefix || url.pathname.startsWith(`${prefix}/`),
        `${path} → ${href}`,
      );
      links.push({ path, url });
    }
  }
  for (const { path, url } of links) {
    const ids = targets.get(url.pathname);
    assert.ok(
      ids && (!url.hash || ids.has(decodeURIComponent(url.hash.slice(1)))),
      `${path} → ${url}`,
    );
  }
});

test("retired manual and tool paths return 404 in each language", async () => {
  for (const locale of locales) {
    for (const key of [
      "ats-integration",
      "webhooks",
      "mcp/get_usage_measurement",
      "mcp/create_webhook_endpoint",
    ]) {
      const path = pathFor({ locale, key });
      const response = await fetch(baseUrl + path, { redirect: "manual" });
      assert.equal(response.status, 404, path);
      await response.body?.cancel();
    }
  }
});

test("every native page has absolute, reciprocal metadata and a real 200 body", async () => {
  for (const page of inventory) {
    const path = pathFor(page);
    const expected = {
      status: 200,
      lang: page.locale,
      canonical: origin + path,
      alternates: expectedAlternates(page.key),
    };
    assert.deepEqual(await pageMetadata(path), expected, path);
    // Query strings and preview request authority cannot change production identity.
    assert.deepEqual(
      await pageMetadata(`${path}?source=preview`, {
        host: "preview.invalid",
        "x-forwarded-host": "preview.invalid",
      }),
      expected,
      path,
    );
  }
  for (const path of [
    "/fr/docs/faq",
    "/docs/openapi",
    "/ja/docs/openapi",
    "/ja/docs/missing",
    "/ja/docs/mcp/no_such_tool",
    "/zh-Hans/docs/mcp/no_such_tool",
    "/zh-Hant/docs/mcp/no_such_tool",
    "/docs/mcp/no_such_tool",
  ]) {
    assert.equal((await fetch(baseUrl + path)).status, 404, path);
  }
});

// The official entity's JSON-LD (docs/decisions/0244): one script on every
// page, byte-identical, naming the documentation and the operator under the
// site's `@id`s.
test("every page carries one byte-identical official-entity JSON-LD script", async () => {
  const paths = [...homes.map(([, path]) => path), ...inventory.map(pathFor)];
  const scripts = new Set();
  for (const path of paths) {
    const response = await fetch(`${baseUrl}${path}`, { redirect: "manual" });
    assert.equal(response.status, 200, path);
    const document = parse(await response.text());
    const jsonLd = elements(document, "script").filter(
      (node) => attribute(node, "type") === "application/ld+json",
    );
    assert.equal(jsonLd.length, 1, path);
    const text = jsonLd[0].childNodes.map((node) => node.value ?? "").join("");
    assert.equal(text.includes("<"), false, path);
    const graph = JSON.parse(text);
    assert.equal(graph["@context"], "https://schema.org");
    const website = graph["@graph"].find((node) => node["@type"] === "WebSite");
    const organization = graph["@graph"].find((node) => node["@type"] === "Organization");
    assert.equal(website?.["@id"], `${origin}/#website`, path);
    assert.deepEqual(website.publisher, { "@id": "https://matchwire.ai/#organization" }, path);
    assert.equal(organization?.["@id"], "https://matchwire.ai/#organization", path);
    assert.equal(graph["@graph"].length, 2, path);
    scripts.add(text);
  }
  assert.ok(paths.length > 4);
  assert.equal(scripts.size, 1);
});

test("the llms discovery files redirect permanently to the product origin's copies", async () => {
  for (const name of ["llms.txt", "llms-full.txt"]) {
    const response = await fetch(`${baseUrl}/${name}`, { redirect: "manual" });
    assert.equal(response.status, 308, name);
    assert.equal(response.headers.get("location"), `https://app.matchwire.ai/${name}`);
    await response.arrayBuffer();
  }
});

test("root robots advertises the production sitemap without request-dependent identity", async () => {
  for (const [path, headers] of [
    ["/robots.txt", undefined],
    [
      "/robots.txt?source=preview",
      { host: "preview.invalid", "x-forwarded-host": "preview.invalid" },
    ],
  ]) {
    const response = await fetch(baseUrl + path, { redirect: "manual", headers });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("location"), null);
    assert.equal(response.headers.get("content-type"), "text/plain");
    assert.equal(await response.text(), `Sitemap: ${origin}/sitemap.xml\n`);
  }
});

function assertUrlEntry(entry, document, urls, index) {
  assert.equal(entry.localName, "url");
  assert.equal(entry.namespaceURI, document.documentElement.namespaceURI);
  const page = inventory.find((page) => origin + pathFor(page) === urls[index]);
  const expected = expectedAlternates(page.key);
  const children = [...entry.children];
  assert.equal(children[0].namespaceURI, document.documentElement.namespaceURI);
  for (const child of children) assert.equal(child.children.length, 0);
  assert.deepEqual(
    children.map((child) => child.localName),
    ["loc", ...expected.map(() => "link")],
  );
  assert.deepEqual(
    children.slice(1).map((link) => {
      assert.equal(link.namespaceURI, "http://www.w3.org/1999/xhtml");
      assert.equal(link.getAttribute("rel"), "alternate");
      return [link.getAttribute("hreflang"), link.getAttribute("href")];
    }),
    expected,
  );
}

test("sitemap XML exactly enumerates native bodies and their matching translations", async () => {
  const response = await fetch(`${baseUrl}/sitemap.xml`, { redirect: "manual" });
  assert.equal(response.status, 200);
  assert.ok(response.headers.get("content-type").includes("xml"));
  const xml = await response.text();
  assert.ok(Buffer.byteLength(xml, "utf8") <= 50 * 1024 * 1024);
  const dom = new JSDOM(xml, { contentType: "application/xml" });
  try {
    const document = dom.window.document;
    assert.equal(document.documentElement.localName, "urlset");
    assert.equal(
      document.documentElement.namespaceURI,
      "http://www.sitemaps.org/schemas/sitemap/0.9",
    );
    const entries = [...document.documentElement.children];
    assert.ok(entries.length <= 50_000);
    const urls = entries.map((entry) => entry.querySelector("loc")?.textContent);
    assert.deepEqual(urls.toSorted(), inventory.map((page) => origin + pathFor(page)).toSorted());
    assert.equal(new Set(urls).size, urls.length);
    for (const [index, entry] of entries.entries()) {
      assertUrlEntry(entry, document, urls, index);
      const terminal = await fetch(baseUrl + new URL(urls[index]).pathname, { redirect: "manual" });
      assert.equal(terminal.status, 200);
    }
    for (const excluded of [
      "/",
      "/ja",
      "/zh-Hans",
      "/zh-Hant",
      "/en/docs",
      "/api/search",
      "/api/health",
      "/api/page-versions",
      "/indexnow-key.txt",
      "/schema/JobPosting/1",
      "/docs?preview=1",
    ]) {
      assert.ok(!urls.includes(origin + excluded), excluded);
    }
  } finally {
    dom.window.close();
  }
});

test("page versions name exactly the sitemap's URLs, each with a digest, and stay out of the index", async () => {
  const dom = new JSDOM(await (await fetch(`${baseUrl}/sitemap.xml`)).text(), {
    contentType: "application/xml",
  });
  let locs;
  try {
    locs = [...dom.window.document.querySelectorAll("loc")].map((loc) => loc.textContent);
  } finally {
    dom.window.close();
  }
  for (const [path, headers] of [
    ["/api/page-versions", undefined],
    [
      "/api/page-versions?origin=https://preview.invalid",
      { host: "preview.invalid", "x-forwarded-host": "preview.invalid" },
    ],
  ]) {
    const response = await fetch(baseUrl + path, { redirect: "manual", headers });
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get("content-type") ?? "", /^application\/json/, path);
    // Machine output: unindexed in production too, unlike the pages it lists.
    assert.match(response.headers.get("x-robots-tag") ?? "", /noindex/, path);
    const document = await response.json();
    assert.deepEqual(Object.keys(document), ["origin", "pages"], path);
    assert.equal(document.origin, origin, path);
    const urls = Object.keys(document.pages);
    assert.deepEqual(urls.toSorted(), locs.toSorted(), path);
    assert.deepEqual(urls.toSorted(), inventory.map((page) => origin + pathFor(page)).toSorted());
    for (const version of Object.values(document.pages)) assert.match(version, /^[0-9a-f]{64}$/);
    for (const locale of ["ja", "zh-Hans", "zh-Hant"])
      assert.ok(
        urls.some((url) => url.startsWith(`${origin}/${locale}/docs`)),
        locale,
      );
    const toolPages = urls.filter((url) => /\/docs\/mcp\/[a-z0-9_]+$/.test(url));
    assert.ok(toolPages.length >= 100, String(toolPages.length));
    assert.equal(toolPages.length, mcpToolNames.length * locales.length);
  }
});

test("the health answer names the commit the server started with", async () => {
  for (const path of ["/api/health", `/api/health?commit=${"f".repeat(40)}`]) {
    for (const method of ["GET", "HEAD", "POST"]) {
      const response = await fetch(baseUrl + path, {
        method,
        redirect: "manual",
        headers: { "x-forwarded-host": "other.test" },
      });
      const label = `${method} ${path}`;
      // Private and unindexed in production too, unlike the pages around it.
      assert.equal(response.headers.get("cache-control"), "private, no-store", label);
      assert.equal(response.headers.get("x-robots-tag"), "noindex", label);
      const body = await response.text();
      if (method === "POST") {
        assert.equal(response.status, 405, label);
        assert.equal(response.headers.get("allow"), "GET, HEAD", label);
        assert.equal(body, "", label);
        continue;
      }
      assert.equal(response.status, 200, label);
      assert.match(response.headers.get("content-type") ?? "", /^application\/json/, label);
      if (method === "HEAD") assert.equal(body, "", label);
      else assert.deepEqual(JSON.parse(body), { status: "ok", commit: DEPLOYED_COMMIT }, label);
    }
  }
});

test("deployment headers: a request that states a body is refused with the deployment's indexing policy", async () => {
  const excluded = process.env.MW_EXPECT_DOCS_NOINDEX === "1";
  for (const path of ["/docs", "/api/health", "/indexnow-key.txt", "/missing-indexing-probe"]) {
    const response = await fetch(baseUrl + path, { method: "POST", body: "x", redirect: "manual" });
    assert.equal(response.status, 413, path);
    assert.equal(response.headers.get("x-robots-tag"), excluded ? "noindex" : null, path);
    assert.equal(await response.text(), "", path);
  }
});

test("deployment headers cover HTML, resources, assets, redirects and errors for GET and HEAD", async () => {
  const excluded = process.env.MW_EXPECT_DOCS_NOINDEX === "1";
  const html = parse(await (await fetch(`${baseUrl}/docs`)).text());
  const asset = elements(html, "script")
    .map((node) => attribute(node, "src"))
    .find((src) => src?.startsWith("/_next/static/"));
  assert.ok(asset);
  for (const method of ["GET", "HEAD"]) {
    for (const [path, status] of [
      ["/docs", 200],
      ["/ja/docs/previous-versions", 200],
      ["/schema/candidate-profile/1", 200],
      ["/sitemap.xml", 200],
      ["/robots.txt", 200],
      [asset, 200],
      ["/en/docs", 307],
      ["/docs/", 308],
      ["/schema/candidate-profile/1/", 308],
      ["//docs", 308],
      ["/missing-indexing-probe", 404],
      ["/_next/static/missing.js", 404],
    ]) {
      const response = await fetch(baseUrl + path, { method, redirect: "manual" });
      assert.equal(response.status, status, `${method} ${path}`);
      if (excluded)
        assert.match(response.headers.get("x-robots-tag") ?? "", /noindex/, `${method} ${path}`);
      else if (response.status < 400)
        assert.equal(response.headers.get("x-robots-tag"), null, `${method} ${path}`);
      await response.arrayBuffer();
    }
  }
});
