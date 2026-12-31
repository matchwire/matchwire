import type { RouteConfigEntry } from "@react-router/dev/routes";
import { describe, expect, it } from "vitest";
import { coreRoutes as routes } from "../routes";
import {
  candidateOnboardingLocation,
  candidateOnboardingReturnTo,
  legalNoticeLocation,
  RETURN_TO_SEGMENTS,
  sanitizeRealmReturnTo,
  signInLocation,
  staffFirstRunLocation,
  staffFirstRunReturnTo,
  staffOnboardingLocation,
  staffOnboardingLocationAfterPost,
} from "./return-to.server";

describe("staffOnboardingLocationAfterPost — the answer a POST carries behind the 2FA gate (D-258)", () => {
  it("is the string the gate would attach to a GET of the posted document", () => {
    const posted = new Request("http://localhost/org/auth", { method: "POST" });
    expect(staffOnboardingLocationAfterPost(posted)).toBe(
      staffOnboardingLocation(new Request("http://localhost/org/auth")),
    );
    expect(staffOnboardingLocationAfterPost(posted)).toBe("/org/onboarding?returnTo=%2Forg%2Fauth");
    // A posted single-fetch path restores the document too.
    expect(
      staffOnboardingLocationAfterPost(
        new Request("http://localhost/org/auth.data", { method: "POST" }),
      ),
    ).toBe("/org/onboarding?returnTo=%2Forg%2Fauth");
  });

  it("is null for a posted path the staff fence does not admit", () => {
    expect(
      staffOnboardingLocationAfterPost(
        new Request("http://localhost/org/onboarding", { method: "POST" }),
      ),
    ).toBeNull();
  });
});

describe("sanitizeRealmReturnTo — open-redirect refusals (both realms)", () => {
  const cases: unknown[] = [
    null,
    undefined,
    "",
    42,
    "decisions", // no leading slash
    "https://evil.example/decisions",
    "http://evil.example",
    "//evil.example/decisions",
    "/\\evil.example",
    "/%2f%2fevil.example",
    "/%2Fevil.example",
    "/%5cevil.example",
    "/decisions#fragment",
    "/decisions?tab=log#x",
    "/decisions\n",
    "/deci sions",
    "/\tdecisions",
    "/résumé",
  ];
  for (const [index, value] of cases.entries()) {
    it(`refuses an invalid return path (case ${index + 1})`, () => {
      expect(sanitizeRealmReturnTo("candidate", value)).toBeNull();
      expect(sanitizeRealmReturnTo("staff", value)).toBeNull();
    });
  }

  it("refuses the entrances, resource APIs, and unfenced surfaces in both realms", () => {
    for (const value of [
      "/signin",
      "/signin?intent=register",
      "/signout",
      "/reset-password",
      "/api/health",
      "/api/auth/get-session",
      "/analytics",
      "/styleguide",
      "/no-such-surface",
    ]) {
      expect(sanitizeRealmReturnTo("candidate", value)).toBeNull();
      expect(sanitizeRealmReturnTo("staff", value)).toBeNull();
    }
  });

  it("refuses a single-fetch data URL under any prefix, in both realms", () => {
    // `<path>.data` is the fetch artifact behind a document, never a page:
    // whether the fence would admit the prefix (`/jobs/…`, `/search/…`,
    // `/org/…`) or not (`/org.data`, `/_.data`, `/ready.data`), the answer is
    // the same null, so a hand-made link lands on the realm's default.
    for (const value of [
      "/jobs/abc.data",
      "/search/abc.data",
      "/org/ready.data",
      "/org/_.data",
      "/org.data",
      "/_.data",
      "/ready.data",
      "/profile.data?_routes=routes%2Fprofile",
      "/jobs/abc.data?tab=pipeline&_routes=routes%2Fjob",
    ]) {
      expect(sanitizeRealmReturnTo("candidate", value), value).toBeNull();
      expect(sanitizeRealmReturnTo("staff", value), value).toBeNull();
    }
    // The suffix is read case-sensitively, like React Router reads it: a
    // `.DATA` path is an ordinary document and stays with the fence.
    expect(sanitizeRealmReturnTo("staff", "/jobs/abc.DATA")).toBe("/jobs/abc.DATA");
  });

  it("the bare root is a candidate destination, settings deep links included, and never a staff one", () => {
    // `/` is candidate home (ADR-0240), so `/?settings=<tab>` survives the
    // candidate sign-in round-trip.
    expect(sanitizeRealmReturnTo("candidate", "/")).toBe("/");
    expect(sanitizeRealmReturnTo("candidate", "/?settings=notifications")).toBe(
      "/?settings=notifications",
    );
    expect(sanitizeRealmReturnTo("candidate", "/?settings=notifications&x=1")).toBe(
      "/?settings=notifications&x=1",
    );
    // An old realm-naming settings deep link still returns; `/` then drops the `realm` with its 301.
    expect(sanitizeRealmReturnTo("candidate", "/?realm=candidate&settings=data")).toBe(
      "/?realm=candidate&settings=data",
    );
    expect(sanitizeRealmReturnTo("candidate", "/?settings=ai")).toBe("/?settings=ai");
    expect(sanitizeRealmReturnTo("candidate", "/?settings=developer")).toBeNull();
    for (const value of [
      "/",
      "/?settings=security",
      "/?settings=security&x=1",
      "/?settings=notifications",
      "/?settings=general",
      "/?settings=ai",
      "/?settings=developer",
      "/?settings=bogus",
      "/?x=1",
    ]) {
      expect(sanitizeRealmReturnTo("staff", value), value).toBeNull();
    }
  });

  it("staff settings deep links restore under /org, from a document and from its .data fetch", () => {
    expect(sanitizeRealmReturnTo("staff", "/org?settings=security")).toBe("/org?settings=security");
    const expected = "/org/signin?returnTo=%2Forg%3Fsettings%3Dsecurity";
    expect(signInLocation("staff", new Request("http://localhost/org?settings=security"))).toBe(
      expected,
    );
    expect(
      signInLocation(
        "staff",
        new Request("http://localhost/org.data?settings=security&_routes=routes%2Forg-home"),
      ),
    ).toBe(expected);
    // The candidate fence never admits the staff home.
    expect(sanitizeRealmReturnTo("candidate", "/org?settings=security")).toBeNull();
  });
});

describe("sanitizeRealmReturnTo — realm fences", () => {
  it("accepts candidate surfaces with their query intact", () => {
    // The candidate landings mail / push / MCP hand out survive the sign-in round trip, and so does the
    // staff shell's switch door, the one spelling that still names its realm.
    for (const landing of [
      "/decisions?tab=match",
      "/decisions/slot/0f8b8f5e-1111-4222-8333-444455556666",
      "/?realm=candidate",
    ]) {
      expect(sanitizeRealmReturnTo("candidate", landing)).toBe(landing);
    }
    expect(sanitizeRealmReturnTo("candidate", "/decisions?tab=log&page=2")).toBe(
      "/decisions?tab=log&page=2",
    );
    expect(
      sanitizeRealmReturnTo("candidate", "/conversations/0f8b8f5e-1111-4222-8333-444455556666"),
    ).toBe("/conversations/0f8b8f5e-1111-4222-8333-444455556666");
    expect(sanitizeRealmReturnTo("candidate", "/settings/notifications")).toBe(
      "/settings/notifications",
    );
    expect(sanitizeRealmReturnTo("candidate", "/profile")).toBe("/profile");
  });

  it("accepts staff surfaces including top-level ones outside /org", () => {
    expect(sanitizeRealmReturnTo("staff", "/org/decisions?page=2")).toBe("/org/decisions?page=2");
    expect(sanitizeRealmReturnTo("staff", "/candidates/0f8b8f5e-1111-4222-8333-444455556666")).toBe(
      "/candidates/0f8b8f5e-1111-4222-8333-444455556666",
    );
    expect(sanitizeRealmReturnTo("staff", "/jobs/abc/pipeline")).toBe("/jobs/abc/pipeline");
    expect(sanitizeRealmReturnTo("staff", "/org/security")).toBe("/org/security");
    expect(sanitizeRealmReturnTo("staff", "/org/decisions/advance/abc")).toBe(
      "/org/decisions/advance/abc",
    );
  });

  it("never returns a staff sign-in to the candidate's /decisions", () => {
    expect(sanitizeRealmReturnTo("staff", "/decisions")).toBeNull();
    expect(sanitizeRealmReturnTo("staff", "/decisions?page=2")).toBeNull();
    expect(sanitizeRealmReturnTo("candidate", "/org/decisions")).toBeNull();
  });

  it("refuses cross-realm targets in each direction", () => {
    for (const value of ["/org", "/org/members", "/candidates/x", "/jobs", "/report"]) {
      expect(sanitizeRealmReturnTo("candidate", value)).toBeNull();
    }
    for (const value of [
      "/profile",
      "/conversations/x",
      "/settings",
      "/reports",
      "/search?query=x",
    ]) {
      expect(sanitizeRealmReturnTo("staff", value)).toBeNull();
    }
  });

  it("refuses the staff entrance/acceptance/onboarding surfaces under /org", () => {
    for (const value of [
      "/org/signin",
      "/org/signin?accepted=1",
      "/org/signout",
      "/org/signup",
      "/org/signup/verify",
      "/org/invite/some-token",
      "/org/invite?token=some-token",
      // Never a destination — it CONSUMES returnTo; admitting it would park
      // the continuation on the onboarding page forever.
      "/org/onboarding",
      "/org/onboarding?returnTo=%2Fjobs",
    ]) {
      expect(sanitizeRealmReturnTo("staff", value)).toBeNull();
    }
  });

  it("judges dot-segment traversal on the resolved path", () => {
    expect(sanitizeRealmReturnTo("candidate", "/settings/../org/signin")).toBeNull();
    expect(sanitizeRealmReturnTo("staff", "/org/../profile")).toBeNull();
    expect(sanitizeRealmReturnTo("candidate", "/settings/../profile?x=1")).toBe("/profile?x=1");
  });

  it("fences case-insensitively (route matching ignores case) and keeps the original case", () => {
    expect(sanitizeRealmReturnTo("candidate", "/ORG/security")).toBeNull();
    expect(sanitizeRealmReturnTo("staff", "/ORG/SIGNIN")).toBeNull();
    expect(sanitizeRealmReturnTo("candidate", "/PROFILE")).toBe("/PROFILE");
  });

  it("segment boundaries do not blur prefixes (/reports is not /report)", () => {
    expect(sanitizeRealmReturnTo("staff", "/reports")).toBeNull();
    expect(sanitizeRealmReturnTo("candidate", "/report")).toBeNull();
    expect(sanitizeRealmReturnTo("candidate", "/profilex")).toBeNull();
  });
});

describe("signInLocation — what the gates attach", () => {
  it("attaches the refused GET's path+query to the realm entrance", () => {
    expect(
      signInLocation("candidate", new Request("http://localhost/conversations/abc?tab=1")),
    ).toBe("/signin?returnTo=%2Fconversations%2Fabc%3Ftab%3D1");
    expect(signInLocation("staff", new Request("http://localhost/jobs?page=2"))).toBe(
      "/org/signin?returnTo=%2Fjobs%3Fpage%3D2",
    );
  });

  it("keeps the plain entrance for non-GET refusals", () => {
    expect(
      signInLocation(
        "candidate",
        new Request("http://localhost/conversations/abc", { method: "POST" }),
      ),
    ).toBe("/signin");
    expect(
      signInLocation("staff", new Request("http://localhost/decisions", { method: "POST" })),
    ).toBe("/org/signin");
  });

  it("keeps the plain entrance for surfaces outside the realm fence", () => {
    expect(signInLocation("candidate", new Request("http://localhost/api/occupations?q=x"))).toBe(
      "/signin",
    );
    expect(signInLocation("staff", new Request("http://localhost/candidates/x/../../etc"))).toBe(
      "/org/signin",
    );
  });
});

describe("staffOnboardingLocation — what the account-state gates attach", () => {
  it("attaches the interrupted GET's path+query", () => {
    expect(staffOnboardingLocation(new Request("http://localhost/org/ready?tab=next"))).toBe(
      "/org/onboarding?returnTo=%2Forg%2Fready%3Ftab%3Dnext",
    );
    expect(staffOnboardingLocation(new Request("http://localhost/jobs"))).toBe(
      "/org/onboarding?returnTo=%2Fjobs",
    );
  });

  it("restores the document behind a single-fetch manifest URL, never the .data artifact", () => {
    expect(
      staffOnboardingLocation(
        new Request(
          "http://localhost/org/ready.data?tab=next&_routes=layouts%2Fstaff-shell%2Croutes%2Forg-ready",
        ),
      ),
    ).toBe("/org/onboarding?returnTo=%2Forg%2Fready%3Ftab%3Dnext");
    // A top-level path's `.data` suffix would otherwise fail the realm
    // fence ("/org.data" is neither "/org" nor "/org/…") and silently drop
    // the restoration.
    expect(
      staffOnboardingLocation(new Request("http://localhost/org.data?_routes=routes%2Forg")),
    ).toBe("/org/onboarding?returnTo=%2Forg");
    // The shared assembly fixes the sign-in restoration the same way.
    expect(
      signInLocation(
        "candidate",
        new Request("http://localhost/profile.data?_routes=routes%2Fprofile"),
      ),
    ).toBe("/signin?returnTo=%2Fprofile");
    // React Router 8 spells a trailing-slash document's data request as
    // `<path>_.data`: `/` is `/_.data`, `/org/` is `/org/_.data`. `/_` is not
    // a staff surface, so an unstripped `_` would drop the restoration.
    expect(staffOnboardingLocation(new Request("http://localhost/_.data"))).toBe("/org/onboarding");
  });

  it("restores the document behind `/_.data` and `/org/_.data`, never a `/_`", () => {
    for (const [query, returnTo] of [
      ["settings=data&_routes=routes%2Fhome", "%2F%3Fsettings%3Ddata"],
      [
        "realm=candidate&settings=data&_routes=routes%2Fhome",
        "%2F%3Frealm%3Dcandidate%26settings%3Ddata",
      ],
      ["_routes=routes%2Fhome", "%2F"],
    ] as const) {
      const request = new Request(`http://localhost/_.data?${query}`);
      expect(signInLocation("candidate", request), query).toBe(`/signin?returnTo=${returnTo}`);
    }
    expect(
      legalNoticeLocation(
        "candidate",
        new Request("http://localhost/_.data?settings=data&_routes=routes%2Fhome"),
      ),
    ).toBe("/legal-notice?returnTo=%2F%3Fsettings%3Ddata");
    const orgHome = new Request("http://localhost/org/_.data?_routes=routes%2Forg-home");
    expect(signInLocation("staff", orgHome)).toBe("/org/signin?returnTo=%2Forg%2F");
    expect(staffOnboardingLocation(orgHome)).toBe("/org/onboarding?returnTo=%2Forg%2F");
    expect(legalNoticeLocation("staff", orgHome)).toBe("/org/legal-notice?returnTo=%2Forg%2F");
    for (const location of [
      signInLocation("staff", orgHome),
      staffOnboardingLocation(orgHome),
      legalNoticeLocation("staff", orgHome),
    ]) {
      expect(location).not.toContain("%2F_");
    }
    // The pre-flag `/_root.data` spelling is no longer sent (ADR-0063) and
    // `/_root` is not a candidate surface: no restoration, no special arm.
    expect(
      signInLocation("candidate", new Request("http://localhost/_root.data?settings=data")),
    ).toBe("/signin");
    // A page request's query is carried byte for byte, never re-serialized.
    expect(signInLocation("candidate", new Request("http://localhost/search?q=a%20b"))).toBe(
      "/signin?returnTo=%2Fsearch%3Fq%3Da%2520b",
    );
  });

  it("keeps the plain location for non-GET refusals and unfenced surfaces", () => {
    expect(staffOnboardingLocation(new Request("http://localhost/jobs", { method: "POST" }))).toBe(
      "/org/onboarding",
    );
    expect(staffOnboardingLocation(new Request("http://localhost/api/occupations"))).toBe(
      "/org/onboarding",
    );
  });
});

describe("legalNoticeLocation — what the legal-revision gate attaches", () => {
  it("attaches the interrupted GET's path+query on both realm faces", () => {
    expect(legalNoticeLocation("candidate", new Request("http://localhost/profile?x=1"))).toBe(
      "/legal-notice?returnTo=%2Fprofile%3Fx%3D1",
    );
    expect(legalNoticeLocation("staff", new Request("http://localhost/jobs"))).toBe(
      "/org/legal-notice?returnTo=%2Fjobs",
    );
  });

  it("restores the document behind a single-fetch manifest URL, never the .data artifact", () => {
    expect(
      legalNoticeLocation(
        "candidate",
        new Request("http://localhost/profile.data?_routes=routes%2Fprofile"),
      ),
    ).toBe("/legal-notice?returnTo=%2Fprofile");
    expect(
      legalNoticeLocation("staff", new Request("http://localhost/org.data?_routes=routes%2Forg")),
    ).toBe("/org/legal-notice?returnTo=%2Forg");
  });

  it("keeps the plain location for non-GET refusals", () => {
    expect(
      legalNoticeLocation("staff", new Request("http://localhost/jobs", { method: "POST" })),
    ).toBe("/org/legal-notice");
  });

  it("neither face is ever a returnTo destination — the location cannot nest into itself", () => {
    // Staff: fenced by STAFF_DENIED_PREFIXES; candidate: the allowlist
    // simply never contains the segment. Traversal shapes included.
    expect(sanitizeRealmReturnTo("staff", "/org/legal-notice")).toBeNull();
    expect(sanitizeRealmReturnTo("staff", "/org/legal-notice/deeper")).toBeNull();
    expect(sanitizeRealmReturnTo("staff", "/org/settings/../legal-notice")).toBeNull();
    expect(sanitizeRealmReturnTo("candidate", "/legal-notice")).toBeNull();
    expect(sanitizeRealmReturnTo("candidate", "/legal-notice?returnTo=%2Fprofile")).toBeNull();
  });
});

/**
 * The realm tables cannot rot silently: they must mirror the shell layouts
 * in routes.ts. `/decisions` sits outside both shells and is the candidate's
 * alone (ADR-0240, D-126); staff decisions ride the staff table's `org`.
 */
describe("candidateOnboardingLocation — what the candidate first-run gates attach", () => {
  const JOB = "/search/0b5c0a52-6f0e-4a55-9f4e-0d2f6f3c9a11";

  it("carries the refused document's path+query to /profile", () => {
    expect(candidateOnboardingLocation(new Request(`http://localhost${JOB}`))).toBe(
      `/profile?returnTo=${encodeURIComponent(JOB)}`,
    );
    expect(candidateOnboardingLocation(new Request("http://localhost/reports?range=3m"))).toBe(
      "/profile?returnTo=%2Freports%3Frange%3D3m",
    );
    expect(candidateOnboardingLocation(new Request("http://localhost/decisions?tab=log"))).toBe(
      "/profile?returnTo=%2Fdecisions%3Ftab%3Dlog",
    );
  });

  it("restores the document behind a single-fetch data request, never the fetch artifact", () => {
    const location = candidateOnboardingLocation(
      new Request(
        `http://localhost${JOB}.data?_routes=layouts%2Fcandidate-shell%2Croutes%2Fsearch-detail`,
      ),
    );
    expect(location).toBe(`/profile?returnTo=${encodeURIComponent(JOB)}`);
    expect(location).not.toContain(".data");
    expect(location).not.toContain("_routes");
    expect(
      candidateOnboardingLocation(
        new Request("http://localhost/reports.data?range=3m&_routes=routes%2Freports"),
      ),
    ).toBe("/profile?returnTo=%2Freports%3Frange%3D3m");
  });

  it("carries a valid settings tab on /profile and keeps it out of the destination", () => {
    expect(
      candidateOnboardingLocation(new Request("http://localhost/reports?settings=account")),
    ).toBe("/profile?settings=account&returnTo=%2Freports");
    expect(
      candidateOnboardingLocation(
        new Request("http://localhost/reports?range=3m&settings=account"),
      ),
    ).toBe("/profile?settings=account&returnTo=%2Freports%3Frange%3D3m");
    // An unknown tab opens nothing on /profile and still stays out of the destination.
    expect(
      candidateOnboardingLocation(new Request("http://localhost/reports?settings=developer")),
    ).toBe("/profile?returnTo=%2Freports");
  });

  it("attaches nothing the validator refuses", () => {
    expect(candidateOnboardingLocation(new Request("http://localhost/api/occupations"))).toBe(
      "/profile",
    );
    expect(candidateOnboardingLocation(new Request("http://localhost/org/jobs"))).toBe("/profile");
    expect(
      candidateOnboardingLocation(new Request("http://localhost/search", { method: "POST" })),
    ).toBe("/profile");
  });
});

describe("candidateOnboardingReturnTo — the destination an onboarding step's URL carries", () => {
  const read = (url: string, init?: RequestInit) =>
    candidateOnboardingReturnTo(new Request(`http://localhost${url}`, init));

  it("reads a validated destination from any step, a data request and the completion POST alike", () => {
    expect(read("/profile?returnTo=%2Fsearch%2Fabc")).toBe("/search/abc");
    expect(read("/conditions?returnTo=%2Freports%3Frange%3D3m")).toBe("/reports?range=3m");
    expect(read("/conditions.data?returnTo=%2Fsearch%2Fabc&_routes=routes%2Fconditions")).toBe(
      "/search/abc",
    );
    expect(read("/ready?returnTo=%2Fsearch%2Fabc", { method: "POST" })).toBe("/search/abc");
    expect(read("/ready.data?returnTo=%2Fsearch%2Fabc", { method: "POST" })).toBe("/search/abc");
  });

  it("is null without a destination, for a refused value, for home and for /ready itself", () => {
    for (const url of [
      "/ready",
      "/ready?returnTo=",
      `/ready?returnTo=${encodeURIComponent("https://evil.example/")}`,
      `/ready?returnTo=${encodeURIComponent("//evil.example")}`,
      `/ready?returnTo=${encodeURIComponent("/\\evil")}`,
      `/ready?returnTo=${encodeURIComponent("/org/jobs")}`,
      `/ready?returnTo=${encodeURIComponent("/public/jobs/0b5c0a52-6f0e-4a55-9f4e-0d2f6f3c9a11")}`,
      `/ready?returnTo=${encodeURIComponent("/")}`,
      `/ready?returnTo=${encodeURIComponent("/ready")}`,
      `/ready?returnTo=${encodeURIComponent("/READY/")}`,
      `/ready?returnTo=${encodeURIComponent("/ready?returnTo=%2Fready")}`,
      `/ready?returnTo=${encodeURIComponent("/ready?returnTo=%2Fsearch%2Fabc")}`,
    ]) {
      expect(read(url), url).toBeNull();
    }
  });

  it("is null for a hand-made `.data` destination, which the validator refuses", () => {
    expect(read("/ready?returnTo=%2Fsearch%2Fabc.data")).toBeNull();
    expect(read("/ready?returnTo=%2Fsearch%2Fabc.data", { method: "POST" })).toBeNull();
  });
});

describe("staffFirstRunLocation — what the staff first-run gates attach", () => {
  const JOB = "/jobs/0b5c0a52-6f0e-4a55-9f4e-0d2f6f3c9a11";
  const at = (url: string, step = "/org/ready", init?: RequestInit) =>
    staffFirstRunLocation(step, new Request(`http://localhost${url}`, init));

  it("carries the refused document's path+query to the viewer's first step", () => {
    expect(at(`${JOB}?tab=pipeline`)).toBe(
      `/org/ready?returnTo=${encodeURIComponent(`${JOB}?tab=pipeline`)}`,
    );
    expect(at("/evaluation-requests")).toBe("/org/ready?returnTo=%2Fevaluation-requests");
    expect(at("/jobs", "/company")).toBe("/company?returnTo=%2Fjobs");
    expect(at("/company/tell")).toBe("/org/ready?returnTo=%2Fcompany%2Ftell");
  });

  it("restores the document behind a single-fetch data request, never the fetch artifact", () => {
    const location = at(`${JOB}.data?tab=pipeline&_routes=layouts%2Fstaff-shell%2Croutes%2Fjob`);
    expect(location).toBe(`/org/ready?returnTo=${encodeURIComponent(`${JOB}?tab=pipeline`)}`);
    expect(location).not.toContain(".data");
    expect(location).not.toContain("_routes");
  });

  it("carries a valid settings tab on the step and keeps it out of the destination", () => {
    expect(at("/jobs?settings=account")).toBe("/org/ready?settings=account&returnTo=%2Fjobs");
    expect(at("/jobs?page=2&settings=account", "/company")).toBe(
      "/company?settings=account&returnTo=%2Fjobs%3Fpage%3D2",
    );
    // An unknown tab opens nothing on the step and still stays out of the destination.
    expect(at("/jobs?settings=nope")).toBe("/org/ready?returnTo=%2Fjobs");
  });

  it("attaches no destination for the staff home, which is the default landing already", () => {
    expect(at("/org")).toBe("/org/ready");
    expect(at("/org/")).toBe("/org/ready");
    expect(at("/org.data?_routes=routes%2Forg-home")).toBe("/org/ready");
    expect(at("/org?settings=account")).toBe("/org/ready?settings=account");
    expect(at("/org?settings=account", "/company")).toBe("/company?settings=account");
  });

  it("attaches nothing the validator refuses", () => {
    for (const url of [
      "/api/occupations",
      "/search/0b5c0a52-6f0e-4a55-9f4e-0d2f6f3c9a11",
      "/org/signin",
      "/",
    ]) {
      expect(at(url), url).toBe("/org/ready");
    }
    expect(at("/jobs", "/org/ready", { method: "POST" })).toBe("/org/ready");
  });
});

describe("staffFirstRunReturnTo — the destination a staff first-run step's URL carries", () => {
  const read = (url: string, init?: RequestInit) =>
    staffFirstRunReturnTo(new Request(`http://localhost${url}`, init));

  it("reads a validated destination from either step, a data request and the completion POST alike", () => {
    expect(read("/org/ready?returnTo=%2Fjobs")).toBe("/jobs");
    expect(read("/company?returnTo=%2Fjobs%3Fpage%3D2")).toBe("/jobs?page=2");
    expect(read("/company/tell?returnTo=%2Fevaluation-requests")).toBe("/evaluation-requests");
    expect(read("/org/ready.data?returnTo=%2Fjobs&_routes=routes%2Forg-ready")).toBe("/jobs");
    expect(read("/org/ready?returnTo=%2Fjobs", { method: "POST" })).toBe("/jobs");
    expect(read("/org/ready.data?returnTo=%2Fjobs", { method: "POST" })).toBe("/jobs");
  });

  it("is null without a destination, for a refused value, for the staff home and for /org/ready itself", () => {
    for (const url of [
      "/org/ready",
      "/org/ready?returnTo=",
      `/org/ready?returnTo=${encodeURIComponent("https://evil.example/")}`,
      `/org/ready?returnTo=${encodeURIComponent("//evil.example")}`,
      `/org/ready?returnTo=${encodeURIComponent("/\\evil")}`,
      `/org/ready?returnTo=${encodeURIComponent("/search/0b5c0a52-6f0e-4a55-9f4e-0d2f6f3c9a11")}`,
      `/org/ready?returnTo=${encodeURIComponent("/")}`,
      `/org/ready?returnTo=${encodeURIComponent("/org")}`,
      `/org/ready?returnTo=${encodeURIComponent("/org?settings=security")}`,
      `/org/ready?returnTo=${encodeURIComponent("/ORG/")}`,
      `/org/ready?returnTo=${encodeURIComponent("/org/ready")}`,
      `/org/ready?returnTo=${encodeURIComponent("/org/ready?returnTo=%2Forg%2Fready")}`,
      `/org/ready?returnTo=${encodeURIComponent("/org/ready?returnTo=%2Fjobs")}`,
      `/org/ready?returnTo=${encodeURIComponent("/org/onboarding?returnTo=%2Fjobs")}`,
      `/org/ready?returnTo=${encodeURIComponent("/org/signin")}`,
    ]) {
      expect(read(url), url).toBeNull();
    }
  });

  it("is null for a hand-made `.data` destination, which the validator refuses", () => {
    // Even the shapes that slipped past the step's own-step and staff-home
    // comparisons (`/org/ready.data` is not `/org/ready`, `/org/_.data` is
    // not `/org`) are refused one level down, by the validator.
    expect(read("/org/ready?returnTo=%2Forg%2Fready.data")).toBeNull();
    expect(read("/org/ready?returnTo=%2Forg%2F_.data")).toBeNull();
    expect(read("/org/ready?returnTo=%2Fjobs%2Fabc.data", { method: "POST" })).toBeNull();
  });
});

describe("a staff first-run destination survives an interruption mid-walk", () => {
  const STEPS = [
    "/org/ready?returnTo=%2Fjobs%2F0b5c0a52-6f0e-4a55-9f4e-0d2f6f3c9a11",
    "/company?returnTo=%2Fjobs",
  ];

  it("a step URL with its nested returnTo is itself a restorable staff destination", () => {
    for (const step of STEPS) expect(sanitizeRealmReturnTo("staff", step)).toBe(step);
  });

  it("the sign-in, legal-notice and account-state gates carry the nested returnTo whole", () => {
    for (const step of STEPS) {
      const request = new Request(`http://localhost${step}`);
      const carried = `?returnTo=${encodeURIComponent(step)}`;
      expect(signInLocation("staff", request)).toBe(`/org/signin${carried}`);
      expect(legalNoticeLocation("staff", request)).toBe(`/org/legal-notice${carried}`);
      expect(staffOnboardingLocation(request)).toBe(`/org/onboarding${carried}`);
    }
  });
});

describe("a destination survives an interruption mid-walk (session expiry, legal revision)", () => {
  const STEP = "/conditions?returnTo=%2Fsearch%2F0b5c0a52-6f0e-4a55-9f4e-0d2f6f3c9a11";

  it("the step URL with its nested returnTo is itself a restorable candidate destination", () => {
    expect(sanitizeRealmReturnTo("candidate", STEP)).toBe(STEP);
  });

  it("the sign-in and legal-notice gates carry the nested returnTo whole", () => {
    const request = new Request(`http://localhost${STEP}`);
    expect(signInLocation("candidate", request)).toBe(
      `/signin?returnTo=${encodeURIComponent(STEP)}`,
    );
    expect(legalNoticeLocation("candidate", request)).toBe(
      `/legal-notice?returnTo=${encodeURIComponent(STEP)}`,
    );
  });
});

describe("RETURN_TO_SEGMENTS stays in sync with routes.ts", () => {
  const entries = routes as RouteConfigEntry[];
  const shellSegments = (layoutFile: string): Set<string> => {
    const layoutEntry = entries.find((entry) => entry.file === layoutFile);
    const segments = new Set<string>();
    for (const child of layoutEntry?.children ?? []) {
      const segment = child.path?.split("/")[0];
      if (segment !== undefined && segment !== "") segments.add(segment);
    }
    return segments;
  };

  it("candidate table = candidate-shell segments + /decisions + /oauth", () => {
    const expected = shellSegments("layouts/candidate-shell.tsx");
    expected.add("decisions");
    expected.add("oauth");
    expected.add("security-setup");
    expect(new Set(RETURN_TO_SEGMENTS.candidate)).toEqual(expected);
  });

  it("staff table = staff-shell segments", () => {
    const expected = shellSegments("layouts/staff-shell.tsx");
    expect(new Set(RETURN_TO_SEGMENTS.staff)).toEqual(expected);
  });

  it("/decisions and /org/decisions are real top-level routes outside the shells", () => {
    expect(entries.some((entry) => entry.path === "decisions")).toBe(true);
    expect(entries.some((entry) => entry.path === "org/decisions")).toBe(true);
  });

  it("the tables do not overlap", () => {
    const staff = new Set(RETURN_TO_SEGMENTS.staff);
    const overlap = RETURN_TO_SEGMENTS.candidate.filter((segment) => staff.has(segment));
    expect(overlap).toEqual([]);
  });
});
