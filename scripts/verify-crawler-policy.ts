import { pathToFileURL } from "node:url";
import { DOMParser } from "@xmldom/xmldom";
import { type DefaultTreeAdapterMap, parse } from "parse5";
import robotsParser from "robots-parser";

export const tokens = [
  "Googlebot",
  "bingbot",
  "OAI-SearchBot",
  "Claude-SearchBot",
  "GPTBot",
  "ClaudeBot",
  "ChatGPT-User",
  "Claude-User",
  "Google-Extended",
];
const SEARCH_CRAWLER_TOKEN_COUNT = 4;
const hosts = {
  site: { origin: "https://matchwire.ai", page: "/ja/pricing", sitemap: "/sitemap.xml" },
  docs: { origin: "https://matchwire.dev", page: "/docs", sitemap: "/sitemap.xml" },
  app: { origin: "https://app.matchwire.ai", page: "/public/jobs", sitemap: "/sitemap-jobs.xml" },
};
const SITEMAP_NAMESPACE = "http://www.sitemaps.org/schemas/sitemap/0.9";
const REQUEST_TIMEOUT_MS = 15000;
const HEALTH_PATH = "/api/health";
const FULL_COMMIT = /^[0-9a-f]{40}$/;
type Kind = keyof typeof hosts;
type Options = {
  kind: Kind;
  origin: string;
  environment: "production" | "nonproduction";
  publicOrigin?: string;
  authorization?: string;
  revision?: string;
};
type Evidence = {
  url: string;
  method: string;
  ua: string;
  status: number;
  type: string | null;
  robots: string | null;
  cache: string | null;
  location: string | null;
};
function hasNoindex(value: string | null | undefined, ua: string) {
  let scope: string | undefined;
  for (let directive of value?.toLowerCase().split(",") ?? []) {
    const colon = directive.indexOf(":");
    const prefix = directive.slice(0, colon).trim();
    if (
      colon >= 0 &&
      !["max-snippet", "max-image-preview", "max-video-preview", "unavailable_after"].includes(
        prefix,
      )
    ) {
      scope = prefix;
      directive = directive.slice(colon + 1);
    }
    if ((!scope || scope === ua.toLowerCase()) && ["noindex", "none"].includes(directive.trim()))
      return true;
  }
  return false;
}
function requireThat(ok: unknown, code: string) {
  if (!ok) throw new Error(code);
}

/** Interpret the actual file, including wildcard and no-group defaults. */
export function checkRobots(body: string, origin: string, sitemap: string, paths: string[]) {
  const parsed = robotsParser(new URL("/robots.txt", origin).href, body);
  const advertised = parsed.getSitemaps();
  requireThat(advertised.length === 1 && advertised[0] === sitemap, "robots:sitemap-identity");
  for (const token of tokens)
    for (const path of paths)
      requireThat(
        parsed.isAllowed(new URL(path, origin).href, token) === true,
        `robots:blocked:${token}:${path}`,
      );
}

export function checkXml(body: string, origin: string) {
  const document = new DOMParser({
    errorHandler: () => {
      throw new Error("sitemap:malformed-xml");
    },
  }).parseFromString(body, "text/xml");
  const root = document.documentElement;
  requireThat(
    root &&
      ["urlset", "sitemapindex"].includes(root.localName ?? "") &&
      root.namespaceURI === SITEMAP_NAMESPACE,
    "sitemap:root",
  );
  const elements = (node: Node) =>
    Array.from(node.childNodes).filter((child): child is Element => child.nodeType === 1);
  const namespace = SITEMAP_NAMESPACE;
  for (const entry of elements(root)) {
    requireThat(
      entry.namespaceURI === namespace &&
        entry.localName === (root.localName === "urlset" ? "url" : "sitemap"),
      "sitemap:entry",
    );
    const locations = elements(entry).filter(
      (child) => child.namespaceURI === namespace && child.localName === "loc",
    );
    const loc = locations[0];
    requireThat(locations.length === 1 && loc && elements(loc).length === 0, "sitemap:loc");
    try {
      requireThat(new URL(loc?.textContent ?? "").origin === origin, "sitemap:origin");
    } catch {
      throw new Error("sitemap:origin");
    }
  }
}

function assetFrom(body: string, origin: string, nonproduction: boolean, ua: string) {
  let asset: { path: string; mime: string } | undefined;
  const walk = (node: DefaultTreeAdapterMap["node"]) => {
    if (
      "tagName" in node &&
      (node.tagName === "script" || node.tagName === "link" || node.tagName === "meta")
    ) {
      const attrs = Object.fromEntries(node.attrs.map(({ name, value }) => [name, value]));
      if (
        node.tagName === "meta" &&
        ["robots", ua.toLowerCase()].includes(attrs.name?.toLowerCase() ?? "") &&
        !nonproduction
      )
        requireThat(!hasNoindex(attrs.content, ua), "html:public-noindex");
      const path =
        node.tagName === "script" ? attrs.src : attrs.rel === "stylesheet" ? attrs.href : undefined;
      if (path) {
        const url = new URL(path, origin);
        const isSameOriginAsset = url.origin === origin && !url.username && !url.password;
        if (isSameOriginAsset)
          asset ??= {
            path: url.pathname + url.search,
            mime: node.tagName === "script" ? "javascript" : "text/css",
          };
      }
    }
    if ("childNodes" in node) for (const child of node.childNodes) walk(child);
  };
  const document = parse(body);
  walk(document);
  requireThat(asset, "html:no-same-origin-asset");
  return asset as { path: string; mime: string };
}

/** UA labels are simulations; successful requests cannot establish real bot visits. */
export async function verifyDelivery(options: Options, transport: typeof fetch = fetch) {
  const host = hosts[options.kind];
  requireThat(host, "options:kind");
  const origin = new URL(options.origin).origin;
  requireThat(new URL(options.origin).href === `${origin}/`, "options:origin-only");
  const publicOrigin = new URL(options.publicOrigin ?? host.origin).origin;
  const nonproduction = options.environment === "nonproduction";
  requireThat(["production", "nonproduction"].includes(options.environment), "options:environment");
  const observations: Evidence[] = [];
  const read = async (
    path: string,
    method: string,
    ua: string,
    status: number,
    mime?: string,
    privateResponse = false,
    appStaticAsset = false,
  ) => {
    const url = new URL(path, origin).href;
    let response: Response;
    try {
      response = await transport(url, {
        method,
        redirect: "manual",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: {
          "User-Agent": `${ua} (matchwire policy simulation)`,
          ...(options.authorization ? { Authorization: options.authorization } : {}),
        },
      });
    } catch {
      throw new Error(`network:${method}:${path}`);
    }
    const observation = {
      url,
      method,
      ua,
      status: response.status,
      type: response.headers.get("content-type"),
      robots: response.headers.get("x-robots-tag"),
      cache: response.headers.get("cache-control"),
      location: response.headers.get("location"),
    };
    observations.push(observation);
    if (response.status === 401)
      throw new Error(`auth:401-only:${path}; authenticated content unverified`);
    requireThat(response.status === status, `http:status:${method}:${path}:${response.status}`);
    if (status === 302) {
      const destination = new URL(observation.location ?? "", origin);
      requireThat(
        destination.origin === origin && destination.pathname === "/signin",
        "http:redirect-target",
      );
    }
    if (mime) requireThat(observation.type?.toLowerCase().includes(mime), `http:mime:${path}`);
    const noindex = hasNoindex(observation.robots, ua);
    requireThat(
      (nonproduction && !appStaticAsset) || privateResponse ? noindex : !noindex,
      `indexing:${path}`,
    );
    if (privateResponse) requireThat(observation.cache?.includes("no-store"), `cache:${path}`);
    let text: string;
    try {
      text = await response.text();
    } catch {
      throw new Error(`network:body:${method}:${path}`);
    }
    if (method === "HEAD") requireThat(text.length === 0, `http:head-body:${path}`);
    return text;
  };
  // The host's own account of its deployed commit. A host without the
  // endpoint is not a failure; one that answers it must keep it private.
  const readCommit = async () => {
    const ua = tokens[0] as string;
    const url = new URL(HEALTH_PATH, origin).href;
    let response: Response;
    let text: string;
    try {
      response = await transport(url, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: {
          "User-Agent": `${ua} (matchwire policy simulation)`,
          ...(options.authorization ? { Authorization: options.authorization } : {}),
        },
      });
      text = await response.text();
    } catch {
      return undefined;
    }
    const type = response.headers.get("content-type");
    if (response.status !== 200 || !type?.toLowerCase().includes("application/json"))
      return undefined;
    const observation = {
      url,
      method: "GET",
      ua,
      status: response.status,
      type,
      robots: response.headers.get("x-robots-tag"),
      cache: response.headers.get("cache-control"),
      location: response.headers.get("location"),
    };
    observations.push(observation);
    requireThat(hasNoindex(observation.robots, ua), `indexing:${HEALTH_PATH}`);
    requireThat(observation.cache?.includes("no-store"), `cache:${HEALTH_PATH}`);
    try {
      const commit: unknown = (JSON.parse(text) as { commit?: unknown } | null)?.commit;
      return typeof commit === "string" && FULL_COMMIT.test(commit) ? commit : undefined;
    } catch {
      return undefined;
    }
  };
  const before = await readCommit();
  // Training/user-triggered tokens are interpreted offline, not impersonated here.
  for (const ua of tokens.slice(0, SEARCH_CRAWLER_TOKEN_COUNT)) {
    const robots = await read("/robots.txt", "GET", ua, 200, "text/plain", options.kind === "app");
    await read("/robots.txt", "HEAD", ua, 200, "text/plain", options.kind === "app");
    const html = await read(host.page, "GET", ua, 200, "text/html");
    await read(host.page, "HEAD", ua, 200, "text/html");
    const asset = assetFrom(html, origin, nonproduction, ua);
    checkRobots(robots, origin, new URL(host.sitemap, publicOrigin).href, [
      host.page,
      asset.path,
      "/signin",
      "/settings",
    ]);
    const xml = await read(host.sitemap, "GET", ua, 200, "xml");
    checkXml(xml, publicOrigin);
    await read(host.sitemap, "HEAD", ua, 200, "xml");
    for (const method of ["GET", "HEAD"]) {
      await read(asset.path, method, ua, 200, asset.mime, false, options.kind === "app");
      await read("/crawler-policy-missing", method, ua, 404, undefined, options.kind === "app");
      if (options.kind === "app") {
        await read("/signin", method, ua, 200, "text/html", true);
        await read("/settings", method, ua, 302, undefined, true);
      }
    }
  }
  const after = await readCommit();
  // Observations that straddle two deployments are evidence of neither.
  requireThat(
    before === undefined || after === undefined || before === after,
    `revision:changed-during-probe:${before}..${after}`,
  );
  const observed = before !== undefined && after !== undefined ? after : undefined;
  requireThat(
    observed === undefined || options.revision === undefined || options.revision === observed,
    `revision:mismatch:${options.revision}:${observed}`,
  );
  return {
    observedAt: new Date().toISOString(),
    kind: options.kind,
    origin,
    publicOrigin,
    environment: options.environment,
    revision: observed ?? options.revision ?? "unverified",
    revisionSource: observed ? "response" : options.revision ? "operator" : "none",
    evidence: "UA simulation; not verified bot visits or index inclusion",
    observations,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [kind, origin, environment, publicOrigin] = process.argv.slice(2);
  if (
    !kind ||
    !(kind in hosts) ||
    !origin ||
    !["production", "nonproduction"].includes(environment ?? "")
  ) {
    console.error(
      "usage: node scripts/verify-crawler-policy.ts <site|docs|app> <origin> <production|nonproduction> [public-origin]",
    );
    process.exitCode = 2;
  } else {
    try {
      console.log(
        JSON.stringify(
          await verifyDelivery({
            kind: kind as Kind,
            origin,
            environment: environment as Options["environment"],
            publicOrigin,
            authorization: process.env.CRAWLER_CHECK_AUTHORIZATION,
            // An empty value is no value: it must not read as an operator revision.
            revision: process.env.CRAWLER_CHECK_REVISION || undefined,
          }),
          null,
          2,
        ),
      );
    } catch (error) {
      console.error(error instanceof Error ? error.message : "verification failed");
      process.exitCode = 1;
    }
  }
}
