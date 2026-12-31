import { describe, expect, it } from "vitest";
import { legalNoticeSignInLocation } from "./legal-revision-route.server";

const at = (path: string, method = "GET") => new Request(`http://localhost${path}`, { method });

describe("legalNoticeSignInLocation forwards the inner returnTo to sign-in", () => {
  it("keeps only valid candidate destinations on /signin and always includes session_expired", () => {
    expect(legalNoticeSignInLocation("candidate", at("/legal-notice?returnTo=%2Fsearch%2Fx"))).toBe(
      "/signin?returnTo=%2Fsearch%2Fx&error=session_expired",
    );
    // The query survives (encoded), and the POST takes the same location:
    // what resumes is the inner GET destination, never the form.
    expect(
      legalNoticeSignInLocation(
        "candidate",
        at("/legal-notice?returnTo=%2Fdecisions%3Ftab%3Dlog", "POST"),
      ),
    ).toBe("/signin?returnTo=%2Fdecisions%3Ftab%3Dlog&error=session_expired");
    // Without a restorable destination the entrance still reads the cause
    // (the approved mock's session notice, D-082).
    expect(legalNoticeSignInLocation("candidate", at("/legal-notice"))).toBe(
      "/signin?error=session_expired",
    );
    expect(legalNoticeSignInLocation("candidate", at("/legal-notice?returnTo=%2Forg%2Fjobs"))).toBe(
      "/signin?error=session_expired",
    );
    // The allowlist rejects a nested redirect back to the page itself.
    expect(
      legalNoticeSignInLocation(
        "candidate",
        at("/legal-notice?returnTo=%2Flegal-notice%3FreturnTo%3D%252Fsearch%252Fx"),
      ),
    ).toBe("/signin?error=session_expired");
    for (const returnTo of ["//evil.example", "https://evil.example/search", "/signin"]) {
      expect(
        legalNoticeSignInLocation(
          "candidate",
          at(`/legal-notice?returnTo=${encodeURIComponent(returnTo)}`),
        ),
      ).toBe("/signin?error=session_expired");
    }
  });

  it("maps staff destinations to /org/signin without a notification while leaving the current route unchanged", () => {
    expect(legalNoticeSignInLocation("staff", at("/org/legal-notice?returnTo=%2Fjobs"))).toBe(
      "/org/signin?returnTo=%2Fjobs",
    );
    expect(legalNoticeSignInLocation("staff", at("/org/legal-notice"))).toBe("/org/signin");
    // The staff side also blocks cross-realm redirects and the page itself.
    expect(legalNoticeSignInLocation("staff", at("/org/legal-notice?returnTo=%2Fsearch%2Fx"))).toBe(
      "/org/signin",
    );
    expect(
      legalNoticeSignInLocation("staff", at("/org/legal-notice?returnTo=%2Forg%2Flegal-notice")),
    ).toBe("/org/signin");
  });
});
