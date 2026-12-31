import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import {
  type IndexNowAnswer,
  INDEXNOW_STATUS_CASES,
} from "../packages/schema/src/boundary/indexnow.ts";
import {
  DEFAULT_PAUSE_MS,
  MAX_PAUSE_MS,
  type Pages,
  SERVER_ERROR_WAITS_MS,
  bareHttpsOrigin,
  confirms,
  diffPages,
  isAccepted,
  isDocsPageUrl,
  isMisconfigured,
  isPageVersion,
  isRetried,
  pauseUntil,
  readPageList,
} from "./docs-indexnow-rules.ts";

const ORIGIN = "https://docs.example";
const v = (digit: string) => digit.repeat(64);
const u = (path: string) => `${ORIGIN}${path}`;
const NOW = new Date("2000-01-01T00:00:00.000Z");
const later = (ms: number) => new Date(NOW.getTime() + ms);
const list = (pages: Record<string, unknown>, origin = ORIGIN) => ({ origin, pages });

test("an origin is usable only as a bare https origin in its own spelling", () => {
  assert.equal(bareHttpsOrigin(ORIGIN), ORIGIN);
  assert.equal(bareHttpsOrigin("https://docs.example:8443"), "https://docs.example:8443");
  for (const value of [
    "http://docs.example",
    "https://docs.example/",
    "https://docs.example/docs",
    "https://user@docs.example",
    "https://docs.example:443",
    "https://DOCS.example",
    "https://docs.example?x=1",
    "docs.example",
    "",
  ])
    assert.equal(bareHttpsOrigin(value), null, value);
});

// AC8
const ALLOWED = [
  "/docs",
  "/docs/getting-started",
  "/docs/connect/claude",
  "/docs/mcp/list_things",
  "/ja/docs",
  "/zh-Hans/docs/connect",
  "/zh-Hant/docs/person-webhooks",
];
const REFUSED = [
  "https://other.example/docs",
  "http://docs.example/docs",
  "https://user@docs.example/docs",
  "https://user:pass@docs.example/docs",
  "https://docs.example:8443/docs",
  "https://docs.example:443/docs",
  u("/docs?preview=1"),
  u("/docs?"),
  u("/docs#top"),
  u("/docs/"),
  u("/ja/docs/"),
  u("/"),
  ORIGIN,
  u("/schema/candidate-profile/1"),
  u("/api/health"),
  u("/api/docs"),
  u("/api/page-versions"),
  u("/sitemap.xml"),
  u("/indexnow-key.txt"),
  u("/docs/Getting-Started"),
  u("/docs/a.b"),
  u("/docs/a%20b"),
  u("/docs//a"),
  u("/docs/../api/health"),
  u("/english/docs"),
  u("/ja/zh/docs"),
  "/docs",
  "",
];

test("a page list is believed whole or not at all", () => {
  const good = Object.fromEntries(ALLOWED.map((path, index) => [u(path), v(String(index))]));
  assert.deepEqual(readPageList(list(good), ORIGIN), good);
  for (const url of REFUSED) {
    assert.equal(isDocsPageUrl(url, ORIGIN), false, url);
    assert.equal(readPageList(list({ ...good, [url]: v("a") }), ORIGIN), null, url);
    assert.equal(readPageList(list({ [url]: v("a") }), ORIGIN), null, url);
  }
  for (const version of [v("g"), v("A"), v("a").slice(1), `${v("a")}0`, "", 1, null, {}]) {
    assert.equal(isPageVersion(version), false);
    assert.equal(readPageList(list({ ...good, [u("/docs/x")]: version }), ORIGIN), null);
  }
  assert.equal(isPageVersion(v("0")), true);
  assert.equal(readPageList(list({}), ORIGIN), null, "an empty list");
  assert.equal(readPageList(list(good, "https://other.example"), ORIGIN), null);
  assert.equal(readPageList(list(good), "https://other.example"), null);
  assert.equal(readPageList({ pages: good }, ORIGIN), null);
  for (const body of [null, [], "text", 1, { origin: ORIGIN }, { origin: ORIGIN, pages: [] }])
    assert.equal(readPageList(body, ORIGIN), null, JSON.stringify(body));
});

test("every URL of a believed list is a docs page of the configured origin (property)", () => {
  const segment = fc.stringMatching(/^[a-z0-9_-]{1,8}$/);
  const stray = fc.oneof(
    fc.webUrl({ withQueryParameters: true, withFragments: true }),
    fc.string(),
    fc.constantFrom(...REFUSED),
  );
  const docsUrl = fc
    .tuple(fc.constantFrom("", "/ja", "/zh-Hans"), fc.array(segment, { maxLength: 3 }))
    .map(([locale, rest]) => u(`${locale}/docs${rest.map((part) => `/${part}`).join("")}`));
  fc.assert(
    fc.property(fc.array(fc.oneof(docsUrl, stray), { minLength: 1, maxLength: 6 }), (urls) => {
      const pages = readPageList(
        list(Object.fromEntries(urls.map((url) => [url, v("a")]))),
        ORIGIN,
      );
      if (pages === null) return;
      for (const url of Object.keys(pages)) {
        const parsed = new URL(url);
        assert.equal(parsed.origin, ORIGIN);
        assert.equal(url, `${ORIGIN}${parsed.pathname}`);
        assert.match(parsed.pathname, /^(\/[a-z]{2}(-[A-Za-z0-9]+)*)?\/docs(\/[a-z0-9_-]+)*$/);
      }
    }),
  );
});

// AC9
test("the difference is exactly what changed since the last accepted versions", () => {
  const recorded: Pages = { [u("/docs")]: v("1"), [u("/docs/a")]: v("2"), [u("/docs/b")]: v("3") };
  assert.deepEqual(diffPages(recorded, { ...recorded }), { updated: {}, removed: [] });
  assert.deepEqual(diffPages(recorded, { ...recorded, [u("/docs/c")]: v("4") }), {
    updated: { [u("/docs/c")]: v("4") },
    removed: [],
  });
  assert.deepEqual(diffPages(recorded, { ...recorded, [u("/docs/a")]: v("9") }), {
    updated: { [u("/docs/a")]: v("9") },
    removed: [],
  });
  assert.deepEqual(diffPages(recorded, { [u("/docs")]: v("1"), [u("/docs/a")]: v("2") }), {
    updated: {},
    removed: [u("/docs/b")],
  });
  // Two releases behind: /docs/a changed twice, /docs/c came and /docs/b left,
  // /docs/d came and left again. Each URL once, at the version served now.
  const now: Pages = { [u("/docs")]: v("1"), [u("/docs/c")]: v("5"), [u("/docs/a")]: v("8") };
  assert.deepEqual(diffPages(recorded, now), {
    updated: { [u("/docs/a")]: v("8"), [u("/docs/c")]: v("5") },
    removed: [u("/docs/b")],
  });
  assert.deepEqual(Object.keys(diffPages(recorded, now).updated), [u("/docs/a"), u("/docs/c")]);
  assert.deepEqual(diffPages({}, {}), { updated: {}, removed: [] });
});

// AC10
test("only the response that shows the announced state confirms a change", () => {
  const seen = (status: number | null, robots: string | null = null) => ({ status, robots });
  const table: ["updated" | "removed", ReturnType<typeof seen>, boolean][] = [
    ["updated", seen(200), true],
    ["updated", seen(200, "max-snippet:-1"), true],
    ["updated", seen(200, "noindex"), false],
    ["updated", seen(200, "NoIndex, nofollow"), false],
    ["updated", seen(200, "googlebot: noindex"), false],
    ["updated", seen(200, "none"), false],
    ["updated", seen(301), false],
    ["updated", seen(308), false],
    ["updated", seen(404), false],
    ["updated", seen(410), false],
    ["updated", seen(500), false],
    ["updated", seen(204), false],
    ["updated", seen(null), false],
    ["removed", seen(404), true],
    ["removed", seen(410), true],
    ["removed", seen(301), true],
    ["removed", seen(308), true],
    ["removed", seen(404, "noindex"), true],
    ["removed", seen(200), false],
    ["removed", seen(200, "noindex"), false],
    ["removed", seen(302), false],
    ["removed", seen(307), false],
    ["removed", seen(500), false],
    ["removed", seen(503), false],
    ["removed", seen(null), false],
  ];
  for (const [change, observation, expected] of table)
    assert.equal(confirms(change, observation), expected, JSON.stringify([change, observation]));
});

// AC11
test("an answer is accepted, tried again, paused or final, by its meaning alone", () => {
  const ANSWERS: Record<IndexNowAnswer, [boolean, boolean, boolean]> = {
    accepted: [true, false, false],
    accepted_key_pending: [true, false, false],
    server_error: [false, true, false],
    rate_limited: [false, false, false],
    rejected: [false, false, true],
    unauthorized: [false, false, true],
  };
  for (const [, answer] of INDEXNOW_STATUS_CASES) assert.ok(answer in ANSWERS, answer);
  for (const [answer, expected] of Object.entries(ANSWERS) as [IndexNowAnswer, boolean[]][])
    assert.deepEqual([isAccepted(answer), isRetried(answer), isMisconfigured(answer)], expected);
  // Three tries in all: the first, then one after each wait.
  assert.deepEqual(SERVER_ERROR_WAITS_MS, [5_000, 20_000]);
  assert.equal(DEFAULT_PAUSE_MS, 600_000);
  assert.equal(MAX_PAUSE_MS, 86_400_000);
});

test("a pause lasts as long as Retry-After says, ten minutes without one, a day at most", () => {
  const until = (header: string | null) => pauseUntil(header, NOW).getTime() - NOW.getTime();
  assert.equal(until("120"), 120_000);
  assert.equal(until(" 120 "), 120_000);
  assert.equal(until("0"), 0);
  assert.equal(until(later(90_000).toUTCString()), 90_000);
  assert.equal(until(later(-90_000).toUTCString()), 0, "a date already past");
  for (const header of [null, "", "soon", "-5", "1.5", "12abc"])
    assert.equal(until(header), DEFAULT_PAUSE_MS, String(header));
  assert.equal(until("86401"), MAX_PAUSE_MS);
  assert.equal(until("999999999999"), MAX_PAUSE_MS);
  assert.equal(until(later(3 * MAX_PAUSE_MS).toUTCString()), MAX_PAUSE_MS);
});
