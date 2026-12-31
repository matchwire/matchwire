import { index, layout, route, type RouteConfig } from "@react-router/dev/routes";
import { composeEditionRoutes, readEditionWebRoutes } from "../edition-web-routes";

// The core route table: every route this repository ships. Tests that walk
// the table read this export.
export const coreRoutes = [
  // `/` composes its own shell: anonymous users see the public landing and a candidate session sees the
  // candidate home, even beside a staff session. A staff-only session is forwarded to `/org` (ADR-0240).
  index("routes/home.tsx"),
  // Candidate and staff better-auth realms mount separate handlers and never
  // share credential storage (ADR-0098).
  route("api/auth/*", "routes/api-auth.tsx"),
  route("api/org-auth/*", "routes/api-org-auth.tsx"),
  // Authentication screens live outside the application shell.
  route("signin", "routes/signin.tsx"),
  route("signout", "routes/signout.tsx"),
  route("reset-password", "routes/reset-password.tsx"),
  // The explicit new-account landing for sign-in-shaped first registration
  // (magic link today; ADR-0161) — entrance family, outside the shell.
  route("welcome", "routes/welcome.tsx"),
  // The onboarding SMS-2FA sheet: a skippable interlude between
  // /conditions and /ready — entrance family, outside the shell (the
  // org-onboarding transcription), so the step band and the onboarding
  // path gate stay untouched.
  route("security-setup", "routes/security-setup.tsx"),
  route("org/signin", "routes/org-signin.tsx"),
  route("org/signout", "routes/org-signout.tsx"),
  // The invitation acceptance page (D-213, D-214). Its URL carries the token in
  // the query (`/org/invite?token=`, D-232).
  route("org/invite", "routes/org-invite.tsx"),
  // The pending invitation row's "copy invitation URL" (ADR-0245) — wire,
  // not a page: admin-gated, POST only, answers the SAME URL for as long as
  // the invitation is valid. Outside the staff shell: it renders nothing, and
  // the admin gate owns the refusal.
  route("org/members/invitations/:invitationId/url", "routes/org-invite-url.tsx"),
  // Self-serve org signup (ADR-0120): registered unconditionally; the
  // loader/action gate 404s both routes when MW_ORG_SELF_SIGNUP is off.
  route("org/signup", "routes/org-signup.tsx"),
  route("org/signup/verify", "routes/org-signup-verify.tsx"),
  // Staff account-state onboarding (forced first-password change, the
  // organization 2FA requirement): deliberately OUTSIDE the staff shell —
  // while a gate holds, every shell surface bounces here, so rendering the
  // navigation would only offer dead links.
  route("org/onboarding", "routes/org-onboarding.tsx"),
  // The legal-revision notice interstitial: the session gates'
  // third redirect target, one face per realm, shell-less for the same
  // reason as /org/onboarding — while the gate holds, every shell surface
  // bounces here. 404 in unconfigured deployments (the page does not exist).
  route("legal-notice", "routes/legal-notice.tsx"),
  route("org/legal-notice", "routes/org-legal-notice.tsx"),
  // MCP OAuth 2.1 surfaces — entrance-family, outside the shell:
  // the consent screen the authorize flow redirects into, and the
  // login-resume trampoline the returnTo restoration lands on. The protocol
  // endpoints themselves live under the /api/auth/* splat.
  route("oauth/consent", "routes/oauth-consent.tsx"),
  route("oauth/authorize", "routes/oauth-authorize.tsx"),
  // The staff realm's symmetric MCP OAuth surfaces: the consent
  // screen the /api/org-auth authorize flow redirects into, and the
  // trampoline the /api/org-auth/oauth2/authorize interceptor routes
  // signed-out flows through (via /org/signin returnTo).
  route("org/oauth/consent", "routes/org-oauth-consent.tsx"),
  route("org/oauth/authorize", "routes/org-oauth-authorize.tsx"),

  // Decision screens live outside the shell: each module draws its own shell for either realm.
  // `/org/decisions…` re-registers the same two modules under their own ids and is the staff arm by
  // path (ADR-0240, D-126); `/decisions…` is the candidate arm, and sends a browser holding
  // only a staff session to `/org/decisions…`. The realms' kind vocabularies remain disjoint.
  route("decisions", "routes/decisions.tsx"),
  route("decisions/:kind/:ref", "routes/decision-detail.tsx"),
  route("org/decisions", "routes/decisions.tsx", { id: "routes/org-decisions" }),
  route("org/decisions/:kind/:ref", "routes/decision-detail.tsx", {
    id: "routes/org-decision-detail",
  }),

  // Candidate-gated pages live under the candidate shell.
  layout("layouts/candidate-shell.tsx", [
    route("reports", "routes/reports.tsx"),
    // The agent's standing instructions and material: desired conditions with
    // availability as its companion, and the disclosure controls beside the
    // profile. Device/account settings live in the `?settings=` modal.
    route("conditions", "routes/conditions.tsx"),
    route("calendar", "routes/calendar.tsx"),
    // The page moved from /availability; the old URL stays as a permanent
    // redirect (bookmarks and mailed links outlive a rename).
    route("availability", "routes/availability-redirect.tsx"),
    route("privacy", "routes/privacy.tsx"),
    // The privacy ledger's full page (the /privacy rail shows three).
    route("privacy/history", "routes/privacy-history.tsx"),
    route("profile", "routes/profile.tsx"),
    route("ready", "routes/ready.tsx"),
    route("profile/import", "routes/profile-import.tsx"),
    // Preserve old URLs: each loader permanently redirects to the re-homed
    // page or into the settings modal (`/?settings=<tab>`).
    route("settings", "routes/settings.tsx"),
    route("settings/conditions", "routes/settings-conditions.tsx"),
    route("settings/availability", "routes/settings-availability.tsx"),
    route("settings/connections", "routes/settings-connections.tsx"),
    route("settings/notifications", "routes/settings-notifications.tsx"),
    route("settings/privacy", "routes/settings-privacy.tsx"),
    route("profile/delete", "routes/profile-delete.tsx"),
    route("profile/security", "routes/profile-security.tsx"),
    route("intent", "routes/intent.tsx"),
    route("connections", "routes/connections.tsx"),
    route("consent", "routes/consent.tsx"),
    route("search", "routes/search.tsx"),
    route("search/:jobId", "routes/search-job.tsx"),
    // The retired /scouts index URL is deliberately unregistered — it 404s
    // with no redirect stub (ADR-0135's posture): the conversation
    // rooms' canonical home is /conversations/:conversationId, and nothing
    // brands a successor for the retired index.
    route("conversations/:conversationId", "routes/conversation.tsx"),
    // Permanently redirect the old application list to `/`; home owns the consolidated completed history.
    route("applications", "routes/applications.tsx"),
    // Redirect old application details to the corresponding ledger instead of duplicating a detail screen.
    route("applications/:candidacyId", "routes/application-detail.tsx"),
    route("engagements/:jobId", "routes/engagement-detail.tsx"),
  ]),

  // Staff-gated pages live under the staff shell. The retired employer
  // search surface's routes (`/candidates` index, `/searches`,
  // `/recommendations`) are deliberately unregistered — they 404, with no
  // redirect (ADR-0134). The retired outreach send surface's routes
  // (`/candidates/:personId/scout`, `/candidates/:personId/nominate`) are
  // unregistered on the same posture (ADR-0135) — no redirect, because a
  // redirect would brand some surface as the successor of sending.
  layout("layouts/staff-shell.tsx", [
    route("candidates/:personId", "routes/candidate-detail.tsx"),
    route("candidates/:personId/request-evaluation", "routes/candidate-request-evaluation.tsx"),
    route("pools", "routes/pools.tsx"),
    route("pools/:poolId", "routes/pool-detail.tsx"),
    // In the two-pane inbox, the parent renders the list and the child renders the selected thread in the same
    // grid. Selection lives in `/messages/:threadId`, not a query parameter.
    route("messages", "routes/messages.tsx", [route(":threadId", "routes/message-thread.tsx")]),
    // The reply card's chat SlideOver read — wire, not a page.
    route("messages/:threadId/window", "routes/message-thread-window.tsx"),
    route("report", "routes/report.tsx"),
    route("evaluation-requests", "routes/evaluation-requests.tsx"),
    route("evaluation-requests/:requestId", "routes/evaluation-request-detail.tsx"),
    // The evaluation page's details SlideOver wire: a blind
    // projection of one requested candidate — pull-only, nothing rendered.
    route(
      "evaluation-requests/:requestId/candidates/:personId",
      "routes/evaluation-request-candidate.tsx",
    ),
    // The staff home. Inside the shell, so the layout draws
    // `AppShell` and the staff gate runs first.
    route("org", "routes/org-home.tsx"),
    route("org/profile", "routes/org-profile.tsx"),
    // The interviewer's week-grid calendar — input for the agent, an
    // independent page like the candidate `/calendar`.
    route("org/calendar", "routes/org-calendar.tsx"),
    // The decision panel's 3-day calendar read — wire, not a page.
    route("org/calendar/window", "routes/org-calendar-window.tsx"),
    // The propose forms' per-slot word — wire, not a page.
    route("org/slot-fit", "routes/org-slot-fit.tsx"),
    // The retired form page's URL stays as a permanent redirect.
    route("org/availability", "routes/org-availability.tsx"),
    // `/ready` belongs to candidates, so the staff ready screen lives under `org/`.
    route("org/ready", "routes/org-ready.tsx"),
    route("org/members", "routes/org-members.tsx"),
    // Retired into the settings modal's security tab: a 301 stub,
    // kept under the shell so the staff gate owns the signed-out round-trip.
    route("org/security", "routes/org-security.tsx"),
    // The authentication tab: how staff sign in (the organization 2FA policy
    // and IdP SSO in one place). The retired /org/sso URL 301s here.
    route("org/auth", "routes/org-auth.tsx"),
    route("org/sso", "routes/org-sso.tsx"),
    // Retired into the settings modal: a 301 stub, kept under the
    // shell so the staff gate owns the signed-out round-trip — connections
    // into the modal's connections tab. The retired /org/webhooks stub left
    // with the job webhooks' move to the EE web bundle.
    route("org/connections", "routes/org-connections.tsx"),
    // Redirect-only OAuth callback for outbound source connections
    // (ADR-0148) — its registered path outlives the page above.
    route("org/connections/:provider/callback", "routes/org-connections-callback.tsx"),
    // The usage tab and the billing tab beside it are the EE web bundle's
    // routes, joined to this table by a build pointed at it.
    route("company", "routes/company.tsx"),
    route("company/tell", "routes/company-tell.tsx"),
    route("jobs", "routes/jobs.tsx"),
    route("jobs/new", "routes/job-new.tsx"),
    route("jobs/:jobId", "routes/job-room.tsx"),
    route("jobs/:jobId/brief", "routes/job-brief.tsx"),
    route("jobs/:jobId/public-preview", "routes/job-public-preview.tsx"),
    route("jobs/:jobId/tell", "routes/job-tell.tsx"),
    route("jobs/:jobId/pipeline", "routes/job-pipeline.tsx"),
    route("jobs/:jobId/pipeline/:candidacyId", "routes/pipeline-candidacy.tsx"),
    route("jobs/:jobId/settings", "routes/job-settings.tsx"),
    route("jobs/:jobId/interest", "routes/job-interest.tsx"),
  ]),

  // The retired analytics dashboard answers an unconditional permanent redirect to `/report`. It lives outside
  // the staff shell so the 301 fires without the shell gate; the destination owns authentication.
  route("analytics", "routes/analytics.tsx"),

  // Resource routes return bodies only and live outside the shell, so UI chrome never contaminates the Response
  // contract. Each loader owns its gate (JSON-LD = staff, export = candidate). Locale switching permits
  // anonymous POSTs and is the only locale-cookie writer.
  route("api/locale", "routes/api-locale.tsx"),
  // The catalog namespaces outside the sign-up entrance tier (`i18n/entrance.ts`): anonymous, the same for
  // every visitor, named by their content and cacheable for good; any other name is a 404.
  route("api/i18n/:locale/:version", "routes/api-i18n.tsx"),
  // Anonymous web → DB liveness check using `SELECT 1`; deployment smoke tests target it.
  route("api/health", "routes/api-health.tsx"),
  // The Sentry tunnel relays browser-SDK envelopes and forwards only those matching this deployment's DSN.
  route("api/tunnel", "routes/api-tunnel.tsx"),
  // Occupation typeahead is shared by both realms, requires login, and accepts GET only.
  route("api/occupations", "routes/api-occupations.tsx"),
  // Title-derived occupation suggestions for the brief editor: staff-only, GET only, never writes.
  route("api/occupation-suggestions", "routes/api-occupation-suggestions.tsx"),
  // Harvested skill-term typeahead (ADR-0155): both realms, requires login, GET only.
  route("api/skills", "routes/api-skills.tsx"),
  // Public-job skill vocabulary typeahead (ADR-0242): both realms, requires login, GET only.
  route("api/job-skills", "routes/api-job-skills.tsx"),
  // Harvested company-name typeahead (ADR-0155): both realms, requires login, GET only.
  route("api/companies", "routes/api-companies.tsx"),
  // Harvested certificate-name typeahead (ADR-0155): both realms, requires login, GET only.
  route("api/certifications", "routes/api-certifications.tsx"),
  // Registered-organization name search (ADR-0203 §5): both realms, requires login, GET only.
  route("api/organizations", "routes/api-organizations.tsx"),
  // The job switcher's rows: staff-only (`jobs:view`), fetched on each overlay open, GET only.
  route("api/job-switcher", "routes/api-job-switcher.tsx"),
  // Live in-frame count accepts the conditions editor's draft frame by POST. Candidate realm only; the action
  // owns the gate.
  route("api/job-frame-count", "routes/api-job-frame-count.tsx"),
  // The favicon proxy serves only link-section `<img>` elements. It is shared by both realms, requires login,
  // accepts GET only, and performs external fetches exclusively on the server.
  route("api/favicon", "routes/api-favicon.tsx"),
  // The settings modal's tab wire (candidate realm; each loader/action owns its
  // gate): keyed-fetcher reads plus fetcher writes for the five account tabs.
  route("api/settings-account", "routes/api-settings-account.tsx"),
  route("api/settings-notifications", "routes/api-settings-notifications.tsx"),
  route("api/settings-connections", "routes/api-settings-connections.tsx"),
  route("api/settings-ai", "routes/api-settings-ai.tsx"),
  route("api/settings-drafting", "routes/api-settings-drafting.tsx"),
  // The candidate calendar OAuth pair (ADR-0169): a document-navigation POST
  // kick-off and the redirect-only Google callback — shell-less like the other
  // settings resources; each owns its candidate gate.
  route(
    "settings/connections/google-calendar/start",
    "routes/settings-connections-google-calendar-start.tsx",
  ),
  route(
    "settings/connections/google-calendar/callback",
    "routes/settings-connections-google-calendar-callback.tsx",
  ),
  route("api/settings-security", "routes/api-settings-security.tsx"),
  route("api/settings-data", "routes/api-settings-data.tsx"),
  // The STAFF settings modal's security-tab wire: the same
  // keyed-fetcher read/write shape as the candidate settings resources;
  // the loader/action own the staff gate.
  route("api/org-settings-security", "routes/api-org-settings-security.tsx"),
  // The staff account-tab wire: the candidate tab's `_action`
  // grammar over the staff session's person (time zone + self-display
  // avatar); the loader/action own the staff gate.
  route("api/org-settings-account", "routes/api-org-settings-account.tsx"),
  // The staff data-tab wire: the tab's read + the staff
  // self-removal writes, which answer the last-admin refusal; the
  // loader/action own the staff gate.
  route("api/org-settings-data", "routes/api-org-settings-data.tsx"),
  // The staff notifications-tab wire: the role-filtered
  // kind×channel matrix + browser push, the candidate wire's `_action`
  // grammar over the staff session's person; the loader/action own the
  // staff gate.
  route("api/org-settings-notifications", "routes/api-org-settings-notifications.tsx"),
  // The staff connections-tab wire: the person's calendar slice +
  // the org's token-free connector views; the loader holds the bare staff
  // session (evaluators get an empty payload), the connector write re-gates
  // on full staff.
  route("api/org-settings-connections", "routes/api-org-settings-connections.tsx"),
  // The staff AI-agent tab wire: Lane A's self-service home —
  // the employer MCP entrance + the viewer's OWN OAuth connections and the
  // self-scoped revoke (ADR-0175 R4); the loader/action own the staff gate.
  route("api/org-settings-ai", "routes/api-org-settings-ai.tsx"),
  // The staff connector kick-off: a document-POST start whose
  // provider rides the form body — the external 303 is a document
  // navigation (the candidate calendar start's shape). The OAuth callback
  // keeps its registered path under /org/connections/:provider/callback.
  route("org/settings/connector-start", "routes/org-settings-connector-start.tsx"),
  // The STAFF calendar OAuth pair (ADR-0169 revised): the candidate
  // pair's shape — shell-less resources; each owns its full-staff gate.
  route(
    "org/settings/connections/google-calendar/start",
    "routes/org-settings-connections-google-calendar-start.tsx",
  ),
  route(
    "org/settings/connections/google-calendar/callback",
    "routes/org-settings-connections-google-calendar-callback.tsx",
  ),
  // The availability grid's on-demand calendar busy read (ADR-0169) — the
  // window is re-asked per view, nothing persisted.
  route("api/availability-busy", "routes/api-availability-busy.tsx"),
  // The staff calendar's busy read: the same window contract under
  // the full-staff gate.
  route("api/org-availability-busy", "routes/api-org-availability-busy.tsx"),
  // The PWA manifest is generated so theme/background colors follow the resolved instance brand;
  // anonymous by design, like the static file it replaces.
  route("site.webmanifest", "routes/site-webmanifest.tsx"),
  // RFC 8414 authorization-server metadata for the MCP OAuth flow, one
  // document per realm; anonymous, CORS-open, request-derived issuer. Two
  // authorization servers share one origin, so each issuer carries its
  // realm's mount path (`<origin>/api/auth`, `<origin>/api/org-auth`) and its
  // metadata lives at the RFC 8414 path-insertion form. The address without
  // a path suffix belongs to no issuer and answers 404.
  route(
    ".well-known/oauth-authorization-server/api/auth",
    "routes/well-known-oauth-authorization-server.tsx",
  ),
  route(
    ".well-known/oauth-authorization-server/api/org-auth",
    "routes/well-known-oauth-authorization-server-org.tsx",
  ),
  route("profile/export", "routes/profile-export.tsx"),
  // The materials-inclusive self-export zip (ADR-0159): the JSON
  // Resume projection above stays byte-identical; this sibling adds the
  // stored originals + manifest.
  route("profile/export/archive", "routes/profile-export-archive.tsx"),
  // The materials shelf's open/download redirect: candidate-only, owner-scoped, 302 to a short-TTL
  // presigned GET; every non-owned/absent target answers one identical 404.
  route("profile/materials/:sourceId/file", "routes/profile-material-file.tsx"),
  // Confirmed interview slot ICS download — realm-shared; the loader owns the realm branch and
  // resolves ownership server-side (candidate = the slot's own person, staff = the slot's organization).
  route("interview-slots/:slotId/calendar.ics", "routes/interview-slot-ics.tsx"),
  // Live-count fetcher target for the job brief's fit count (the facet
  // predicate survives ADR-0134 as an internal read). The loader owns the
  // staff gate; this static segment takes precedence over `:personId`.
  route("candidates/count", "routes/candidates-count.tsx"),
  // The employer-side material open/download redirect (ADR-0159):
  // staff-only, gate re-judged in the choke, every serve appends its
  // viewed/downloaded disclosure row BEFORE the 302; closed/foreign/absent
  // targets answer one identical 404.
  route("candidates/:personId/materials/:sourceId/open", "routes/candidate-material-open.tsx"),
  // Where a résumé row of the evaluation page's details panel opens: the panel's own entrance
  // (the request is visible to the
  // session and the person is among its items — the evaluator seat included),
  // then the same choke as the route above — gate re-judged, the
  // viewed/downloaded row appended before anything is served; every refusal
  // answers one identical 404.
  route(
    "evaluation-requests/:requestId/candidates/:personId/materials/:sourceId/open",
    "routes/evaluation-request-material-open.tsx",
  ),
  // The proposal picker's material: the candidate detail page's
  // picker rows as a resource, read once when a matched candidate's card or
  // band row opens its picker; the loader owns the full-staff gate.
  route("candidates/:personId/proposal-options", "routes/candidate-proposal-options.tsx"),
  route("jobs/:jobId/jsonld", "routes/job-jsonld.tsx"),
  // The decision surfaces' parallel-reference read: posting + brief
  // for the stacked reference SlideOver, fetched only when a staff member
  // deliberately opens it. Loader-only; records nothing (not ranked exposure).
  route("jobs/:jobId/reference", "routes/job-reference.tsx"),
  // Shared visual-regression target for primitives: no loader and fictional data only.
  route("styleguide", "routes/styleguide.tsx"),
  // The anonymous public page of one job (ADR-0082): outside both shells, no
  // session read, one 404 for every ineligible arm; the head carries the
  // Google JobPosting JSON-LD, the self canonical and the OG card from the
  // same public model the body renders.
  // The anonymous index of the listed jobs: the public site's job entrance
  // over the same judgement's page read, paged by `?page=N` — no session, no
  // JSON-LD, `no-store`; the static path precedes `:jobId`.
  route("public/jobs", "routes/public-jobs.tsx"),
  route("public/jobs/:jobId", "routes/public-job.tsx"),
  // The jobs sitemap: the index of keyset pages and one page per boundary
  // key, listing only the jobs the ONE public judgement calls `public` right
  // now — anonymous XML resources, no session, `no-store`. The host-local
  // robots resource advertises this already-deployed feed.
  route("robots.txt", "routes/robots.tsx"),
  route("sitemap-jobs.xml", "routes/sitemap-jobs.tsx"),
  route("sitemap-jobs/*", "routes/sitemap-jobs-page.tsx"),
  // The host's IndexNow key file, named after the key: production answers the
  // key as plain text at `/<key>.txt` and nowhere else; every other root
  // `<name>.txt` no route above or static file takes — the fixed
  // `/indexnow-key.txt` included — is a bodiless 404. No session, no database.
  route(":indexNowKey.txt", "routes/indexnow-key.tsx"),
  // Catch-all LAST: unknown paths render a real 404 instead of an unhandled router error.
  route("*", "routes/not-found.tsx"),
] satisfies RouteConfig;

// The table the build uses. A build pointed at an EE web module by
// `MW_EE_WEB_MODULE` joins that module's routes to the core table; any other
// build's table is `coreRoutes` itself (see ../edition-web-routes.ts). The
// module is read while this file is evaluated — the top-level await — so
// whatever evaluates the file has the whole table, or the refusal, when the
// evaluation ends. Line comments, like the rest of this file: a block
// comment's closing mark after a splat path reads as one long comment to a
// reader that strips them by pattern.
//
// `editionWebRoutes` is the module's routes as this evaluation read them.
// vite.config.ts evaluates this file once, through ./edition-web-module.ts,
// and states the build's fact from that evaluation's entries: the ones it
// has seen compose with the core table.
export const editionWebRoutes = await readEditionWebRoutes(process.env);

export default composeEditionRoutes(coreRoutes, editionWebRoutes) satisfies RouteConfig;
