import type { RouteConfigEntry } from "@react-router/dev/routes";
import { SECRET_PATH_PATTERNS, stripUrls } from "@matchwire/observability/scrub";
import type { BetterAuthOptions } from "better-auth";
import { getEndpoints } from "better-auth/api";
import { matchRoutes, type RouteObject } from "react-router";
import { describe, expect, it } from "vitest";
import { candidateAuthOptions } from "./auth/candidate.server";
import { staffAuthOptions } from "./auth/staff.server";
import { coreRoutes } from "./routes";

/**
 * Which URL paths of this app carry a secret, and whether the scrubber's list
 * of them is whole. A URL's path travels to the monitoring service as it was
 * written, ids included; the one thing replaced is a segment that opens
 * something by being known (ADR-0020). The scrubber names those paths, and
 * this test walks every place a path with a value in it is declared — the
 * route table and the auth library's endpoints — so a new one is red here
 * until it is classified. A secret path this app no longer answers stays on
 * the list while a link it mailed can still arrive: the request falls through
 * to the catch-all with the value in its URL. Those are spelled below, and
 * the walk holds that none of them is answered again.
 *
 * What the walk does not see: a parameter name already classified as kept and
 * reused for a secret, and routes an EE module adds from outside this tree.
 */

type Verdict = { secret: boolean; why: string };

/** Every parameter name of the route table. */
const ROUTE_PARAMS: Record<string, Verdict> = {
  jobId: { secret: false, why: "a job id; staff routes check the session, public jobs are public" },
  personId: { secret: false, why: "a candidate id; the route checks the staff session and access" },
  candidacyId: { secret: false, why: "a candidacy id; the route checks the session and its owner" },
  conversationId: { secret: false, why: "a conversation id; the route checks the participant" },
  threadId: { secret: false, why: "a message thread id; the route checks the staff session" },
  poolId: { secret: false, why: "a pool id; the route checks the staff session" },
  requestId: { secret: false, why: "an evaluation request id; the route checks the staff session" },
  sourceId: { secret: false, why: "a material id; the route checks the owner or the staff access" },
  slotId: { secret: false, why: "an interview slot id; the route checks the session" },
  invitationId: { secret: false, why: "an invitation row id, not its token; admin-gated" },
  ref: {
    secret: false,
    why: "a decision's reference: an id, an axis name or a profile section name, behind the owner's session",
  },
  kind: { secret: false, why: "a decision kind or a legal document kind: a closed vocabulary" },
  provider: { secret: false, why: "a connector provider name: a closed vocabulary" },
  locale: { secret: false, why: "a locale code" },
  version: { secret: false, why: "a build's catalog version" },
  indexNowKey: {
    secret: true,
    why: "the host's IndexNow key, in the name of its key file: whoever holds it submits this host's URLs",
  },
};

/**
 * The secret paths this app answered once and no longer answers, with why the
 * scrubber still names each one.
 */
const RETIRED_SECRET_PATHS: Record<string, string> = {
  "/org/invite/:token":
    "the staff invitation link's path form, retired after its seven-day window (D-232): " +
    "a link mailed in that form still carries a live token to the catch-all " +
    "when a self-hosted server skips straight past the window",
};

/** Every route that takes any rest of a path; one the table grows is spelled here or counted below. */
const SPLAT_ROUTES: Record<string, string> = {
  "api/auth/*": "the candidate realm's auth endpoints — walked below",
  "api/org-auth/*": "the staff realm's auth endpoints — walked below",
  "sitemap-jobs/*": "a sitemap page's file name: public",
  "*": "no route matched: whatever was typed",
};

/**
 * The splat routes this file does not spell: none, since the provisioning
 * surface of a commercial feature left the core table for the EE web bundle.
 * A new splat route the table grows is spelled above or counted here.
 */
const UNSPELLED_SPLAT_ROUTES = 0;

/** Every endpoint of each realm's auth library whose path takes a value. */
const AUTH_ENDPOINT_PARAMS: Record<"candidate" | "staff", Record<string, Verdict>> = {
  candidate: {
    "/admin/oauth2/resources/:identifier": {
      secret: false,
      why: "This SERVER_ONLY route uses the realm's MCP URL as the OAuth resource identifier and never serves it over HTTP.",
    },
    "/admin/oauth2/resources/:identifier/clients/:client_id": {
      secret: false,
      why: "This SERVER_ONLY route uses a resource identifier and a public client ID. It never serves them over HTTP.",
    },
    "/callback/:id": { secret: false, why: "a social provider's name" },
    "/reset-password/:token": {
      secret: true,
      why: "the password reset token from the mail: whoever holds it sets the password",
    },
  },
  staff: {
    "/admin/oauth2/resources/:identifier": {
      secret: false,
      why: "This SERVER_ONLY route uses the realm's MCP URL as the OAuth resource identifier and never serves it over HTTP.",
    },
    "/admin/oauth2/resources/:identifier/clients/:client_id": {
      secret: false,
      why: "This SERVER_ONLY route uses a resource identifier and a public client ID. It never serves them over HTTP.",
    },
    "/callback/:id": { secret: false, why: "a social provider's name; the realm configures none" },
    "/reset-password/:token": {
      secret: true,
      why: "the password reset token from the mail: whoever holds it sets the password",
    },
    "/sso/callback/:providerId": { secret: false, why: "an SSO configuration's id" },
    "/sso/saml2/sp/acs/:providerId": { secret: false, why: "an SSO configuration's id" },
    "/sso/saml2/sp/slo/:providerId": { secret: false, why: "an SSO configuration's id" },
    "/sso/saml2/logout/:providerId": { secret: false, why: "an SSO configuration's id" },
  },
};

/** The full path of every route in the table, layouts and nesting resolved. */
function routePaths(entries: RouteConfigEntry[], parent = ""): string[] {
  return entries.flatMap((entry) => {
    const path = [parent, entry.path].filter(Boolean).join("/");
    return [...(entry.path ? [path] : []), ...routePaths(entry.children ?? [], path)];
  });
}

/** The names of the values a path takes, as the router reads them. */
const paramNames = (path: string) =>
  [...path.matchAll(/:([\w-]+)/g)].flatMap(([, name]) => (name ? [name] : []));

const sorted = (values: Iterable<string>) => [...new Set(values)].sort();

// Each realm under two configurations: no variable set, and every variable
// present and answering "true" — "production" for NODE_ENV — whichever name
// the options ask for, so an endpoint mounted behind a flag is listed, a flag
// added later included. An endpoint that needs one variable set and another
// unset, or a variable compared with any other value, is in neither.
const answerFor = (name: string) => (name === "NODE_ENV" ? "production" : "true");
const EVERY_VARIABLE_SET: Record<string, string> = new Proxy(
  {},
  {
    get: (_env, name) => (typeof name === "string" ? answerFor(name) : undefined),
    has: () => true,
  },
);
const noDb = {} as Parameters<typeof candidateAuthOptions>[0];
const noMail = async () => {};
const REALMS = {
  candidate: [{}, EVERY_VARIABLE_SET].map((env) => candidateAuthOptions(noDb, env, noMail)),
  staff: [{}, EVERY_VARIABLE_SET].map((env) => staffAuthOptions(noDb, env)),
};

/** The paths of the endpoints a configuration mounts, listed without a database. */
function endpointPaths(options: BetterAuthOptions): string[] {
  const context = { options } as unknown as Parameters<typeof getEndpoints>[0];
  const { api } = getEndpoints(context, options) as { api: Record<string, { path?: string }> };
  return Object.values(api).flatMap(({ path }) => (path ? [path] : []));
}

const allRoutePaths = routePaths(coreRoutes);

/** The route table as the router matches it, layouts, index routes and nesting kept. */
function routeObjects(entries: RouteConfigEntry[]): RouteObject[] {
  return entries.map(
    (entry) =>
      ({
        path: entry.path,
        index: entry.index,
        caseSensitive: entry.caseSensitive,
        children: entry.children ? routeObjects(entry.children) : undefined,
      }) as RouteObject,
  );
}

/** Every endpoint each realm's auth library mounts, as the full path a request names. */
const allEndpointPaths = (["candidate", "staff"] as const).flatMap((realm) =>
  REALMS[realm].flatMap((options) =>
    endpointPaths(options).map((path) => `${options.basePath}${path}`),
  ),
);

/**
 * What answers a URL: the route of the table the router picks, its full path
 * joined from the nesting, and every auth endpoint whose path matches it.
 * Matching the URL, not comparing spellings, so an optional segment or a
 * splat that takes the path counts.
 */
function answering(url: string): { route: string | undefined; endpoints: string[] } {
  const route = matchRoutes(routeObjects(coreRoutes), url)
    ?.flatMap((match) => (match.route.path ? [match.route.path] : []))
    .join("/");
  const endpoints = sorted(
    allEndpointPaths.filter((path) => matchRoutes([{ path }], url) !== null),
  );
  return { route, endpoints };
}

/** A URL in a pattern's shape, every value filled in. */
const sampleOf = (pattern: string) => pattern.replace(/:[\w-]+/g, "probe-retired-value");

describe("URL paths that carry a secret", () => {
  it("classifies every parameter name and every splat route of the route table", () => {
    // Not vacuous: the walk reaches the routes, down to the nested ones.
    expect(allRoutePaths).toContain("decisions/:kind/:ref");
    expect(allRoutePaths).toContain("messages/:threadId");

    expect(sorted(allRoutePaths.flatMap(paramNames))).toEqual(sorted(Object.keys(ROUTE_PARAMS)));
    const splats = sorted(allRoutePaths.filter((path) => path.includes("*")));
    const spelled = (path: string) => Object.hasOwn(SPLAT_ROUTES, path);
    expect(splats.filter(spelled)).toEqual(sorted(Object.keys(SPLAT_ROUTES)));
    expect(splats.filter((path) => !spelled(path))).toHaveLength(UNSPELLED_SPLAT_ROUTES);
  });

  it.each(["candidate", "staff"] as const)(
    "classifies every %s auth endpoint whose path takes a value",
    (realm) => {
      const paths = REALMS[realm].flatMap(endpointPaths);

      // Not vacuous: the listing holds the endpoints, with and without a value.
      expect(paths).toContain("/sign-in/email");
      expect(sorted(paths.filter((path) => /[:*]/.test(path)))).toEqual(
        sorted(Object.keys(AUTH_ENDPOINT_PARAMS[realm])),
      );
      // The realm is mounted where the route table hands it every path.
      const [options] = REALMS[realm];
      expect(Object.keys(SPLAT_ROUTES)).toContain(`${options?.basePath?.slice(1)}/*`);
    },
  );

  it("lists an endpoint that only a set variable mounts", () => {
    const [unset, set] = REALMS.candidate.map(endpointPaths);

    expect(unset).not.toContain("/sign-in/magic-link");
    expect(set).toContain("/sign-in/magic-link");
  });

  it("answers none of the retired secret paths: only the catch-all takes them", () => {
    // Not vacuous: a live route and a live endpoint are found by the same match.
    expect(answering("/messages/probe-retired-value").route).toBe("messages/:threadId");
    expect(answering(sampleOf("/api/auth/reset-password/:token")).endpoints).toEqual([
      "/api/auth/reset-password/:token",
    ]);
    expect(Object.keys(RETIRED_SECRET_PATHS)).toContain("/org/invite/:token");

    for (const retired of Object.keys(RETIRED_SECRET_PATHS)) {
      expect(answering(sampleOf(retired)), retired).toEqual({ route: "*", endpoints: [] });
    }
  });

  it("names every one of them in the scrubber's list, and nothing else", () => {
    const secretRoutes = allRoutePaths
      .filter((path) => paramNames(path).some((name) => ROUTE_PARAMS[name]?.secret))
      .map((path) => `/${path}`);
    const secretEndpoints = (["candidate", "staff"] as const).flatMap((realm) =>
      Object.entries(AUTH_ENDPOINT_PARAMS[realm])
        .filter(([, verdict]) => verdict.secret)
        .map(([path]) => `${REALMS[realm][0]?.basePath}${path}`),
    );

    // Not vacuous: the reset links of both realms are found as secrets.
    expect(secretEndpoints).toContain("/api/auth/reset-password/:token");
    expect(secretEndpoints).toContain("/api/org-auth/reset-password/:token");
    expect(
      sorted([...secretRoutes, ...secretEndpoints, ...Object.keys(RETIRED_SECRET_PATHS)]),
    ).toEqual(sorted(SECRET_PATH_PATTERNS));
  });

  it.each([...SECRET_PATH_PATTERNS])(
    "reads %s as its pattern once the scrubber has passed",
    (pattern) => {
      const MARK = "probe-path-mark";
      const opened = pattern.replace(/:[\w-]+/g, MARK);

      expect(opened).toContain(MARK);
      expect(stripUrls(opened)).toBe(pattern);
      expect(stripUrls(`https://app.test${opened}?k=v`)).toBe(`https://app.test${pattern}`);
      expect(stripUrls(`GET ${opened}.data failed`)).toBe(`GET ${pattern} failed`);
    },
  );
});
