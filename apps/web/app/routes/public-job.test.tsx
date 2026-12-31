import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  JOB_POSTING_VERSION,
  jobPostingSchema,
  type PublicJobPublication,
  publicJobPostingView,
  toGoogleJobPosting,
} from "@matchwire/schema";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub, Meta } from "react-router";
import { describe, expect, it } from "vitest";
import { thrownRouteError } from "../components/shell/route-error-test-fixture";
import { jaTestInstance } from "../i18n/test-instance";
import { publicJobUrl } from "../job-external-publication.server";
import { publicJobPage, publicJobSummary } from "../public-job.server";
import {
  PAIR_COLUMNS_CLASSES,
  PAIR_LIST_CLASSES,
  PAIR_LIST_CONTAINER_CLASSES,
  PAIR_ROW_CLASSES,
  PAIR_TERM_CLASSES,
  PAIR_VALUE_CLASSES,
} from "../components/ui/pair-list";
import { classesByTestId } from "../testing/tag-classes";
import type { Route } from "./+types/public-job";
import PublicJobPage, {
  ErrorBoundary,
  handle,
  headers,
  meta,
  PUBLIC_JOB_DATE_TIME_ZONE,
  type PublicJobStatedBody,
} from "./public-job";

/**
 * The anonymous public page draws ONE model twice — the body through the
 * shared component, the head through the Google projection — and this suite
 * pins that the two agree by identity (AC10), that the head is exactly one
 * canonical / og:title / og:description / description / JSON-LD (AC9), that
 * a `</script>` in the body round-trips through the escaped JSON-LD (AC6),
 * that the CTA is built from the verified id (AC12), and that the 404 face
 * carries no title, name, contact or reason (AC11).
 */

const JOB_ID = "00000000-0000-4000-8000-000000000101";
const ORIGIN = "https://app.matchwire.example";

const POSTING = jobPostingSchema.parse({
  schemaVersion: JOB_POSTING_VERSION,
  title: "Product Engineer",
  description:
    "Help grow an AI-native **talent marketplace**.\n### Responsibilities\n- Design\n- Operations",
  occupations: [{ id: "00000000-0000-4000-8000-00000000a001", name: "Software Engineer" }],
  hiringOrganization: {
    name: "VRT Ltd.",
    address: "10F Marunouchi Building, 1-1-1 Marunouchi, Chiyoda, Tokyo",
  },
  contact: { email: "careers@example.com", phone: "03-1234-5678" },
  employmentType: "FULL_TIME",
  jobLocations: ["JP-13", "JP-27"],
  remote: "hybrid",
  baseSalary: { currency: "JPY", min: 8_000_000, max: 14_000_000, unit: "YEAR" },
  skillRequirements: [{ name: "TypeScript", necessity: "required" }],
  materialRequirements: [{ kind: "resume", stage: "match", necessity: "required" }],
  laborConditions: { placeOfWork: "Head office, 1-1-1 Marunouchi, Chiyoda, Tokyo" },
});

function modelOf(posting = POSTING): PublicJobPublication {
  return {
    jobId: JOB_ID,
    view: publicJobPostingView(posting),
    originalPublishedAt: "2026-08-31T15:00:00.000Z",
    validThrough: "2027-03-31T14:59:59.999Z",
    postingUpdatedAt: "2026-09-10T03:00:00.000Z",
  };
}

/** SSR of the route the way the framework composes it: `<Meta />` from `meta`, then the page over the body. */
function renderRoute(body: ReturnType<typeof publicJobPage>): string {
  const Stub = createRoutesStub([
    {
      id: "routes/public-job",
      path: "/public/jobs/:jobId",
      handle,
      meta: meta as never,
      Component: () => (
        <>
          <Meta />
          <PublicJobPage
            {...({
              loaderData: body,
              actionData: undefined,
              params: { jobId: JOB_ID },
            } as unknown as Route.ComponentProps)}
          />
        </>
      ),
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub
        initialEntries={[`/public/jobs/${JOB_ID}`]}
        hydrationData={{ loaderData: { "routes/public-job": body } }}
      />
    </I18nextProvider>,
  );
}

describe("publicJobPage — the loader's body", () => {
  it("is the model, the canonical from publicJobUrl, the CTA from the verified id, and a head projected from the same model", () => {
    const model = modelOf();
    const body = publicJobPage(model, { origin: ORIGIN });
    expect(Object.keys(body).sort()).toEqual(["canonicalUrl", "ctaHref", "head", "model"]);
    expect(body.model).toBe(model);
    expect(body.canonicalUrl).toBe(publicJobUrl(ORIGIN, JOB_ID));
    expect(body.canonicalUrl).toBe(`${ORIGIN}/public/jobs/${JOB_ID}`);
    expect(body.ctaHref).toBe(`/signin?returnTo=${encodeURIComponent(`/search/${JOB_ID}`)}`);
    expect(body.head.title).toBe("Product Engineer — VRT Ltd. — matchwire");
    expect(body.head.description).toBe("Help grow an AI-native talent marketplace.");
    expect(body.head.jsonLd).toEqual(toGoogleJobPosting(model, { url: body.canonicalUrl }));
    expect(body.head.jsonLd?.url).toBe(body.canonicalUrl);
  });

  it("carries a null JSON-LD when the model cannot carry a rich result (world remote) — the page is plain HTML", () => {
    const remote = jobPostingSchema.parse({
      ...POSTING,
      jobLocations: undefined,
      remote: "full",
      applicantLocation: { type: "anywhere" },
    });
    const body = publicJobPage(modelOf(remote), { origin: ORIGIN });
    expect(body.head.jsonLd).toBeNull();
    const tags = meta({ loaderData: body } as unknown as Route.MetaArgs);
    expect(tags.some((tag) => "script:ld+json" in tag)).toBe(false);
    expect(tags.filter((tag) => "tagName" in tag && tag.rel === "canonical")).toHaveLength(1);
  });

  it("publicJobSummary: the first block as plain text, emphasis marks removed, cut at 160 code points", () => {
    expect(publicJobSummary("### Heading\nBody")).toBe("Heading");
    expect(publicJobSummary("- **One**\n- Two\n\nBody")).toBe("One Two");
    expect(publicJobSummary("")).toBe("");
    const long = "€".repeat(200);
    const summary = publicJobSummary(long);
    expect(Array.from(summary)).toHaveLength(160);
    expect(summary.endsWith("…")).toBe(true);
  });

  it("neither the route module nor its server half imports a session module — the page reads no session (AC13, the structural half; the e2e's byte-identical candidate fetch is the behavioral half)", () => {
    // vitest's root is the package, so the two modules resolve from the cwd.
    for (const file of ["app/routes/public-job.tsx", "app/public-job.server.ts"].map((path) =>
      resolve(process.cwd(), path),
    )) {
      const source = readFileSync(file, "utf8");
      expect(source, file).not.toMatch(/session\.server|org\.server|auth\/staff|auth\/candidate/);
      expect(source, file).not.toMatch(
        /getCandidateSession|getStaffSession|requireCandidateSession|requireStaffSession|requireFullStaff|requireOrgAdmin/,
      );
    }
  });

  it("the route declares no cache, owns the social card, and its 404 meta is the bare title", () => {
    const headersArgs = (loaderHeaders: Headers) =>
      ({
        loaderHeaders,
        parentHeaders: new Headers(),
        actionHeaders: new Headers(),
      }) as Route.HeadersArgs;
    expect(headers(headersArgs(new Headers()))).toEqual({ "Cache-Control": "no-store" });
    // The paused arm's loader header rides through; nothing else does.
    expect(
      headers(headersArgs(new Headers({ "X-Robots-Tag": "noindex", "X-Other": "no" }))),
    ).toEqual({ "Cache-Control": "no-store", "X-Robots-Tag": "noindex" });
    expect(handle).toEqual({ ownsSocialMeta: true });
    expect(meta({ loaderData: undefined } as unknown as Route.MetaArgs)).toEqual([
      { title: "404 | matchwire" },
    ]);
  });
});

describe("the head (AC9 / AC6)", () => {
  it("emits exactly one canonical, og:title, og:description, description and JSON-LD, all from the body", () => {
    const body = publicJobPage(modelOf(), { origin: ORIGIN });
    const markup = renderRoute(body);
    expect(markup.match(/rel="canonical"/g)).toHaveLength(1);
    expect(markup).toContain(`<link rel="canonical" href="${body.canonicalUrl}"/>`);
    expect(body.canonicalUrl).not.toContain("locale=");
    expect(markup.match(/property="og:title"/g)).toHaveLength(1);
    // og:title is the job's title (the card's headline); the document title adds the employer and the brand.
    expect(markup).toContain('<meta property="og:title" content="Product Engineer"/>');
    expect(markup).toContain("<title>Product Engineer — VRT Ltd. — matchwire</title>");
    expect(markup.match(/property="og:description"/g)).toHaveLength(1);
    expect(markup.match(/name="description"/g)).toHaveLength(1);
    expect(markup).toContain(`<meta property="og:url" content="${body.canonicalUrl}"/>`);
    expect(markup.match(/<script type="application\/ld\+json">/g)).toHaveLength(1);
  });

  it("a </script> in the body round-trips: the escaped JSON-LD parses back to the projection and closes no script", () => {
    const scripted = jobPostingSchema.parse({
      ...POSTING,
      description: "Body</script><script>alert(1)</script>\n- One",
    });
    const body = publicJobPage(modelOf(scripted), { origin: ORIGIN });
    const markup = renderRoute(body);
    const match = markup.match(/<script type="application\/ld\+json">(.*?)<\/script>/s);
    expect(match).not.toBeNull();
    const raw = (match as RegExpMatchArray)[1] as string;
    // The description's own `</script>` never appears raw inside the tag.
    expect(raw).not.toContain("</script>");
    expect(raw).not.toContain("<script");
    expect(JSON.parse(raw)).toEqual(body.head.jsonLd);
    expect(markup.match(/<script type="application\/ld\+json">/g)).toHaveLength(1);
  });
});

function expectNoTableOfContents(markup: string) {
  expect(markup.match(/<nav\b/g)).toBeNull();
  expect(markup).not.toContain('data-testid="public-job-read-nav"');
  expect(markup).not.toContain('aria-label="求人の内容"');
  expect(markup).not.toContain('href="#work"');
  expect(markup).not.toContain('href="#conditions"');
  expect(markup).not.toContain('role="navigation"');
  expect(markup).not.toMatch(/href="[^"]*#(work|conditions)"/);
}

describe("the page (AC8 / AC10 / AC12)", () => {
  const body = publicJobPage(modelOf(), { origin: ORIGIN });
  const markup = renderRoute(body);

  it("draws the chrome, the h1, the name, the body, the conditions with address and contact, the three dates, the rail and the footer", () => {
    expect(markup).toContain('data-testid="public-chrome"');
    expect(markup).toContain('data-testid="public-job-title">Product Engineer</h1>');
    expect(markup).toContain('data-testid="public-job-organization">VRT Ltd.</p>');
    expect(markup).toContain("<strong>talent marketplace</strong>.");
    expect(markup).toContain('id="work"');
    expect(markup).toContain('id="conditions"');
    expect(markup).toContain(
      'data-testid="public-job-condition-employer_address">10F Marunouchi Building, 1-1-1 Marunouchi, Chiyoda, Tokyo</dd>',
    );
    expect(markup).toContain("careers@example.com");
    expect(markup).toContain("必須: TypeScript");
    // The three stated dates as Japanese calendar days (Asia/Tokyo, AC8 “publication date, update date and listing validity”).
    expect(PUBLIC_JOB_DATE_TIME_ZONE).toBe("Asia/Tokyo");
    expect(markup).toContain('data-testid="public-job-original-published-at">2026年9月1日</dd>');
    expect(markup).toContain('data-testid="public-job-posting-updated-at">2026年9月10日</dd>');
    expect(markup).toContain('data-testid="public-job-valid-through">2027年3月31日</dd>');
    expect(markup).toContain("掲載日");
    expect(markup).toContain("更新日");
    expect(markup).toContain("募集期限");
    // No table of contents on the rail — the public face follows the candidate posting: no <nav> at all.
    expectNoTableOfContents(markup);
    expect(markup).toContain(
      'data-testid="public-job-footer">このページの情報は募集企業が掲載しています。</footer>',
    );
    expect(markup).toContain("この仕事を、次の一歩に。");
    expect(markup).toContain("候補者の利用は無料です。");
  });

  it("every hand is registration: the rail CTA, the mobile band, the existing-account link and the chrome door all carry the verified returnTo", () => {
    const href = `href="${body.ctaHref.replace(/&/g, "&amp;")}"`;
    for (const testId of [
      "public-job-cta",
      "public-job-cta-mobile",
      "public-job-signin",
      "public-chrome-signin",
    ]) {
      const tag = markup.match(new RegExp(`<a [^>]*data-testid="${testId}"[^>]*>`))?.[0];
      expect(tag, testId).toBeDefined();
      expect(tag, testId).toContain(href);
    }
    expect(markup).toContain("この求人を検討する");
    // A raw anchor never wears a solid face: the primaries are ButtonLink (bg-wire-solid).
    expect(markup.match(/bg-wire-solid/g)?.length).toBe(2);
    // No market hand, no interest state, no amber.
    expect(markup).not.toContain("興味あり");
    expect(markup).not.toContain("保存");
    expect(markup).not.toContain("両想い");
    expect(markup).not.toContain("amber");
    // The non-public keys have no prop to arrive in.
    expect(markup).not.toContain("Software Engineer");
    expect(markup).not.toContain("resume");
  });

  it("HTML and JSON-LD state the same wage, locations, employment type and contact from the one model (AC10)", () => {
    const jsonLd = body.head.jsonLd;
    expect(jsonLd).not.toBeNull();
    const document = jsonLd as NonNullable<typeof jsonLd>;
    // Wage: the chip prints a range of JPY 8–14 million (the same min/max the markup carries).
    expect(document.baseSalary?.value).toEqual({
      "@type": "QuantitativeValue",
      minValue: 8_000_000,
      maxValue: 14_000_000,
      unitText: "YEAR",
    });
    expect(markup).toContain("800万");
    expect(markup).toContain("1,400万");
    // Locations: both regions in the chip, both Places in the markup.
    expect(document.jobLocation?.map((place) => place.address.addressRegion)).toEqual([
      "JP-13",
      "JP-27",
    ]);
    expect(markup).toContain("東京都");
    expect(markup).toContain("大阪府");
    expect(document.employmentType).toBe("FULL_TIME");
    expect(markup).toContain("正社員");
    expect(document.applicationContact).toEqual({
      "@type": "ContactPoint",
      email: "careers@example.com",
      telephone: "03-1234-5678",
    });
    expect(markup).toContain("03-1234-5678");
    // The identity: the page's title/name and the markup's are the same strings.
    expect(document.title).toBe(body.model.view.title);
    expect(document.hiringOrganization.name).toBe(body.model.view.hiringOrganization.name);
    expect(document.identifier.value).toBe(JOB_ID);
  });
});

function expectBrowseHand(browse: string | undefined, markup: string) {
  expect(browse).toBeDefined();
  expect(browse).toContain('href="/public/jobs"');
  expect(browse).toContain("bg-wire-solid");
  expect(markup).toContain(">求人を探す</a>");
}

describe("the pair lists keep every word in its box", () => {
  const markup = renderRoute(publicJobPage(modelOf(), { origin: ORIGIN }));

  it("the fourteen conditions are the shared pair list — the part the editor preview's twelve wear", () => {
    const card = markup.slice(markup.indexOf('data-testid="public-job-conditions"'));
    const list = card.slice(0, card.indexOf("</dl>"));
    expect(list).toContain(
      `<div class="${PAIR_LIST_CONTAINER_CLASSES}"><dl class="${PAIR_LIST_CLASSES}">`,
    );
    expect(list.split(`<div class="${PAIR_ROW_CLASSES}">`).length - 1).toBe(14);
    expect(list.split(`<dt class="${PAIR_TERM_CLASSES}">`).length - 1).toBe(14);
    const values = list.match(/<dd class="[^"]*" data-testid="public-job-condition-\w+"/g) ?? [];
    expect(values).toHaveLength(14);
    for (const value of values) expect(value).toContain(`class="${PAIR_VALUE_CLASSES} text-fg`);
  });

  it("the rail's three dates stay two columns, the heading's column never narrower than its longest word", () => {
    const classes = classesByTestId(markup, "public-job-validity");
    expect(classes).toEqual(expect.arrayContaining(["grid", "gap-x-4", PAIR_COLUMNS_CLASSES]));
    expect(classes).not.toContain("grid-cols-3");
    expect(classes).not.toContain("grid-cols-1");
    const rail = markup.slice(markup.indexOf('data-testid="public-job-validity"'));
    const dates = rail.slice(0, rail.indexOf("</dl>"));
    expect(dates.split('<dt class="col-span-1 ').length - 1).toBe(3);
    expect(dates.split('<dd class="col-span-2 ').length - 1).toBe(3);
  });
});

describe("the 404 face (AC11)", () => {
  it("draws the public chrome and the mock's copy — no title, name, contact, reason, canonical, JSON-LD or face", async () => {
    const error = await thrownRouteError(null, { status: 404 });
    const Stub = createRoutesStub([
      {
        path: "/public/jobs/:jobId",
        Component: () => <ErrorBoundary {...({ error } as unknown as Route.ErrorBoundaryProps)} />,
      },
    ]);
    const markup = renderToStaticMarkup(
      <I18nextProvider i18n={jaTestInstance()}>
        <Stub initialEntries={[`/public/jobs/${JOB_ID}`]} />
      </I18nextProvider>,
    );
    expect(markup).toContain('data-testid="public-chrome"');
    expect(markup).toContain('data-testid="public-job-not-found"');
    expect(markup).toContain("このページは見つかりませんでした");
    expect(markup).toContain("URLをご確認ください。ページが移動または削除された可能性があります。");
    // The chrome's door has no returnTo: no job was verified.
    expect(markup).toContain('data-testid="public-chrome-signin" href="/signin"');
    // The one hand (D-083): “Find jobs” → the anonymous index, a solid ButtonLink.
    const browse = markup.match(/<a [^>]*data-testid="public-job-not-found-browse"[^>]*>/)?.[0];
    expectBrowseHand(browse, markup);
    expect(markup).not.toContain("ほかの求人を探す");
    for (const absent of [
      "Product Engineer",
      "VRT Ltd.",
      "careers@example.com",
      JOB_ID,
      "canonical",
      "ld+json",
      "期限",
      "取り消",
      "募集",
      "data-face=",
    ]) {
      expect(markup, absent).not.toContain(absent);
    }
  });

  it("anything that is not a 404 falls to the shared route-error content — a 5xx as the load failure with its reload hand, its body never read", async () => {
    const error = await thrownRouteError("server error", { status: 500 });
    const Stub = createRoutesStub([
      {
        path: "/public/jobs/:jobId",
        Component: () => <ErrorBoundary {...({ error } as unknown as Route.ErrorBoundaryProps)} />,
      },
    ]);
    const markup = renderToStaticMarkup(
      <I18nextProvider i18n={jaTestInstance()}>
        <Stub initialEntries={[`/public/jobs/${JOB_ID}`]} />
      </I18nextProvider>,
    );
    expect(markup).not.toContain('data-testid="public-job-not-found"');
    expect(markup).toContain(
      "ページを読み込めませんでした。通信を確認して、もう一度お試しください。",
    );
    expect(markup).toContain(`href="/public/jobs/${JOB_ID}"`);
    expect(markup).toContain("もう一度読み込む");
    expect(markup).not.toContain("server error");
  });
});

describe("the stated faces (closed 410 / paused 200 noindex)", () => {
  const stated = (face: "closed" | "paused"): PublicJobStatedBody => ({
    face,
    title: "Product Engineer",
    organizationName: "VRT Ltd.",
    documentTitle:
      face === "closed"
        ? "この求人の募集は終了しました | matchwire"
        : "この求人は現在、募集を停止しています | matchwire",
  });

  /** Every hand and head element the public model's page carries and the faces must not. */
  const ABSENT = [
    "careers@example.com",
    "canonical",
    "ld+json",
    "og:title",
    "ほかの求人を探す",
    "この求人を検討する",
    "verb-interested",
    "public-job-cta",
    "public-job-rail",
    "期限",
    "掲載日",
    JOB_ID,
  ];

  function expectFace(markup: string, face: "closed" | "paused") {
    expect(markup).toContain('data-testid="public-chrome"');
    expect(markup).toContain(`data-testid="public-job-${face}"`);
    expect(markup).toContain(`data-face="${face}"`);
    expect(markup).toContain(
      face === "closed" ? "この求人の募集は終了しました" : "この求人は現在、募集を停止しています",
    );
    expect(markup).toContain("現在、この求人に興味ありを伝えることはできません。");
    expect(markup).toContain('data-testid="public-job-face-meta">Product Engineer · VRT Ltd.</p>');
    expect(markup).toMatch(/<h1 tabindex="-1"[^>]*data-testid="public-job-face-title"/);
    // The chrome's door has no returnTo; the face's one hand is the index (D-083), and nothing else is an anchor.
    expect(markup).toContain('data-testid="public-chrome-signin" href="/signin"');
    const hrefs = [...markup.matchAll(/<a [^>]*href="([^"]*)"/g)].map((match) => match[1]);
    expect(hrefs.filter((href) => href !== "/signin" && href !== "/")).toEqual(["/public/jobs"]);
    const browse = markup.match(/<a [^>]*data-testid="public-job-face-browse"[^>]*>/)?.[0];
    expectBrowseHand(browse, markup);
    for (const absent of ABSENT) expect(markup, absent).not.toContain(absent);
  }

  it("410: the boundary draws the closed face; meta is the localized heading alone", async () => {
    const error = await thrownRouteError(stated("closed"), { status: 410 });
    const Stub = createRoutesStub([
      {
        path: "/public/jobs/:jobId",
        Component: () => <ErrorBoundary {...({ error } as unknown as Route.ErrorBoundaryProps)} />,
      },
    ]);
    const markup = renderToStaticMarkup(
      <I18nextProvider i18n={jaTestInstance()}>
        <Stub initialEntries={[`/public/jobs/${JOB_ID}`]} />
      </I18nextProvider>,
    );
    expectFace(markup, "closed");
    expect(markup).not.toContain('data-testid="public-job-not-found"');
    expect(meta({ loaderData: undefined, error } as unknown as Route.MetaArgs)).toEqual([
      { title: "この求人の募集は終了しました | matchwire" },
    ]);
  });

  it("200 noindex: the page draws the paused face; meta is the heading plus robots noindex", () => {
    const body = stated("paused");
    const Stub = createRoutesStub([
      {
        id: "routes/public-job",
        path: "/public/jobs/:jobId",
        handle,
        meta: meta as never,
        Component: () => (
          <>
            <Meta />
            <PublicJobPage
              {...({
                loaderData: body,
                actionData: undefined,
                params: { jobId: JOB_ID },
              } as unknown as Route.ComponentProps)}
            />
          </>
        ),
      },
    ]);
    const markup = renderToStaticMarkup(
      <I18nextProvider i18n={jaTestInstance()}>
        <Stub
          initialEntries={[`/public/jobs/${JOB_ID}`]}
          hydrationData={{ loaderData: { "routes/public-job": body } }}
        />
      </I18nextProvider>,
    );
    expectFace(markup, "paused");
    expect(markup).toContain('<meta name="robots" content="noindex"/>');
    expect(markup).toContain("<title>この求人は現在、募集を停止しています | matchwire</title>");
    expect(meta({ loaderData: body } as unknown as Route.MetaArgs)).toEqual([
      { title: "この求人は現在、募集を停止しています | matchwire" },
      { name: "robots", content: "noindex" },
    ]);
  });
});

describe("keeps public-job-signin styling with a 44×44 coarse pointer target", () => {
  it("applies target classes and preserves underline offset 4 and wire color without inline-link", () => {
    const markup = renderRoute(publicJobPage(modelOf(), { origin: ORIGIN }));
    const classes = classesByTestId(markup, "public-job-signin");
    expect(classes).toEqual(
      expect.arrayContaining([
        "coarse-hit-target",
        "inline-flex",
        "underline",
        "underline-offset-4",
        "text-wire-text",
      ]),
    );
    expect(classes).not.toContain("inline-link");
  });
});
