import type { Database } from "@matchwire/db";
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { describe, expect, it } from "vitest";
import {
  CLOSED_PATHS_SERVED_BY_REQUEST_HOOK,
  candidateClosedPaths,
  candidateOpenEndpoints,
  SHARED_CLOSED_PATHS,
  STAFF_CLOSED_PATHS_NOT_SERVED,
  staffClosedPaths,
  staffOpenEndpoints,
} from "./auth-endpoints.server";
import { candidateAuthOptions } from "./candidate.server";
import {
  MAGIC_LINK_SIGN_IN_PATH,
  PASSKEY_REGISTER_OPTIONS_PATH,
  PASSKEY_VERIFY_REGISTRATION_PATH,
  SIGN_UP_PATH,
} from "./realm-before-hook.server";
import { staffAuthOptions } from "./staff.server";

/**
 * The census: each realm is built in every configuration that changes what
 * the library serves, its endpoint table is read, and every endpoint that
 * answers over HTTP has to be in exactly one of the two lists. A library
 * release that adds an endpoint, or respells one, turns this red.
 */

// Building an instance reads no table; no endpoint is called here.
const db = {} as Database;

const SMTP = { MW_SMTP_URL: "smtp://localhost:1025", MW_SMTP_FROM: "auth@example.com" };
const SOCIAL = {
  MW_OAUTH_GOOGLE_CLIENT_ID: "client",
  MW_OAUTH_GOOGLE_CLIENT_SECRET: "secret",
  MW_OAUTH_FACEBOOK_CLIENT_ID: "client",
  MW_OAUTH_FACEBOOK_CLIENT_SECRET: "secret",
  MW_OAUTH_LINKEDIN_CLIENT_ID: "client",
  MW_OAUTH_LINKEDIN_CLIENT_SECRET: "secret",
};

const PASSKEY_HOOK_PATHS = [PASSKEY_REGISTER_OPTIONS_PATH, PASSKEY_VERIFY_REGISTRATION_PATH];

interface TableEntry {
  path?: string;
  options?: { metadata?: { SERVER_ONLY?: boolean } };
}

/**
 * The paths of the library's endpoint table, read from one build of the
 * realm. `served`: the paths the router mounts — it skips an endpoint marked
 * server-only. `serverOnly`: the paths the table holds for server-side calls
 * only; a request hook may still answer one.
 */
function tablePaths(options: BetterAuthOptions): { served: string[]; serverOnly: string[] } {
  const table = betterAuth(options).api as unknown as Record<string, TableEntry>;
  const paths = (serverOnly: boolean) =>
    Object.values(table)
      .filter(
        (endpoint) =>
          endpoint.path !== undefined &&
          (endpoint.options?.metadata?.SERVER_ONLY === true) === serverOnly,
      )
      .map((endpoint) => endpoint.path as string)
      .sort();
  return { served: paths(false), serverOnly: paths(true) };
}

interface Census {
  name: string;
  options: BetterAuthOptions;
  open: Record<string, string>;
  notServed: readonly string[];
  hookPaths: string[];
}

const CENSUS: Census[] = [
  {
    name: "candidate, no SMTP",
    options: candidateAuthOptions(db, {}),
    open: candidateOpenEndpoints(false),
    notServed: [],
    hookPaths: [...PASSKEY_HOOK_PATHS, SIGN_UP_PATH],
  },
  {
    name: "candidate, SMTP",
    options: candidateAuthOptions(db, SMTP),
    open: candidateOpenEndpoints(true),
    notServed: [],
    hookPaths: [...PASSKEY_HOOK_PATHS, SIGN_UP_PATH, MAGIC_LINK_SIGN_IN_PATH],
  },
  {
    name: "candidate, SMTP and social providers",
    options: candidateAuthOptions(db, { ...SMTP, ...SOCIAL }),
    open: candidateOpenEndpoints(true),
    notServed: [],
    hookPaths: [...PASSKEY_HOOK_PATHS, SIGN_UP_PATH, MAGIC_LINK_SIGN_IN_PATH],
  },
  {
    name: "staff, no SMTP",
    options: staffAuthOptions(db, {}),
    open: staffOpenEndpoints(),
    notServed: STAFF_CLOSED_PATHS_NOT_SERVED,
    hookPaths: [...PASSKEY_HOOK_PATHS, SIGN_UP_PATH],
  },
  {
    name: "staff, SMTP",
    options: staffAuthOptions(db, SMTP),
    open: staffOpenEndpoints(),
    notServed: STAFF_CLOSED_PATHS_NOT_SERVED,
    hookPaths: [...PASSKEY_HOOK_PATHS, SIGN_UP_PATH],
  },
];

describe.each(CENSUS)("the endpoints the library serves — $name", (census) => {
  const { served, serverOnly } = tablePaths(census.options);
  const closedList = census.options.disabledPaths ?? [];
  const open = Object.keys(census.open).sort();

  it("serves each path once", () => {
    expect(new Set(served).size).toBe(served.length);
  });

  it("lists no closed row twice", () => {
    expect(new Set(closedList).size).toBe(closedList.length);
  });

  it("has every served endpoint in the closed list or the open list, never both", () => {
    const closed = new Set(closedList);
    expect(served.filter((path) => !closed.has(path) && !(path in census.open))).toEqual([]);
    expect(served.filter((path) => closed.has(path) && path in census.open)).toEqual([]);
  });

  it("keeps open exactly the served endpoints the closed list leaves", () => {
    const closed = new Set(closedList);
    expect(open).toEqual(served.filter((path) => !closed.has(path)));
  });

  it("closes something with every closed row, bar the rows recorded as not served or as served by a request hook", () => {
    const servedSet = new Set(served);
    expect(closedList.filter((path) => !servedSet.has(path)).sort()).toEqual(
      [...census.notServed, ...CLOSED_PATHS_SERVED_BY_REQUEST_HOOK].sort(),
    );
    // A row of the second kind is spelled as the table spells the endpoint
    // the hook answers for.
    expect(serverOnly).toEqual(expect.arrayContaining([...CLOSED_PATHS_SERVED_BY_REQUEST_HOOK]));
  });

  it("can list every closed row: none is parameterized", () => {
    expect(closedList.filter((path) => path.includes(":"))).toEqual([]);
  });

  it("serves the paths the realm's before-hook matches by name", () => {
    expect(served).toEqual(expect.arrayContaining(census.hookPaths));
    expect(open).toEqual(expect.arrayContaining(census.hookPaths));
  });
});

/**
 * The open lists, spelled out: a path moved from one list to the other keeps
 * every count above, so the endpoints that answer are pinned by name.
 */
const OPEN_IN_BOTH_REALMS = [
  "/error",
  "/get-session",
  "/oauth2/authorize",
  "/oauth2/consent",
  "/oauth2/introspect",
  "/oauth2/register",
  "/oauth2/revoke",
  "/oauth2/token",
  "/page-action/change-password",
  "/passkey/generate-authenticate-options",
  "/passkey/generate-register-options",
  "/passkey/verify-authentication",
  "/passkey/verify-registration",
  "/sign-in/email",
  "/sign-out",
  "/sign-up/email",
];

describe("the open lists", () => {
  it("are these endpoints and no other", () => {
    const candidate = [
      ...OPEN_IN_BOTH_REALMS,
      "/callback/:id",
      "/page-action/request-password-reset",
      "/page-action/reset-password",
      "/page-action/send-verification-email",
      "/reset-password/:token",
    ];
    expect(Object.keys(candidateOpenEndpoints(false)).sort()).toEqual(candidate.sort());
    expect(Object.keys(candidateOpenEndpoints(true)).sort()).toEqual(
      [...candidate, "/magic-link/verify", "/sign-in/magic-link", "/verify-email"].sort(),
    );
    expect(Object.keys(staffOpenEndpoints()).sort()).toEqual(
      [
        ...OPEN_IN_BOTH_REALMS,
        "/callback/:id",
        "/reset-password/:token",
        "/sign-in/sso",
        "/sso/callback/:providerId",
        "/sso/saml2/logout/:providerId",
        "/sso/saml2/sp/acs/:providerId",
        "/sso/saml2/sp/metadata",
        "/sso/saml2/sp/slo/:providerId",
      ].sort(),
    );
  });

  it("name the product's own hand-over as the reason of every endpoint a page action hands a request to", () => {
    const handedOver = (open: Record<string, string>) =>
      Object.entries(open)
        .filter(([, reason]) => reason === "product-handoff")
        .map(([path]) => path)
        .sort();
    const candidate = [
      "/oauth2/consent",
      "/page-action/change-password",
      "/page-action/request-password-reset",
      "/page-action/reset-password",
      "/page-action/send-verification-email",
      "/sign-in/email",
      "/sign-up/email",
    ];
    expect(handedOver(candidateOpenEndpoints(false))).toEqual(candidate);
    expect(handedOver(candidateOpenEndpoints(true))).toEqual(
      [...candidate, "/sign-in/magic-link"].sort(),
    );
    // The staff realm has no sign-up page: its sign-up endpoint refuses.
    expect(handedOver(staffOpenEndpoints())).toEqual([
      "/oauth2/consent",
      "/page-action/change-password",
      "/sign-in/email",
      "/sign-in/sso",
    ]);
  });

  it("keep closed the endpoints behind the page actions that an endpoint only counts", () => {
    for (const closed of [
      candidateClosedPaths(true),
      candidateClosedPaths(false),
      staffClosedPaths(),
    ])
      expect(closed).toEqual(
        expect.arrayContaining([
          "/change-password",
          "/reset-password",
          "/send-verification-email",
          "/request-password-reset",
        ]),
      );
  });
});

describe("the closed lists", () => {
  it("are the configuration's own: the candidate list is what the options carry", () => {
    expect(candidateAuthOptions(db, {}).disabledPaths).toEqual(candidateClosedPaths(false));
    expect(candidateAuthOptions(db, SMTP).disabledPaths).toEqual(candidateClosedPaths(true));
    expect(staffAuthOptions(db, {}).disabledPaths).toEqual(staffClosedPaths());
    expect(staffAuthOptions(db, SMTP).disabledPaths).toEqual(staffClosedPaths());
  });

  it("share their rows across both realms and every configuration", () => {
    for (const list of [
      candidateClosedPaths(true),
      candidateClosedPaths(false),
      staffClosedPaths(),
    ])
      expect(list).toEqual(expect.arrayContaining([...SHARED_CLOSED_PATHS]));
  });

  it("close the mailed verification landing wherever no such mail is sent", () => {
    expect(candidateClosedPaths(false)).toContain("/verify-email");
    expect(candidateClosedPaths(true)).not.toContain("/verify-email");
    expect(staffClosedPaths()).toContain("/verify-email");
  });
});
