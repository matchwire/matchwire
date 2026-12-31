import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
// Top-level so the better-auth chain evaluates during collection, outside any
// test's timeout window — even a 15s inline-import budget flaked under CPU
// contention.
import { staffAuthOptions } from "./auth/staff.server";

/**
 * This map classifies every registered route and requires its corresponding
 * realm gate. Candidate and staff routes cannot silently exchange realms, and
 * neutral routes call neither required-session gate. Source checks are only a
 * structural tripwire; realm-gates.spec.ts and session-helper integration tests
 * provide the behavioral backstop.
 */

const ROUTE_REALMS: Record<string, "candidate" | "staff" | "neutral" | "forked"> = {
  // --- Candidate ---
  "profile.tsx": "candidate",
  "ready.tsx": "candidate",
  // Shell-less onboarding SMS-2FA sheet: requires the candidate
  // session; its loader re-gates onboarded/enabled/unconfigured arrivals.
  "security-setup.tsx": "candidate",
  "profile-import.tsx": "neutral", // Redirect only; the destination owns the gate.
  "profile-export.tsx": "candidate",
  "profile-material-file.tsx": "candidate", // Materials open/download 302; owner-scoped resource.
  "profile-export-archive.tsx": "candidate", // Materials-inclusive self-export zip; owner-scoped resource.
  "profile-delete.tsx": "neutral", // Redirect only; the destination owns the gate.
  "profile-security.tsx": "neutral", // Redirect only; the destination owns the gate.
  "intent.tsx": "neutral", // Redirect only; the destination owns the gate.
  "conditions.tsx": "candidate",
  "calendar.tsx": "candidate",
  "availability-redirect.tsx": "neutral", // 301 stub; the destination owns the gate (settings-availability precedent).
  "privacy-history.tsx": "candidate", // History — the privacy ledger's full page.
  "privacy.tsx": "candidate",
  "connections.tsx": "neutral", // Redirect only; the destination owns the gate.
  "consent.tsx": "neutral", // Redirect only; the destination owns the gate.
  "search.tsx": "candidate",
  "search-job.tsx": "candidate",
  "conversation.tsx": "candidate",
  "legal-notice.tsx": "candidate", // Shell-less legal-revision interstitial; the candidate gate redirects here.
  "applications.tsx": "neutral", // Redirect only; the destination owns the gate.
  "application-detail.tsx": "candidate",
  "engagement-detail.tsx": "candidate",
  // Forked routes serve both realms and must gate each branch. The decision
  // pair is one module answering two paths: `/org/decisions…` is the
  // staff arm and `/decisions…` the candidate arm, both by path.
  "decisions.tsx": "forked",
  "decision-detail.tsx": "forked",
  "interview-slot-ics.tsx": "forked", // Confirmed-slot ICS download; each branch owns its gate.
  "reports.tsx": "candidate",
  // Retired settings URLs: redirect-only stubs; the destinations own the gate.
  "settings.tsx": "neutral",
  "settings-conditions.tsx": "neutral",
  "settings-availability.tsx": "neutral",
  "settings-connections.tsx": "neutral",
  "settings-notifications.tsx": "neutral",
  "settings-privacy.tsx": "neutral",
  // --- Company staff ---
  "candidates-count.tsx": "staff",
  // Material open/download 302; gate re-judged + access recorded in the choke.
  "candidate-material-open.tsx": "staff",
  "candidate-proposal-options.tsx": "staff", // The picker's material resource.
  "candidate-detail.tsx": "staff",
  "candidate-request-evaluation.tsx": "neutral", // Redirect only; the destination owns the gate.
  "evaluation-requests.tsx": "staff",
  "evaluation-request-detail.tsx": "staff",
  "evaluation-request-candidate.tsx": "staff", // The evaluation page's blind SlideOver wire: same session gate, request visibility inside.
  "evaluation-request-material-open.tsx": "staff", // Where the panel's résumé rows open: same session gate, the wire's own entrance inside.
  "pools.tsx": "staff",
  "pool-detail.tsx": "staff",
  "analytics.tsx": "neutral", // Redirect only; the destination owns the gate.
  "report.tsx": "staff",

  "org-profile.tsx": "staff",
  "company.tsx": "staff", // Full staff may read; renaming requires org admin.
  "company-tell.tsx": "staff", // Org-wide brief defaults editor — full staff judgment material.
  "org-availability.tsx": "neutral", // 301 stub toward /org/calendar; the staff-shell gate owns the round-trip.
  "org-calendar.tsx": "staff", // Full-staff only; evaluators receive 403.
  "org-calendar-window.tsx": "staff", // The 3-day window wire: same gate, nothing rendered.
  "org-slot-fit.tsx": "staff", // The propose forms' per-slot word: same gate, nothing rendered.
  "message-thread-window.tsx": "staff", // The reply card's chat window wire: same gate, nothing rendered.
  "org-connections-callback.tsx": "staff", // Redirect-only OAuth callback; admin session required (ADR-0148).
  "org-ready.tsx": "staff", // Staff-session only so evaluators can complete readiness.
  "org-members.tsx": "staff",
  "org-security.tsx": "neutral", // 301 stub into the settings modal; the staff-shell gate owns the round-trip.
  "org-home.tsx": "staff", // The staff home at /org; the loader holds the full staff session gate.
  "org-connections.tsx": "neutral", // 301 stub into the settings modal's connections tab.
  "org-onboarding.tsx": "staff", // Shell-less account-state onboarding; the gates redirect here.
  "org-legal-notice.tsx": "staff", // Shell-less legal-consent interstitial; the legal gate, ahead of the account-state gates, redirects here.
  "org-sso.tsx": "neutral", // 301 stub into /org/auth (the tab that absorbed the SSO page).
  "org-auth.tsx": "staff", // Admin-only (requireOrgAdmin): 2FA policy + tenant-IdP registration.
  "jobs.tsx": "staff",
  "job-new.tsx": "staff",
  "job-room.tsx": "staff",
  "job-brief.tsx": "staff",
  "job-public-preview.tsx": "staff",
  "job-tell.tsx": "staff",
  "job-pipeline.tsx": "staff",
  "pipeline-candidacy.tsx": "staff",
  "job-settings.tsx": "staff",
  "job-interest.tsx": "staff",
  "job-jsonld.tsx": "staff",
  "job-reference.tsx": "staff",
  "api-job-switcher.tsx": "staff", // Switcher rows resource behind requireFullStaff.
  "api-occupation-suggestions.tsx": "staff", // Title-derived occupation suggestions behind requireFullStaff.
  "messages.tsx": "staff",
  "message-thread.tsx": "staff",
  // --- Neutral (no session required) ---
  "home.tsx": "neutral",
  "signin.tsx": "neutral",
  "signout.tsx": "neutral",
  "reset-password.tsx": "neutral",
  // Entrance-family new-account landing (ADR-0161): reads the candidate
  // session via the getter and bounces session-less deep links to /signin
  // with its own redirect — no required-session gate.
  "welcome.tsx": "neutral",
  "org-signin.tsx": "neutral",
  "org-signout.tsx": "neutral",
  "org-invite.tsx": "neutral",
  "org-invite-url.tsx": "staff", // Admin-only (requireOrgAdmin): the pending row's "copy invitation URL" wire (ADR-0245), nothing rendered.
  "org-signup.tsx": "neutral", // Anonymous application; gate 404s when the feature is off.
  "org-signup-verify.tsx": "neutral", // Token-selected completion; session comes AFTER issuance.
  "styleguide.tsx": "neutral",
  "api-locale.tsx": "neutral", // Anonymous and shared by both realms.
  "api-i18n.tsx": "neutral", // Anonymous public copy, the same for both realms.
  "api-health.tsx": "neutral", // Anonymous smoke target that exposes no details.
  "site-webmanifest.tsx": "neutral", // Anonymous PWA manifest resource.
  "api-tunnel.tsx": "neutral", // Anonymous but forwards only to the configured DSN.
  "api-occupations.tsx": "neutral", // Both realms authenticate through optional getters.
  "api-skills.tsx": "neutral", // Both realms authenticate through optional getters.
  "api-job-skills.tsx": "neutral", // Both realms authenticate through optional getters.
  "api-companies.tsx": "neutral", // Both realms authenticate through optional getters.
  "api-certifications.tsx": "neutral", // Both realms authenticate through optional getters.
  "api-organizations.tsx": "neutral", // Both realms authenticate through optional getters.
  "api-favicon.tsx": "neutral", // Both realms authenticate through optional getters.
  "api-job-frame-count.tsx": "neutral", // Candidate-only getter with a typed 401 response.
  // The settings modal's tab wire: every loader/action requires the candidate session.
  "api-settings-account.tsx": "candidate",
  "api-settings-notifications.tsx": "candidate",
  "api-settings-connections.tsx": "candidate",
  "api-settings-ai.tsx": "candidate",
  "api-settings-drafting.tsx": "candidate",
  "api-availability-busy.tsx": "candidate",
  "settings-connections-google-calendar-start.tsx": "candidate",
  "settings-connections-google-calendar-callback.tsx": "candidate",
  "api-settings-security.tsx": "candidate",
  "api-settings-data.tsx": "candidate",
  "api-org-settings-security.tsx": "staff", // The staff settings modal's security-tab wire.
  "api-org-settings-account.tsx": "staff", // The staff settings modal's account-tab wire.
  "api-org-settings-data.tsx": "staff", // The staff settings modal's data-tab wire.
  "api-org-settings-notifications.tsx": "staff", // The staff settings modal's notifications-tab wire.
  "api-org-settings-connections.tsx": "staff", // The staff settings modal's connections-tab wire.
  "api-org-settings-ai.tsx": "staff", // The staff settings modal's AI-agent tab wire.
  "org-settings-connector-start.tsx": "staff", // The staff connector kick-off: document-POST 303.
  "org-settings-connections-google-calendar-start.tsx": "staff",
  "org-settings-connections-google-calendar-callback.tsx": "staff",
  "api-org-availability-busy.tsx": "staff",
  "api-auth.tsx": "neutral",
  "api-org-auth.tsx": "neutral",
  // MCP OAuth surfaces: the consent screen requires the candidate
  // session; the trampoline redirects only (the authorize interceptor and
  // the entrance own the gate); the AS metadata is anonymous discovery.
  "oauth-consent.tsx": "candidate",
  "oauth-authorize.tsx": "neutral", // Redirect only; the authorize interceptor owns the gate.
  "well-known-oauth-authorization-server.tsx": "neutral", // Anonymous RFC 8414 discovery document.
  // The staff realm's symmetric MCP OAuth surfaces.
  "org-oauth-consent.tsx": "staff",
  "org-oauth-authorize.tsx": "neutral", // Redirect only; the authorize interceptor owns the gate.
  "well-known-oauth-authorization-server-org.tsx": "neutral", // Anonymous RFC 8414 discovery document.
  "public-jobs.tsx": "neutral", // Anonymous job index: the same judgement's page read; no session is read.
  "public-job.tsx": "neutral", // Anonymous public job page (ADR-0082): no session is read; every ineligible arm is one 404.
  "robots.tsx": "neutral", // Anonymous crawl discovery; no session read.
  "sitemap-jobs.tsx": "neutral", // Anonymous jobs sitemap index: an XML resource over the one public judgement; no session is read.
  "sitemap-jobs-page.tsx": "neutral", // Anonymous jobs sitemap page: the same; a malformed key is one bodiless 404.
  "indexnow-key.tsx": "neutral", // The host's IndexNow key as plain text at the file named after it, or a bodiless 404; no session read.
  "not-found.tsx": "neutral",
};

const routesDir = join(dirname(fileURLToPath(import.meta.url)), "routes");
const routesConfig = readFileSync(join(dirname(routesDir), "routes.ts"), "utf8");

function registeredRouteFiles(): string[] {
  return [...routesConfig.matchAll(/routes\/([a-z0-9-]+\.tsx)/g)].map(
    (match) => match[1] as string,
  );
}

describe("route→realm classification", () => {
  it("every registered route is classified — a new route cannot merge without a realm", () => {
    expect([...new Set(registeredRouteFiles())].sort()).toEqual(Object.keys(ROUTE_REALMS).sort());
  });

  it("every module on disk is registered — nothing escapes the scanner", () => {
    // The registration regex only sees flat kebab-case .tsx entries; this
    // disk-parity check catches anything it would miss (nested dirs,
    // camelCase, .ts resource modules) so the sweep cannot fail open.
    const onDisk = readdirSync(routesDir).filter((f) => /\.tsx?$/.test(f) && !/\.test\./.test(f));
    expect(onDisk.sort()).toEqual(Object.keys(ROUTE_REALMS).sort());
  });

  it("skipTwoFactorGate / skipPasswordChangeGate are used ONLY by /org/onboarding (the page both gates redirect to) and /org/legal-notice (which renders before any account setup)", () => {
    // The consent face stands AHEAD of the account-state gates: a person who
    // has not consented sees it before the setup face, so it must render
    // while a password change or TOTP registration is still pending.
    const allowed = new Set(["org-onboarding.tsx", "org-legal-notice.tsx"]);
    for (const file of Object.keys(ROUTE_REALMS)) {
      const source = readFileSync(join(routesDir, file), "utf8");
      if (allowed.has(file)) {
        expect(source).toContain("skipTwoFactorGate: true");
        expect(source).toContain("skipPasswordChangeGate: true");
      } else {
        expect(source, `${file} must not skip the 2FA gate`).not.toContain("skipTwoFactorGate");
        expect(source, `${file} must not skip the password-change gate`).not.toContain(
          "skipPasswordChangeGate",
        );
      }
    }
  });

  it("skipLegalGate is used ONLY by the interstitial's own two faces", () => {
    // The two notice faces ARE the legal gate's completion surface. Every
    // other route runs the gate — /org/onboarding included: the legal gate
    // stands ahead of the account-state gates, so the setup face sends a
    // not-yet-consented person to the consent face (which skips the setup
    // gates in return), and the two never redirect at each other. That is
    // the structural "cannot proceed without consenting".
    const allowed = new Set(["legal-notice.tsx", "org-legal-notice.tsx"]);
    for (const file of Object.keys(ROUTE_REALMS)) {
      const source = readFileSync(join(routesDir, file), "utf8");
      if (allowed.has(file)) {
        expect(source, `${file} is the completion surface — it must skip`).toContain(
          "skipLegalGate: true",
        );
      } else {
        expect(source, `${file} must not skip the legal-revision gate`).not.toContain(
          "skipLegalGate",
        );
      }
    }
  });

  it("signedOutLocation is used ONLY by the candidate notice face", () => {
    // The gate takes the signed-out redirect as a plain string, so the one
    // caller allowed to hand it one is the face whose own URL carries a
    // validated inner returnTo; every other route keeps the gate's own
    // entrance location.
    for (const file of Object.keys(ROUTE_REALMS)) {
      const source = readFileSync(join(routesDir, file), "utf8");
      if (file === "legal-notice.tsx") {
        expect(source, `${file} carries the inner returnTo`).toContain("signedOutLocation");
      } else {
        expect(source, `${file} must not override the gate's signed-out location`).not.toContain(
          "signedOutLocation",
        );
      }
    }
  });

  for (const [file, realm] of Object.entries(ROUTE_REALMS)) {
    it(`${file} is gated as ${realm}`, () => {
      const source = readFileSync(join(routesDir, file), "utf8");
      const callsCandidate = /requireCandidateSession\(/.test(source);
      const callsStaffDirect = /requireStaffSession\(/.test(source);
      const callsOrgAdmin = /requireOrgAdmin\(/.test(source);
      // `requireFullStaff` wraps the staff gate and adds the evaluator refusal.
      const callsFullStaff = /requireFullStaff\(/.test(source);
      const callsStaff = callsStaffDirect || callsOrgAdmin || callsFullStaff;
      if (realm === "candidate") {
        expect(callsCandidate, `${file} must call requireCandidateSession`).toBe(true);
        expect(callsStaff, `${file} must not touch the staff gate`).toBe(false);
      } else if (realm === "forked") {
        expect(callsCandidate, `${file} must gate its candidate face`).toBe(true);
        expect(callsStaff, `${file} must gate its staff face`).toBe(true);
      } else if (realm === "staff") {
        expect(callsStaff, `${file} must call requireStaffSession (or requireOrgAdmin)`).toBe(true);
        expect(callsCandidate, `${file} must not touch the candidate gate`).toBe(false);
      } else {
        expect(callsCandidate, `${file} is neutral — no candidate gate`).toBe(false);
        expect(callsStaff, `${file} is neutral — no staff gate`).toBe(false);
      }
    });
  }

  it("the staff auth instance has no socialProviders", () => {
    const options = staffAuthOptions({} as never, {});
    expect("socialProviders" in options).toBe(false);
  });
});

function expectStaffProbeUnbound(source: string) {
  expect(source).toMatch(/\(await getStaffSession\(request\)\) !== null/);
  expect(source.match(/getStaffSession\(/g)).toHaveLength(1);
  expect(source).not.toMatch(/view: "staff"/);
}

/**
 * Shell layouts follow the same realm boundaries. The staff shell alone skips
 * the account-state redirect gates: their destination is the shell-less
 * `/org/onboarding`, and every child loader runs the gates itself — layout
 * enforcement would only double-gate the subtree.
 */
describe("layout→realm gates", () => {
  const layoutsDir = join(dirname(routesDir), "layouts");
  const LAYOUT_FILES = ["candidate-shell.tsx", "staff-shell.tsx"];

  it("every layout module on disk is classified here", () => {
    const onDisk = readdirSync(layoutsDir).filter(
      (file) => /\.tsx?$/.test(file) && !/\.test\.|\.integration\./.test(file),
    );
    expect(onDisk.sort()).toEqual([...LAYOUT_FILES].sort());
  });

  it("candidate-shell gates candidate-only; staff-shell gates staff-only", () => {
    const candidateSource = readFileSync(join(layoutsDir, "candidate-shell.tsx"), "utf8");
    expect(candidateSource).toMatch(/requireCandidateSession\(/);
    expect(candidateSource).not.toMatch(/requireStaffSession\(/);
    expect(candidateSource).not.toContain("skipTwoFactorGate");
    // The legal-revision gate redirects OUTSIDE the shells, so
    // unlike the account-state gates it cannot loop and must stay live here.
    expect(candidateSource).not.toContain("skipLegalGate");
    // The same two-arm shape for the gate's signed-out override.
    expect(candidateSource).not.toContain("signedOutLocation");
    const staffSource = readFileSync(join(layoutsDir, "staff-shell.tsx"), "utf8");
    expect(staffSource).toMatch(/requireStaffSession\(/);
    expect(staffSource).not.toMatch(/requireCandidateSession\(/);
    expect(staffSource).toContain("skipTwoFactorGate: true");
    expect(staffSource).toContain("skipPasswordChangeGate: true");
    expect(staffSource).not.toContain("skipLegalGate");
    // Pathless layouts need explicit revalidation or SPA transitions leave the
    // decision badge stale until the next document load.
    expect(staffSource).toContain("export const shouldRevalidate");
  });

  it("home branches with get* probes and runs neither realm's gate — a staff-only session is forwarded to /org, which gates", () => {
    const source = readFileSync(join(routesDir, "home.tsx"), "utf8");
    expect(source).toMatch(/getStaffSession\(/);
    expect(source).toMatch(/getCandidateSession\(/);
    // `/` never draws an employer face, so the account-state gates
    // live with `/org`'s loader; here the staff probe only forwards.
    expect(source).not.toMatch(/requireStaffSession/);
    expect(source).not.toMatch(/requireCandidateSession/);
    expect(source).not.toMatch(/loadStaffHome/);
    // The staff probe is never bound to a name, so nothing here can read
    // employer data off the ungated session, and no staff view is returned.
    expectStaffProbeUnbound(source);
    expect(source).toMatch(
      /redirect\(withQuery\(STAFF_HOME_HREF, documentSearchParams\(request\)\)/,
    );
    const orgHome = readFileSync(join(routesDir, "org-home.tsx"), "utf8");
    expect(orgHome).toMatch(/requireStaffSession\(request\)/);
  });

  it("api-occupations stays neutral by using optional getters for both realms", () => {
    const source = readFileSync(join(routesDir, "api-occupations.tsx"), "utf8");
    expect(source).toMatch(/getStaffSession\(/);
    expect(source).toMatch(/getCandidateSession\(/);
    expect(source).not.toMatch(
      /requireCandidateSession\(|requireStaffSession\(|requireOrgAdmin\(|requireFullStaff\(/,
    );
  });

  it("api-favicon stays neutral by using optional getters for both realms", () => {
    const source = readFileSync(join(routesDir, "api-favicon.tsx"), "utf8");
    expect(source).toMatch(/getStaffSession\(/);
    expect(source).toMatch(/getCandidateSession\(/);
    expect(source).not.toMatch(
      /requireCandidateSession\(|requireStaffSession\(|requireOrgAdmin\(|requireFullStaff\(/,
    );
  });

  it("api-job-frame-count uses only the optional candidate getter", () => {
    const source = readFileSync(join(routesDir, "api-job-frame-count.tsx"), "utf8");
    expect(source).toMatch(/getCandidateSession\(/);
    expect(source).not.toMatch(
      /getStaffSession\(|requireCandidateSession\(|requireStaffSession\(|requireOrgAdmin\(|requireFullStaff\(/,
    );
  });
});
