import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { docsI18n, docsLocales } from "../lib/i18n.ts";
import { buildIdOf, nextOwnNamesOf } from "./spelled-names.mts";
import {
  type AnswerWithin,
  LOOPBACK_SERVER_ARGS,
  listeningOrigin,
  spawnTestServer,
} from "./test-server.mts";
import { unknownPaths, walkedShapes as walkedShapesUnder } from "./unknown-paths.mts";

/**
 * The real `server.mts` over the build, asked raw targets: a path the build
 * has no page for is answered with the one 404 the build made, whatever
 * shape it has — not rendered for the request, not named in the body, not
 * offered to a shared cache (docs/decisions/0258). What is held is the
 * answer, never the spelling of a Next setting, and the page shapes are the
 * ones found by walking `app/`, so a shape added later is asked too. The
 * names Next gave its own "not found" and failure pages are no unknown path:
 * asked for, they are refused before Next (docs/decisions/0259), and what is
 * held here is that nothing near them is a failure, or a 404 a shared cache
 * may keep. The header of a pages-router data prefetch, over which Next
 * answered `{}`, is not handed to Next (docs/decisions/0259), so an unknown
 * path is the same 404 with it; and a sweep of request headers Next reads,
 * which uses nothing of the server's own reading, holds that an unknown
 * path ends at a 404 no shared cache keeps under each of them, sent on at
 * most once for being asked as a page's data. One way of asking does
 * change the status, and is held as it is: a condition for reading that
 * matches the validator of the build's 404 — `If-None-Match` with `*` or
 * with that `ETag` — is answered 304 by Next, with no body and the 404's
 * refusal of storage. Next
 * compares the validator without looking at the status it settled on; when
 * a release stops, the tests that hold the 304 turn red and it comes out of
 * the documents. Not held: the two output streams
 * (`request-writes-nothing.test.mts`), memory.
 */

const DOCS_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const APP_DIR = join(DOCS_ROOT, "app");
const walkedShapes = () => walkedShapesUnder(APP_DIR);
/** In every name this run asks for, so an answer that carries its path can be told. */
const MARK = `unknownpath${randomBytes(6).toString("hex")}`;
/** No page shape has a third segment that is not under `docs`: the build's 404 as it is. */
const NO_SHAPE = `/${MARK}-none/y/z`;

type Answer = {
  status: number;
  cacheControl: string;
  location: string;
  /** The answer's `ETag`, or the empty string when it has none. */
  etag: string;
  body: Buffer;
};

let port = 0;
let output = "";
let stop: (() => Promise<void>) | undefined;
let answerWithin: AnswerWithin | undefined;
let built: Answer;

/** Request headers as they are sent: each name spelled as given, in this order. */
type Sent = readonly (readonly [name: string, value: string])[];

/** One request with the target exactly as given, and `headers` beside the ones Node adds. */
function ask(target: string, method = "GET", headers: Sent = []): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const options = {
      host: "127.0.0.1",
      port,
      path: target,
      method,
      headers: Object.fromEntries(headers),
    };
    assert.notEqual(answerWithin, undefined, "no started server");
    const sent = request(options, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.once("error", reject);
      response.once("end", () =>
        resolve({
          status: response.statusCode ?? 0,
          cacheControl: response.headers["cache-control"] ?? "",
          location: response.headers.location ?? "",
          etag: response.headers.etag ?? "",
          body: Buffer.concat(chunks),
        }),
      );
    });
    sent.once("error", reject);
    (answerWithin as AnswerWithin)(sent, method, target).end();
  });
}

/** `answer` is the build's one 404: its status, its bytes, and no claim to a shared cache. */
function isTheBuilt404(answer: Answer, label: string) {
  assert.equal(answer.status, 404, `${label}: status`);
  isNotOfferedToASharedCache(answer, label);
  assert.equal(answer.body.includes(MARK), false, `${label}: the body names the path`);
  assert.equal(answer.body.equals(built.body), true, `${label}: the body is not the build's 404`);
}

/** `answer` is `plain` in everything a reader or a cache is given. */
function isTheSameAnswer(answer: Answer, plain: Answer, label: string) {
  assert.equal(answer.status, plain.status, `${label}: status`);
  assert.equal(answer.cacheControl, plain.cacheControl, `${label}: Cache-Control`);
  assert.equal(answer.location, plain.location, `${label}: Location`);
  assert.equal(
    answer.body.equals(plain.body),
    true,
    `${label}: ${answer.body.length} bytes, ${plain.body.length} without the headers`,
  );
}

/** `targets` asked a few at a time, each through `one`. */
async function each<T>(targets: readonly T[], one: (target: T) => Promise<void>) {
  for (let at = 0; at < targets.length; at += 8)
    await Promise.all(targets.slice(at, at + 8).map(one));
}

/**
 * Where a reader who sends `headers` ends: a redirect on this host is
 * followed with the same headers. `end` is the answer that is no redirect,
 * or `null` when the reader is sent to a target it was already sent to —
 * followed further it would never end. `sentOn` holds every redirect met.
 */
async function endOf(
  target: string,
  headers: Sent,
  method = "GET",
): Promise<{ end: Answer | null; sentOn: Answer[] }> {
  const sentOn: Answer[] = [];
  const seen = new Set([target]);
  let answer = await ask(target, method, headers);
  // "Not changed" sends a reader nowhere: it is where the reader ends.
  while (answer.status >= 300 && answer.status < 400 && answer.status !== 304) {
    sentOn.push(answer);
    assert.equal(sentOn.length <= 8, true, `${target}: sent on eight times to new targets`);
    assert.equal(answer.location.startsWith("/"), true, `${target}: sent to ${answer.location}`);
    if (seen.has(answer.location)) return { end: null, sentOn };
    seen.add(answer.location);
    answer = await ask(answer.location, method, headers);
  }
  return { end: answer, sentOn };
}

/** The header of a pages-router data prefetch, in the spellings and values it is asked with here. */
const PREFETCH_HEADER_FORMS: readonly Sent[] = [
  [["x-middleware-prefetch", "1"]],
  [["X-Middleware-Prefetch", "1"]],
  [["X-MIDDLEWARE-PREFETCH", "1"]],
  [["x-middleware-prefetch", "0"]],
  [["x-middleware-prefetch", ""]],
];

/**
 * Request headers Next reads, alone and in the sets its own router sends:
 * the names its distribution spells for a request (its router's headers, the
 * ones it takes for its own between its processes, the ones a platform in
 * front of it sets) and the cookies of its draft mode. This is what the
 * sweep below looks at, not a rule: a header is here because Next has a
 * reading of it, whether or not that reading changes an answer. The two
 * conditions for reading (`If-None-Match`, `If-Modified-Since`) are not
 * here: they have a sweep of their own ({@link READ_CONDITIONS}), because
 * under them an unknown path does not always stay a 404.
 */
const NEXT_REQUEST_HEADERS: readonly Sent[] = [
  ...PREFETCH_HEADER_FORMS,
  [
    ["x-middleware-prefetch", "1"],
    ["x-nextjs-data", "1"],
  ],
  [
    ["x-middleware-prefetch", "1"],
    ["purpose", "prefetch"],
  ],
  [
    ["rsc", "1"],
    ["x-middleware-prefetch", "1"],
  ],
  [["rsc", "1"]],
  [["RSC", "1"]],
  [["rsc", "0"]],
  [
    ["rsc", "1"],
    ["next-router-prefetch", "1"],
  ],
  [
    ["rsc", "1"],
    ["next-router-prefetch", "1"],
    ["next-router-segment-prefetch", "/_tree"],
  ],
  [
    ["rsc", "1"],
    ["next-router-state-tree", "%5B%22%22%2C%7B%7D%5D"],
  ],
  [
    ["rsc", "1"],
    ["next-url", "/docs"],
  ],
  [
    ["rsc", "1"],
    ["next-router-prefetch", "1"],
    ["next-url", "/docs"],
  ],
  [
    ["rsc", "1"],
    ["next-hmr-refresh", "1"],
  ],
  [["next-router-prefetch", "1"]],
  [["next-router-segment-prefetch", "/_tree"]],
  [["next-router-state-tree", "%5B%22%22%2C%7B%7D%5D"]],
  [["next-url", "/docs"]],
  [["next-action", "40abababababababababababababababababababab"]],
  [["next-hmr-refresh", "1"]],
  [["next-instant-navigation-testing", "1"]],
  [["next-resume", "1"]],
  [["x-next-resume-state-length", "1"]],
  [["purpose", "prefetch"]],
  [["sec-purpose", "prefetch"]],
  [["x-nextjs-data", "1"]],
  [["x-matched-path", "/[lang]"]],
  [["x-matched-path", "/docs/faq"]],
  [["x-matched-path", "/_not-found"]],
  [["x-matched-path", "/404"]],
  [["x-matched-path", "/500"]],
  [["x-now-route-matches", "1"]],
  [["x-now-route-matches", "lang=ja"]],
  [
    ["x-matched-path", "/[lang]"],
    ["x-now-route-matches", "lang=ja"],
  ],
  [["x-nextjs-matched-path", "/docs/faq"]],
  [["x-nextjs-rewritten-path", "/docs/faq"]],
  [["x-nextjs-rewritten-query", "lang=ja"]],
  [["x-nextjs-rewrite", "/docs/faq"]],
  [["x-nextjs-redirect", "/docs/faq"]],
  [["x-nextjs-postponed", "1"]],
  [["x-nextjs-prerender", "1"]],
  [["x-nextjs-cache", "HIT"]],
  [["x-nextjs-stale-time", "300"]],
  [["x-nextjs-request-id", "1"]],
  [["x-nextjs-html-request-id", "1"]],
  [["x-nextjs-action-not-found", "1"]],
  [["x-nextjs-deployment-id", "1"]],
  [["x-action-revalidated", "1"]],
  [["x-deployment-id", "1"]],
  [["x-middleware-subrequest", "middleware:middleware:middleware:middleware:middleware"]],
  [["x-middleware-subrequest", "proxy:proxy:proxy:proxy:proxy"]],
  [["x-middleware-invoke", "1"]],
  [["x-middleware-rewrite", "/docs/faq"]],
  [["x-middleware-redirect", "/docs/faq"]],
  [["x-middleware-next", "1"]],
  [["x-middleware-skip", "1"]],
  [["x-middleware-override-headers", "rsc"]],
  [["x-middleware-request-rsc", "1"]],
  [["x-middleware-set-cookie", "a=b"]],
  [["x-middleware-refresh", "1"]],
  [["x-invoke-path", "/docs/faq"]],
  [["x-invoke-path", "/_error"]],
  [["x-invoke-status", "200"]],
  [["x-invoke-status", "500"]],
  [["x-invoke-error", "{}"]],
  [["x-invoke-output", "/docs/faq"]],
  [["x-invoke-query", "%7B%7D"]],
  [
    ["x-invoke-path", "/docs/faq"],
    ["x-invoke-status", "200"],
    ["x-invoke-output", "/docs/faq"],
  ],
  [["x-prerender-revalidate", "1"]],
  [["x-prerender-revalidate-if-generated", "1"]],
  [["x-next-cache-tags", "a"]],
  [["x-next-revalidated-tags", "a"]],
  [["x-next-revalidate-tag-token", "a"]],
  [["x-vercel-cache", "HIT"]],
  [["x-vercel-protection-bypass", "1"]],
  [["x-forwarded-host", "example.com"]],
  [["x-forwarded-proto", "https"]],
  [["x-forwarded-port", "443"]],
  [["x-forwarded-for", "192.0.2.1"]],
  [["cookie", "__prerender_bypass=1"]],
  [["cookie", "__next_preview_data=1"]],
  [["cookie", "__prerender_bypass=1; __next_preview_data=1"]],
];

const PAST = new Date(0).toUTCString();
const FUTURE = new Date(Date.now() + 24 * 60 * 60 * 1_000).toUTCString();
/** An `ETag` no answer has. */
const NO_ANSWERS_ETAG = '"zzz"';

/**
 * One way of asking under a condition for reading. `condition` is what is
 * sent for an answer whose `ETag` is `etag`; `beside` is sent with it and is
 * no condition, so the answer under `beside` alone is the one to compare
 * with. `matches` says whether the condition matches the validator of an
 * answer that has one: Next then answers 304 in place of the status it had
 * settled on, a 404 or a redirect included.
 */
interface ReadCondition {
  matches: boolean;
  condition: (etag: string) => Sent;
  beside?: Sent;
}

/**
 * The conditions for reading an unknown path is asked under, with what each
 * was measured to do written beside it. A condition matches when
 * `If-None-Match` is `*` or names the answer's `ETag` — weak, or one of a
 * list — and neither `If-Modified-Since` nor a request's
 * `Cache-Control: no-cache` comes with it: the build's 404 has no
 * `Last-Modified`, and Next reads `no-cache` as "do not answer 304". A
 * request for a page's data is answered with a 404 that has no `ETag`, so
 * nothing matches it.
 */
const READ_CONDITIONS: readonly ReadCondition[] = [
  { matches: true, condition: () => [["if-none-match", "*"]] },
  { matches: true, condition: () => [["If-None-Match", "*"]] },
  { matches: true, condition: () => [["IF-NONE-MATCH", "*"]] },
  { matches: true, condition: (etag) => [["If-None-Match", etag]] },
  { matches: true, condition: (etag) => [["If-None-Match", `W/${etag}`]] },
  { matches: true, condition: (etag) => [["If-None-Match", `"x", ${etag}`]] },
  { matches: false, condition: () => [["If-None-Match", NO_ANSWERS_ETAG]] },
  // The answer's `ETag` without its quotes names no version.
  { matches: false, condition: (etag) => [["If-None-Match", etag.replaceAll('"', "")]] },
  { matches: false, condition: () => [["If-Modified-Since", FUTURE]] },
  { matches: false, condition: () => [["If-Modified-Since", PAST]] },
  {
    matches: false,
    condition: () => [
      ["If-None-Match", "*"],
      ["If-Modified-Since", FUTURE],
    ],
  },
  {
    matches: false,
    condition: (etag) => [
      ["If-None-Match", etag],
      ["If-Modified-Since", FUTURE],
    ],
  },
  {
    matches: false,
    condition: () => [["If-None-Match", "*"]],
    beside: [["Cache-Control", "no-cache"]],
  },
  {
    matches: false,
    condition: (etag) => [["If-None-Match", etag]],
    beside: [["Cache-Control", "no-cache"]],
  },
  { matches: false, condition: () => [["If-None-Match", "*"]], beside: [["rsc", "1"]] },
  { matches: false, condition: (etag) => [["If-None-Match", etag]], beside: [["rsc", "1"]] },
];

/** What a condition is sent beside, once each: the answers to compare with. */
const BESIDES: readonly Sent[] = [
  ...new Map(
    READ_CONDITIONS.map(({ beside = [] }) => [JSON.stringify(beside), beside] as const),
  ).values(),
];

/**
 * `answer` is "not changed" for `plain`: 304 with no body, under the
 * `Cache-Control`, the `ETag` and the `Location` `plain` has.
 */
function isNotChangedFor(answer: Answer, plain: Answer, label: string) {
  assert.equal(answer.status, 304, `${label}: status`);
  assert.equal(answer.body.length, 0, `${label}: a body`);
  assert.equal(answer.cacheControl, plain.cacheControl, `${label}: Cache-Control`);
  assert.equal(answer.etag, plain.etag, `${label}: ETag`);
  assert.equal(answer.location, plain.location, `${label}: Location`);
}

/** The languages served under a prefix of their own: every one but the default. */
const PREFIXED_LANGUAGES = docsLocales.filter((locale) => locale !== docsI18n.defaultLanguage);

const sends = (headers: Sent, name: string, value?: string) =>
  headers.some(
    ([sent, as]) => sent.toLowerCase() === name && (value === undefined || as === value),
  );

/** Whether a set of headers asks for a page's data, as Next's router does. */
const asksForFlight = (headers: Sent) => sends(headers, "rsc");

/**
 * A path of the tool page's place, asked for its data with the router's
 * state or the address it was on beside it. The walk finds that place by no
 * shape of its own, so the sweep names it and counts that it was asked:
 * where two page routes match such a path, Next sends the request on
 * without end (docs/decisions/0258).
 */
const isAToolsPlaceAskedByARouter = (target: string, headers: Sent) =>
  /^(?:\/[^/]+)?\/docs\/mcp\/[^/]+$/.test(target) &&
  sends(headers, "rsc", "1") &&
  (sends(headers, "next-router-state-tree") || sends(headers, "next-url"));

/** A tool that has a page, by the name the build read. */
function aToolWithAPage(): string {
  const { tools } = JSON.parse(readFileSync(join(DOCS_ROOT, "mcp-tools.json"), "utf8")) as {
    tools: { name: string }[];
  };
  const name = tools[0]?.name;
  assert.notEqual(name, undefined);
  return name as string;
}

/** Neither a shared lifetime nor `public`, and an explicit refusal in their place. */
function isNotOfferedToASharedCache({ cacheControl }: Answer, label: string) {
  assert.doesNotMatch(cacheControl, /s-maxage|public/i, `${label}: Cache-Control`);
  assert.match(cacheControl, /\b(?:private|no-store)\b/i, `${label}: Cache-Control`);
}

describe("an unknown path is answered with the build's one 404", () => {
  before(async () => {
    const env: NodeJS.ProcessEnv = { ...process.env, NEXT_TELEMETRY_DISABLED: "1" };
    // A key would have the server answer some targets itself, before Next.
    delete env.MW_DOCS_INDEXNOW_KEY;
    const owned = spawnTestServer(
      process.execPath,
      ["--experimental-strip-types", join(DOCS_ROOT, "server.mts"), ...LOOPBACK_SERVER_ARGS],
      { cwd: DOCS_ROOT, env },
    );
    stop = owned.stop;
    answerWithin = owned.answerWithin;
    await owned.spawned;
    for (const stream of [owned.child.stdout, owned.child.stderr])
      stream?.on("data", (chunk: Buffer) => {
        output += String(chunk);
      });
    port = Number(new URL(await listeningOrigin(owned.child, () => output)).port);
    built = await ask(NO_SHAPE);
  });
  after(async () => {
    await stop?.();
  });

  test("a path of no page shape gets a 404 that names nothing and claims no shared cache", () => {
    assert.equal(built.status, 404);
    isNotOfferedToASharedCache(built, NO_SHAPE);
    assert.equal(built.body.includes(MARK), false);
    assert.notEqual(built.body.length, 0);
  });

  test("the walk finds every shape the build routes by a parameter", () => {
    const manifest = JSON.parse(
      readFileSync(join(DOCS_ROOT, ".next", "routes-manifest.json"), "utf8"),
    ) as { dynamicRoutes: { page: string }[] };
    const { pages, handlers } = walkedShapes();
    assert.deepEqual(
      [...pages, ...handlers].sort(),
      manifest.dynamicRoutes.map((route) => route.page).sort(),
    );
    assert.notEqual(pages.length, 0);
  });

  test("an unknown value in any parameter of any page shape", async () => {
    const targets = walkedShapes().pages.flatMap((shape, index) =>
      unknownPaths(shape, `${MARK}-page${index}`),
    );
    assert.equal(new Set(targets).size, targets.length);
    for (const target of targets) isTheBuilt404(await ask(target), target);
  });

  test("the default language's spellings and the root", async () => {
    for (const target of [
      // The default language is served without its prefix.
      `/docs/${MARK}-default`,
      `/docs/${MARK}-default/deeper`,
      `/docs/mcp/${MARK}_default_tool`,
      // Neither an unknown name nor an unsupported locale has a tool page.
      `/ja/docs/mcp/${MARK}_tool`,
      `/fr/docs/mcp/${aToolWithAPage()}`,
      `/${MARK}-root`,
      `/${MARK}-root.txt`,
    ])
      isTheBuilt404(await ask(target), target);
  });

  test("the flight spelling and HEAD", async () => {
    const flight = await ask(`/docs/${MARK}-flight.rsc`);
    assert.equal(flight.status, 404);
    isNotOfferedToASharedCache(flight, "flight");
    assert.equal(flight.body.includes(MARK), false);
    const head = await ask(`/docs/${MARK}-head`, "HEAD");
    assert.equal(head.status, 404);
    isNotOfferedToASharedCache(head, "HEAD");
    assert.equal(head.body.length, 0);
  });

  test("the same name again, and another name, get the same bytes", async () => {
    for (const prefix of ["/docs", "/ja/docs", ""]) {
      const first = await ask(`${prefix}/${MARK}-again`);
      const second = await ask(`${prefix}/${MARK}-again`);
      const other = await ask(`${prefix}/${MARK}-another`);
      for (const answer of [first, second, other]) isTheBuilt404(answer, `${prefix}/<name>`);
    }
  });

  test("a route handler's own 404 claims no shared lifetime and names nothing", async () => {
    const { handlers } = walkedShapes();
    // `/schema/[contract]/[major]`: a walk that finds none was misread.
    assert.notEqual(handlers.length, 0);
    for (const [index, shape] of handlers.entries())
      for (const target of unknownPaths(shape, `${MARK}-handler${index}`)) {
        const answer = await ask(target);
        assert.equal(answer.status, 404, target);
        assert.doesNotMatch(answer.cacheControl, /s-maxage|public|max-age=[1-9]/i, target);
        assert.equal(answer.body.includes(MARK), false, target);
      }
  });

  test("no path at or near a name Next added itself is a failure or a 404 a shared cache may keep", async () => {
    const own = nextOwnNamesOf(join(DOCS_ROOT, ".next"), APP_DIR);
    assert.notEqual(own.length, 0);
    const buildId = buildIdOf(join(DOCS_ROOT, ".next"));
    const near = (name: string) => [
      name,
      `${name}.rsc`,
      // Sent on by Next: followed below to where it ends.
      `${name}/`,
      `/${name}`,
      `/\\${name.slice(1)}`,
      `/en${name}`,
      `/en${name}.rsc`,
      `${name}.rsc/`,
      `/_next/data/${buildId}${name}/.json`,
      // No name at all.
      name.toUpperCase(),
      `${name}/x`,
      `${name}x`,
      `/ja${name}`,
      `/ja${name}.rsc`,
      `${name}.RSC`,
      `${name}.rsc.rsc`,
      `${name}.html`,
      `${name}.json`,
      `${name}%2Ersc`,
      `${name}.prefetch.rsc`,
      `${name}.segments/_tree.segment.rsc`,
      `${name}/page`,
      `/_next/data/${buildId}${name}.json.rsc`,
      `/_next/data/${buildId}${name}`,
    ];
    const targets = [...own.flatMap(near), "/_error", "/_app", "/_document", "/_error.rsc"];
    let refusedBeforeNext = 0;
    let sentOn = 0;
    for (const target of targets) {
      let at = target;
      let answer = await ask(at);
      // A redirect is followed on this host, to the answer a reader ends at.
      for (let hops = 0; answer.status >= 300 && answer.status < 400; hops += 1) {
        assert.equal(hops < 5, true, `${target}: sent on without end`);
        assert.equal(
          answer.location.startsWith("/"),
          true,
          `${target}: sent to ${answer.location}`,
        );
        sentOn += 1;
        at = answer.location;
        answer = await ask(at);
      }
      const label = at === target ? target : `${target} → ${at}`;
      assert.equal(answer.status < 500, true, `${label}: ${answer.status}`);
      assert.doesNotMatch(answer.cacheControl, /s-maxage|public/i, `${label}: Cache-Control`);
      if (answer.status === 404) isNotOfferedToASharedCache(answer, label);
      // The refusal before Next: no body, and so no page to keep.
      if (answer.status === 400) {
        assert.equal(answer.body.length, 0, label);
        refusedBeforeNext += 1;
      }
    }
    // Both kinds were met: the names themselves, and paths Next sends on.
    assert.equal(refusedBeforeNext >= own.length * 2, true, `${refusedBeforeNext} refused`);
    assert.equal(sentOn >= own.length, true, `${sentOn} sent on`);
  });

  test("the unknown paths of the report, asked with the header of a data prefetch, get what they get without it", async () => {
    const header: Sent = [["x-middleware-prefetch", "1"]];
    const targets = [
      `/${MARK}-report`,
      `/docs/${MARK}-report`,
      `/ja/docs/${MARK}-report`,
      `/${MARK}-report.txt`,
      `/schema/${MARK}-report/1`,
      `/${MARK}-report/y/z`,
    ];
    for (const target of targets) {
      const plain = await ask(target);
      assert.equal(plain.status, 404, target);
      isTheSameAnswer(await ask(target, "GET", header), plain, target);
      const head = await ask(target, "HEAD", header);
      assert.equal(head.status, 404, `HEAD ${target}`);
      assert.equal(head.body.length, 0, `HEAD ${target}`);
    }
  });

  test("no request header of Next's own in the sweep makes an unknown path anything but a 404 no shared cache keeps", async () => {
    const { pages, handlers } = walkedShapes();
    const targets = [
      ...[...pages, ...handlers].flatMap((shape, index) =>
        unknownPaths(shape, `${MARK}-sweep${index}`),
      ),
      // The default language's spellings, and paths of no shape.
      `/${MARK}-sweep`,
      `/${MARK}-sweep.txt`,
      `/docs/${MARK}-sweep`,
      `/docs/${MARK}-sweep/deeper`,
      `/docs/mcp/${MARK}_sweep`,
      `/ja/docs/mcp/${MARK}_sweep`,
      // A tool that has a page, in a language its page is not in.
      `/fr/docs/mcp/${aToolWithAPage()}`,
      `/${MARK}-sweep/y/z`,
      `/ja/${MARK}-sweep`,
      `/api/${MARK}-sweep`,
      `/_next/${MARK}-sweep`,
      // Sent on by Next before they are answered.
      `/en/${MARK}-sweep`,
      `/en/docs/${MARK}-sweep`,
      `/docs/${MARK}-sweep/`,
    ];
    assert.equal(new Set(targets).size, targets.length);
    const plain = new Map<string, Answer>();
    /** The targets every reader is sent on from, whatever the headers. */
    const sentOnForAnyReader = new Set<string>();
    let sentOnPlainly = 0;
    await each(targets, async (target) => {
      const { end, sentOn } = await endOf(target, []);
      assert.equal(end?.status, 404, target);
      // A path Next sends on first ends at the build's 404 like any other.
      if (sentOn.length > 0) {
        isTheBuilt404(end as Answer, `${target}, sent on`);
        sentOnForAnyReader.add(target);
      }
      sentOnPlainly += sentOn.length;
      plain.set(target, end as Answer);
    });
    let asked = 0;
    let sentOnTimes = 0;
    let comparedBytes = 0;
    let atAToolsPlace = 0;
    let sameSentOn = 0;
    let asData = 0;
    const asks = targets.flatMap((target) =>
      NEXT_REQUEST_HEADERS.map((headers) => ({ target, headers })),
    );
    await each(asks, async ({ target, headers }) => {
      const label = `${target} with ${JSON.stringify(headers)}`;
      const { end, sentOn } = await endOf(target, headers);
      asked += 1;
      sentOnTimes += sentOn.length;
      // A redirect names the path it sends to; what is held of it is its lifetime.
      for (const answer of sentOn)
        assert.doesNotMatch(answer.cacheControl, /s-maxage|public/i, `${label}: sent on`);
      // Where only these headers send a request on, it is once, to the same path, under Next's query.
      if (!sentOnForAnyReader.has(target)) {
        assert.equal(sentOn.length <= 1, true, `${label}: sent on ${sentOn.length} times`);
        for (const { location } of sentOn) {
          const to = new URL(location, "http://n");
          assert.equal(to.pathname, target, `${label}: sent to another path`);
          assert.equal(to.searchParams.has("_rsc"), true, `${label}: sent to ${location}`);
          assert.equal(asksForFlight(headers), true, `${label}: sent on`);
          sameSentOn += 1;
        }
      }
      if (end === null) assert.fail(`${label}: sent on without end`);
      if (isAToolsPlaceAskedByARouter(target, headers)) atAToolsPlace += 1;
      assert.equal(end.status, 404, `${label}: status`);
      assert.doesNotMatch(end.cacheControl, /s-maxage|public/i, `${label}: Cache-Control`);
      assert.equal(end.body.includes(MARK), false, `${label}: the body names the path`);
      // A request for a page's data gets a 404 that is not the page; any other gets the bytes
      // it gets plainly.
      if (sends(headers, "rsc", "1")) {
        assert.equal(end.body.equals(built.body), false, `${label}: the 404 page, not data`);
        asData += 1;
      }
      if (asksForFlight(headers)) return;
      isTheSameAnswer(end, plain.get(target) as Answer, label);
      comparedBytes += 1;
    });
    const flights = NEXT_REQUEST_HEADERS.filter(asksForFlight).length;
    assert.equal(NEXT_REQUEST_HEADERS.length >= 80, true, `${NEXT_REQUEST_HEADERS.length} sets`);
    assert.equal(asked, targets.length * NEXT_REQUEST_HEADERS.length);
    assert.equal(asked >= 1_600, true, `${asked} asked`);
    assert.equal(comparedBytes, targets.length * (NEXT_REQUEST_HEADERS.length - flights));
    // Next sends a request for a page's data on to the same path with a query
    // of its own: those are followed, beside the ones every reader is sent on by.
    const onlyThePlainOnes = sentOnPlainly * NEXT_REQUEST_HEADERS.length;
    assert.equal(sentOnPlainly >= 3, true, `${sentOnPlainly} sent on plainly`);
    assert.equal(
      sentOnTimes >= onlyThePlainOnes + flights * (pages.length + handlers.length),
      true,
      `${sentOnTimes} sent on, ${onlyThePlainOnes} of them for any reader`,
    );
    assert.equal(sameSentOn >= flights * (pages.length + handlers.length), true, `${sameSentOn}`);
    assert.equal(asData >= pages.length + handlers.length, true, `${asData} answered as data`);
    // A tool's place was asked as a router asks, with and without a language's prefix, and ended like the rest.
    assert.equal(atAToolsPlace >= 9, true, `${atAToolsPlace} at a tool's place`);
    process.stdout.write(
      `# header sweep: ${asked} asked, ${sentOnTimes} sent on, ${atAToolsPlace} at a tool's place\n`,
    );
  });

  test("what exists answers the same with that header as without it", async () => {
    const { tools } = JSON.parse(readFileSync(join(DOCS_ROOT, "mcp-tools.json"), "utf8")) as {
      tools: { name: string }[];
    };
    const tool = tools[0]?.name;
    assert.notEqual(tool, undefined);
    const buildId = buildIdOf(join(DOCS_ROOT, ".next"));
    const expected: [target: string, status: number][] = [
      ["/", 200],
      ["/docs", 200],
      ["/docs/faq", 200],
      ["/ja/docs/faq", 200],
      [`/docs/mcp/${tool}`, 200],
      ["/ja", 200],
      ["/ja/docs", 200],
      ["/en", 307],
      ["/robots.txt", 200],
      ["/sitemap.xml", 200],
      ["/icon.svg", 200],
      ["/api/page-versions", 200],
      [`/_next/static/${buildId}/_ssgManifest.js`, 200],
    ];
    for (const [target, status] of expected) {
      const plain = await ask(target);
      assert.equal(plain.status, status, target);
      for (const headers of PREFETCH_HEADER_FORMS) {
        const label = `${target} with ${JSON.stringify(headers)}`;
        isTheSameAnswer(await ask(target, "GET", headers), plain, label);
        const head = await ask(target, "HEAD", headers);
        assert.equal(head.status, status, `HEAD ${label}`);
        assert.equal(head.body.length, 0, `HEAD ${label}`);
      }
    }
  });

  test("what the server answers itself, before Next, is the same with that header", async () => {
    const asks: [status: number, method: string, target: string, more: Sent][] = [
      [200, "GET", "/api/health", []],
      [200, "HEAD", "/api/health", []],
      [404, "GET", "/indexnow-key.txt", []],
      [400, "GET", "/docs/%ZZ", []],
      [400, "GET", "/_not-found", []],
      [405, "OPTIONS", "/docs", []],
      [405, "TRACE", `/${MARK}-own`, []],
      [413, "GET", "/docs", [["transfer-encoding", "chunked"]]],
    ];
    for (const [status, method, target, more] of asks) {
      const plain = await ask(target, method, more);
      assert.equal(plain.status, status, `${method} ${target}`);
      for (const headers of PREFETCH_HEADER_FORMS)
        isTheSameAnswer(
          await ask(target, method, [...more, ...headers]),
          plain,
          `${method} ${target} with ${JSON.stringify(headers)}`,
        );
    }
  });

  /**
   * Held as it is. Next answers a path with no page 304 when a condition
   * for reading matches the validator of the build's 404: it compares the
   * validator when it sends a prebuilt page, whatever status it settled on.
   * The 304 has no body, names no path and refuses storage as the 404 does.
   * When Next stops, this turns red and the 304 comes out of the documents.
   */
  test("the unknown paths of the report, asked under a condition that matches the 404's validator, are 304 with no body", async () => {
    const targets = [
      `/${MARK}-condition`,
      `/docs/${MARK}-condition`,
      `/ja/docs/${MARK}-condition`,
      `/${MARK}-condition.txt`,
      `/${MARK}-condition/y/z`,
    ];
    for (const target of targets) {
      const plain = await ask(target);
      isTheBuilt404(plain, target);
      assert.notEqual(plain.etag, "", `${target}: the 404 has no ETag`);
      for (const method of ["GET", "HEAD"]) {
        for (const value of ["*", plain.etag]) {
          const label = `${method} ${target} If-None-Match: ${value}`;
          const answer = await ask(target, method, [["If-None-Match", value]]);
          isNotChangedFor(answer, plain, label);
          isNotOfferedToASharedCache(answer, label);
        }
        const other = await ask(target, method, [["If-None-Match", NO_ANSWERS_ETAG]]);
        const label = `${method} ${target} If-None-Match: ${NO_ANSWERS_ETAG}`;
        assert.equal(other.status, 404, label);
        assert.equal(other.cacheControl, plain.cacheControl, label);
        assert.equal(other.etag, plain.etag, label);
        assert.equal(
          other.body.equals(method === "GET" ? plain.body : Buffer.alloc(0)),
          true,
          label,
        );
      }
    }
    // A route handler's own 404 has no validator, and stays under any of them.
    const handler = `/schema/${MARK}-condition/1`;
    const plain = await ask(handler);
    assert.equal(plain.status, 404, handler);
    assert.equal(plain.etag, "", handler);
    for (const value of ["*", built.etag, NO_ANSWERS_ETAG])
      isTheSameAnswer(await ask(handler, "GET", [["If-None-Match", value]]), plain, handler);
  });

  test("under every condition for reading, an unknown path ends as it ends without it, or at that 304 when the condition matches the validator", async () => {
    const { pages, handlers } = walkedShapes();
    const targets = [
      ...[...pages, ...handlers].flatMap((shape, index) =>
        unknownPaths(shape, `${MARK}-read${index}`),
      ),
      // The default language's spellings, and paths of no shape.
      `/${MARK}-read`,
      `/${MARK}-read.txt`,
      `/docs/${MARK}-read`,
      `/docs/${MARK}-read/deeper`,
      `/docs/mcp/${MARK}_read`,
      `/ja/docs/mcp/${MARK}_read`,
      `/fr/docs/mcp/${aToolWithAPage()}`,
      `/${MARK}-read/y/z`,
      `/ja/${MARK}-read`,
      `/api/${MARK}-read`,
      `/_next/${MARK}-read`,
      // No file of the build's: a 404 of the file sender's, with no validator.
      `/_next/static/${MARK}-read.js`,
      // Sent on by Next before they are answered.
      `/en/${MARK}-read`,
      `/en/docs/${MARK}-read`,
      `/docs/${MARK}-read/`,
    ];
    assert.equal(new Set(targets).size, targets.length);
    const methods = ["GET", "HEAD"];
    /** Where each target ends under what a condition is sent beside, and no condition. */
    const ends = new Map<string, Answer>();
    const key = (method: string, target: string, beside: Sent) =>
      `${method} ${target} ${JSON.stringify(beside)}`;
    await each(
      targets.flatMap((target) =>
        methods.flatMap((method) => BESIDES.map((beside) => ({ target, method, beside }))),
      ),
      async ({ target, method, beside }) => {
        const { end } = await endOf(target, beside, method);
        assert.equal(end?.status, 404, key(method, target, beside));
        ends.set(key(method, target, beside), end as Answer);
      },
    );
    /** The targets whose 404, asked plainly, has a validator. */
    const withValidator = targets.filter((target) => ends.get(key("GET", target, []))?.etag !== "");
    let asked = 0;
    let notChanged = 0;
    let asWithout = 0;
    const asks = targets.flatMap((target) =>
      methods.flatMap((method) => READ_CONDITIONS.map((form) => ({ target, method, form }))),
    );
    await each(asks, async ({ target, method, form }) => {
      const beside = form.beside ?? [];
      const without = ends.get(key(method, target, beside)) as Answer;
      // The 404 a request for a page's data gets has no validator to match.
      if (asksForFlight(beside)) assert.equal(without.etag, "", key(method, target, beside));
      // The validator a reader could hold: the one the path's 404 has when asked plainly.
      const etag = (ends.get(key("GET", target, [])) as Answer).etag || NO_ANSWERS_ETAG;
      const headers: Sent = [...form.condition(etag), ...beside];
      const label = `${method} ${target} with ${JSON.stringify(headers)}`;
      const { end, sentOn } = await endOf(target, headers, method);
      asked += 1;
      for (const answer of sentOn)
        assert.doesNotMatch(answer.cacheControl, /s-maxage|public/i, `${label}: sent on`);
      assert.notEqual(end, null, `${label}: sent on without end`);
      const answer = end as Answer;
      assert.equal(answer.status === 304 || answer.status === 404, true, `${label}: status`);
      assert.doesNotMatch(answer.cacheControl, /s-maxage|public/i, `${label}: Cache-Control`);
      assert.equal(answer.body.includes(MARK), false, `${label}: the body names the path`);
      if (form.matches && without.etag !== "") {
        isNotChangedFor(answer, without, label);
        isNotOfferedToASharedCache(answer, label);
        notChanged += 1;
        return;
      }
      isTheSameAnswer(answer, without, label);
      assert.equal(answer.etag, without.etag, `${label}: ETag`);
      asWithout += 1;
    });
    const matching = READ_CONDITIONS.filter(({ matches }) => matches).length;
    assert.equal(READ_CONDITIONS.length >= 16 && matching >= 6, true, `${matching} match`);
    assert.equal(BESIDES.length, 3);
    // Both kinds of 404 were met: the build's, which has a validator, and one that has none.
    assert.equal(withValidator.length >= 15, true, `${withValidator.length} with a validator`);
    assert.equal(
      targets.length - withValidator.length >= 3,
      true,
      `${targets.length - withValidator.length} without a validator`,
    );
    assert.equal(asked, targets.length * methods.length * READ_CONDITIONS.length);
    // Exactly the matching conditions over the 404s that have a validator: the 304 is not idle.
    assert.equal(notChanged, withValidator.length * methods.length * matching);
    assert.equal(notChanged >= 180, true, `${notChanged} answered 304`);
    assert.equal(asWithout, asked - notChanged);
    assert.equal(asWithout >= 400, true, `${asWithout} answered as without the condition`);
    process.stdout.write(
      `# read conditions: ${asked} asked, ${notChanged} answered 304, ${asWithout} as without\n`,
    );
  });

  test("each localized home is 304 under a condition that matches its validator", async () => {
    assert.notEqual(PREFIXED_LANGUAGES.length, 0);
    for (const language of PREFIXED_LANGUAGES) {
      const target = `/${language}`;
      const plain = await ask(target);
      assert.equal(plain.status, 200, target);
      assert.equal(plain.location, "", target);
      assert.notEqual(plain.etag, "", `${target}: the page has no ETag`);
      for (const method of ["GET", "HEAD"]) {
        for (const value of ["*", plain.etag, `W/${plain.etag}`, `"x", ${plain.etag}`])
          isNotChangedFor(
            await ask(target, method, [["If-None-Match", value]]),
            plain,
            `${method} ${target} If-None-Match: ${value}`,
          );
        const other = await ask(target, method, [["If-None-Match", NO_ANSWERS_ETAG]]);
        const label = `${method} ${target} If-None-Match: ${NO_ANSWERS_ETAG}`;
        assert.equal(other.status, 200, label);
        assert.equal(other.location, plain.location, label);
        assert.equal(other.cacheControl, plain.cacheControl, label);
        assert.equal(other.etag, plain.etag, label);
      }
    }
  });

  test("what exists is 304 under a condition that matches its validator, and whole under any other", async () => {
    const { tools } = JSON.parse(readFileSync(join(DOCS_ROOT, "mcp-tools.json"), "utf8")) as {
      tools: { name: string }[];
    };
    const tool = tools[0]?.name;
    assert.notEqual(tool, undefined);
    for (const target of [
      "/",
      "/docs",
      "/docs/faq",
      "/ja",
      "/ja/docs",
      "/ja/docs/faq",
      `/docs/mcp/${tool}`,
    ]) {
      const plain = await ask(target);
      assert.equal(plain.status, 200, target);
      assert.notEqual(plain.etag, "", `${target}: the page has no ETag`);
      assert.notEqual(plain.etag, built.etag, `${target}: the 404's ETag`);
      for (const value of ["*", plain.etag])
        isNotChangedFor(
          await ask(target, "GET", [["If-None-Match", value]]),
          plain,
          `${target} If-None-Match: ${value}`,
        );
      // The validator of the 404 is not the page's: a reader who holds it gets the page.
      for (const value of [NO_ANSWERS_ETAG, built.etag])
        isTheSameAnswer(
          await ask(target, "GET", [["If-None-Match", value]]),
          plain,
          `${target} If-None-Match: ${value}`,
        );
    }
    // Answers with no validator: nothing matches, `*` included.
    for (const target of ["/robots.txt", "/sitemap.xml", "/icon.svg", "/api/page-versions"]) {
      const plain = await ask(target);
      assert.equal(plain.status, 200, target);
      assert.equal(plain.etag, "", `${target}: an ETag`);
      isTheSameAnswer(await ask(target, "GET", [["If-None-Match", "*"]]), plain, target);
    }
  });

  test("what the server answers itself, before Next, is the same under a condition for reading", async () => {
    const asks: [status: number, method: string, target: string, more: Sent][] = [
      [200, "GET", "/api/health", []],
      [404, "GET", "/indexnow-key.txt", []],
      [400, "GET", "/docs/%ZZ", []],
      [400, "GET", "/_not-found", []],
      [405, "OPTIONS", "/docs", []],
      [413, "GET", "/docs", [["transfer-encoding", "chunked"]]],
    ];
    for (const [status, method, target, more] of asks) {
      const plain = await ask(target, method, more);
      assert.equal(plain.status, status, `${method} ${target}`);
      isTheSameAnswer(
        await ask(target, method, [...more, ["If-None-Match", "*"]]),
        plain,
        `${method} ${target} If-None-Match: *`,
      );
    }
  });

  test("pages that exist are not the 404's bytes", async () => {
    const { tools } = JSON.parse(readFileSync(join(DOCS_ROOT, "mcp-tools.json"), "utf8")) as {
      tools: { name: string }[];
    };
    const tool = tools[0]?.name;
    assert.notEqual(tool, undefined);
    for (const target of [
      "/",
      "/docs",
      "/docs/faq",
      "/ja",
      "/ja/docs",
      "/ja/docs/faq",
      `/docs/mcp/${tool}`,
    ])
      assert.equal((await ask(target)).body.equals(built.body), false, `${target} is the 404`);
  });
});
