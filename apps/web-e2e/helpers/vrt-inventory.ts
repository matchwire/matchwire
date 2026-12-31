import type { BrowserContextOptions } from "@playwright/test";
import type { VrtProjectTheme, VrtViewport } from "./vrt-projects.ts";
import {
  VRT_2FA_ON_STORAGE_STATE,
  seedVrtCandidateWorld,
  seedVrtFindWorld,
  seedVrtWorld,
  VRT_ADVANCE_CANDIDACY_ID,
  seedVrtSearchWorld,
  VRT_CANDIDATE_STORAGE_STATE,
  VRT_CAND_CANDIDACY_ID,
  VRT_CAND_JOB_APPLY_ID,
  VRT_CAND_JOB_ENGAGEMENT_ID,
  VRT_CONSENT_QUERY,
  VRT_EVAL_CANDIDATE_ID,
  VRT_EVAL_REQUEST_ID,
  VRT_EVALUATOR_STORAGE_STATE,
  VRT_FIND_CANDIDACY_ID,
  VRT_FIND_JOB_CLOSED_ID,
  VRT_FIND_JOB_ID,
  VRT_FIND_JOB_PAUSED_ID,
  VRT_FIND_PERSON_MAIN_ID,
  VRT_FIND_POOL_ID,
  VRT_FIND_STORAGE_STATE,
  VRT_JOB_FULL_ROOM_ID,
  VRT_ONBOARDING_MATERIAL_STORAGE_STATE,
  VRT_ONBOARDING_STORAGE_STATE,
  VRT_ORG_ADMIN_STORAGE_STATE,
  VRT_ORG_CONSENT_QUERY,
  VRT_REPLY_THREAD_ID,
  VRT_SEARCH_STORAGE_STATE,
  VRT_SRCH_AGREED_THREAD_ID,
  VRT_SRCH_JOB_DETAIL_ID,
  VRT_SRCH_THREAD_ID,
  VRT_STORAGE_STATE,
  VRT_THREAD_ID,
} from "./vrt-seed.ts";
import { VRT_LEGAL_PORT } from "./vrt-legal.ts";

/**
 * Shared, deterministic browser-audit inventory.
 *
 * VRT owns the seeded worlds and captured sessions. The axe lane deliberately
 * selects stable pages from that same inventory instead of growing a second
 * route/auth fixture. Keep page-only visual preparation and masks in the VRT
 * spec; only cross-lane inputs belong here.
 */
export const VRT_LOCALE = { locale: "en-US", timezoneId: "Asia/Tokyo" } as const;

export const VRT_PROJECTS = [
  {
    name: "desktop-light",
    viewport: "desktop",
    theme: "light",
  },
  {
    name: "desktop-dark",
    viewport: "desktop",
    theme: "dark",
  },
  {
    name: "mobile-light",
    viewport: "mobile",
    theme: "light",
  },
  {
    name: "mobile-dark",
    viewport: "mobile",
    theme: "dark",
  },
  // 768×1024: the visual lane's opt-in width — only the pages that
  // mark `tablet` in pages.vrt.spec.ts shoot it, in light only, so it has no
  // dark project (ADR-0097); the axe lane filters the projects by
  // AXE_VIEWPORTS and never runs here.
  {
    name: "tablet-light",
    viewport: "tablet",
    theme: "light",
  },
] as const satisfies readonly { name: string; viewport: VrtViewport; theme: VrtProjectTheme }[];

export type VrtTheme = (typeof VRT_PROJECTS)[number]["theme"];

function vrtProject(projectName: string) {
  const project = VRT_PROJECTS.find((entry) => entry.name === projectName);
  if (!project) {
    throw new Error(`unknown VRT project: ${projectName}`);
  }
  return project;
}

export function themeForProject(projectName: string): VrtTheme {
  return vrtProject(projectName).theme;
}

export function viewportForProject(projectName: string): VrtViewport {
  return vrtProject(projectName).viewport;
}

/** No session at all: the anonymous realm's storage state (an object, so no capture step exists for it). */
const ANONYMOUS_STORAGE_STATE: Exclude<BrowserContextOptions["storageState"], string | undefined> =
  { cookies: [], origins: [] };

export const VRT_STABLE_REALMS = {
  staff: {
    seed: seedVrtWorld,
    storageState: VRT_STORAGE_STATE,
  },
  candidate: {
    seed: seedVrtCandidateWorld,
    storageState: VRT_CANDIDATE_STORAGE_STATE,
  },
  // The unonboarded candidate WITH material: the same candidate
  // world (global setup seeds realms by name, so this runs it no second
  // time), a different captured session — the two onboarding footers' note
  // arms, which no onboarded persona can render.
  onboardingMaterial: {
    seed: seedVrtCandidateWorld,
    storageState: VRT_ONBOARDING_MATERIAL_STORAGE_STATE,
  },
  // The unonboarded candidate with NO material: the bare onboarding faces
  // (`/ready`, and the two footers' "set it later" arms). Same world as
  // `candidate`, a different captured session.
  onboarding: {
    seed: seedVrtCandidateWorld,
    storageState: VRT_ONBOARDING_STORAGE_STATE,
  },
  // The search world's seeker: the browse, job, conversation and asked-fact
  // faces. Global setup seeds this world by name after the candidate one.
  search: {
    seed: seedVrtSearchWorld,
    storageState: VRT_SEARCH_STORAGE_STATE,
  },
  // Signed OUT by construction: the anonymous public job page is
  // the find world's listed job read with no session at all — an empty
  // storage state, never a captured one. Its world is seeded by name in
  // global setup like the other find-world faces.
  anonymous: {
    seed: seedVrtFindWorld,
    storageState: ANONYMOUS_STORAGE_STATE,
  },
  // The staff world's admin seat (Saburo Sato): the org chapter's admin-only
  // faces, which the staff session's member cannot open. Same world as
  // `staff`, so global setup seeds it no second time.
  orgAdmin: {
    seed: seedVrtWorld,
    storageState: VRT_ORG_ADMIN_STORAGE_STATE,
  },
  // The find world's signed-in staff: the candidacy room the pipeline opens.
  find: {
    seed: seedVrtFindWorld,
    storageState: VRT_FIND_STORAGE_STATE,
  },
  // The candidate with belongings (“Yu Ono”): the second factor on, passkeys,
  // connected AIs, calendar connections and a browser that receives push —
  // the settings rows the seed candidate's tabs cannot draw. Same world as
  // `candidate`, a different captured session.
  equipped: {
    seed: seedVrtCandidateWorld,
    storageState: VRT_2FA_ON_STORAGE_STATE,
  },
  // The staff world's evaluator seat: the full-staff gate's 403, the one
  // error face the VRT shoots without an interaction. Same world as `staff`,
  // so global setup seeds it no second time.
  evaluator: {
    seed: seedVrtWorld,
    storageState: VRT_EVALUATOR_STORAGE_STATE,
  },
} as const;

export type VrtStableRealm = keyof typeof VRT_STABLE_REALMS;

/**
 * Interaction-free pages already rendered by the real-page VRT.
 * Each entry is scanned by axe in every VRT project (light/dark ×
 * desktop/mobile). The `slug` is the VRT page slug so either lane
 * renaming/removing a target becomes a typed edit to this one list. A face
 * that carries an axe finding today is NOT listed here: the ledger is
 * shrink-only, so the PR that fixes the finding is the one that adds the face.
 * A `modal: true` face settles on exactly one open dialog instead of none; a
 * `viewports` list narrows a face to the viewports that are finding-free today,
 * and the PR that fixes the finding at the other viewport removes the list.
 */
export const VRT_STABLE_SCAN_TARGETS = [
  { id: "staff-company", realm: "staff", slug: "company", url: "/company" },
  { id: "staff-inbox", realm: "staff", slug: "inbox", url: "/messages" },
  { id: "staff-evaluate", realm: "staff", slug: "evaluate", url: "/evaluation-requests" },
  { id: "staff-org-ready", realm: "staff", slug: "org-ready", url: "/org/ready" },
  {
    id: "staff-job-public-preview",
    realm: "staff",
    slug: "job-public-preview",
    url: `/jobs/${VRT_JOB_FULL_ROOM_ID}/public-preview`,
  },
  { id: "staff-org-home", realm: "staff", slug: "home", url: "/org" },
  // The job ledger's three state lenses: one route, a link rail (`LinkTabs`)
  // and no tab panel — the face the Radix `aria-controls` finding lived on.
  { id: "staff-jobs-open", realm: "staff", slug: "jobs-list", url: "/jobs" },
  { id: "staff-jobs-draft", realm: "staff", slug: "jobs-list-draft", url: "/jobs?tab=draft" },
  { id: "staff-jobs-closed", realm: "staff", slug: "jobs-list-closed", url: "/jobs?tab=closed" },
  { id: "staff-jobs-new", realm: "staff", slug: "jobs-new", url: "/jobs/new" },
  { id: "staff-job-room", realm: "staff", slug: "job-room", url: `/jobs/${VRT_JOB_FULL_ROOM_ID}` },
  {
    id: "staff-job-pipeline",
    realm: "staff",
    slug: "job-pipeline",
    url: `/jobs/${VRT_JOB_FULL_ROOM_ID}/pipeline`,
  },
  {
    id: "staff-job-brief",
    realm: "staff",
    slug: "brief",
    url: `/jobs/${VRT_JOB_FULL_ROOM_ID}/brief`,
  },
  {
    id: "staff-job-settings-seat",
    realm: "staff",
    slug: "job-settings-seat-armed",
    url: `/jobs/${VRT_JOB_FULL_ROOM_ID}/settings?panel=seat`,
  },
  // The two aspect-list panels: rows of a sibling handle and edit button
  // (the face the nested-interactive finding lived on).
  {
    id: "staff-job-settings-doc-eval",
    realm: "staff",
    slug: "job-settings-doc-eval",
    url: `/jobs/${VRT_JOB_FULL_ROOM_ID}/settings?panel=doc-eval`,
  },
  {
    id: "staff-job-settings-interview-eval",
    realm: "staff",
    slug: "job-settings-interview-eval",
    url: `/jobs/${VRT_JOB_FULL_ROOM_ID}/settings?panel=interview-eval`,
  },
  { id: "staff-decisions", realm: "staff", slug: "decisions-staff", url: "/org/decisions" },
  {
    id: "staff-decisions-reply-tab",
    realm: "staff",
    slug: "decisions-chat",
    url: "/org/decisions?tab=reply",
  },
  {
    id: "staff-decisions-advance",
    realm: "staff",
    slug: "decisions-advance",
    url: `/org/decisions/advance/${VRT_ADVANCE_CANDIDACY_ID}`,
  },
  {
    id: "staff-decisions-reply",
    realm: "staff",
    slug: "decisions-reply",
    url: `/org/decisions/reply/${VRT_REPLY_THREAD_ID}`,
  },
  { id: "staff-calendar", realm: "staff", slug: "availability", url: "/org/calendar" },
  { id: "staff-report", realm: "staff", slug: "report", url: "/report" },
  { id: "staff-inbox-thread", realm: "staff", slug: "thread", url: `/messages/${VRT_THREAD_ID}` },
  {
    id: "staff-evaluate-detail",
    realm: "staff",
    slug: "evaluate-detail",
    url: `/evaluation-requests/${VRT_EVAL_REQUEST_ID}`,
  },
  // The staff settings modal's six tabs, deep-linked over the company page:
  // the scan covers the whole document with the dialog open.
  {
    id: "staff-settings-account",
    realm: "staff",
    slug: "staff-settings-modal-account",
    url: "/company?settings=account",
    modal: true,
  },
  {
    id: "staff-settings-security",
    realm: "staff",
    slug: "staff-settings-modal-security",
    url: "/company?settings=security",
    modal: true,
  },
  {
    id: "staff-settings-data",
    realm: "staff",
    slug: "staff-settings-modal-data",
    url: "/company?settings=data",
    modal: true,
  },
  {
    id: "staff-settings-notifications",
    realm: "staff",
    slug: "staff-settings-modal-notifications",
    url: "/company?settings=notifications",
    modal: true,
  },
  {
    id: "staff-settings-connections",
    realm: "staff",
    slug: "staff-settings-modal-connections",
    url: "/company?settings=connections",
    modal: true,
  },
  {
    id: "staff-settings-ai",
    realm: "staff",
    slug: "staff-settings-modal-ai",
    url: "/company?settings=ai",
    modal: true,
  },
  // The slide-over open over its list, deep-linked: the pinned band and the
  // panel body are scanned with the page behind them. The decision panel and
  // the evaluator's blind projection here, the candidate panel over the job
  // room in the find world below.
  {
    id: "staff-decisions-panel",
    realm: "staff",
    slug: "decisions-panel",
    url: `/org/decisions?panel=advance:${VRT_ADVANCE_CANDIDACY_ID}`,
    modal: true,
  },
  {
    id: "staff-evaluate-panel",
    realm: "staff",
    slug: "evaluate-panel",
    url: `/evaluation-requests/${VRT_EVAL_REQUEST_ID}?open=${VRT_EVAL_CANDIDATE_ID}`,
    modal: true,
  },
  {
    // The staff consent screen, permission list closed: the same card as the
    // candidate's below, with the employer's own rows and copy.
    id: "staff-org-oauth-consent",
    realm: "staff",
    slug: "org-oauth-consent",
    url: `/org/oauth/consent?${VRT_ORG_CONSENT_QUERY}`,
    settleTestId: "entrance-frame",
  },
  { id: "admin-org-auth", realm: "orgAdmin", slug: "org-auth", url: "/org/auth" },
  { id: "admin-org-profile", realm: "orgAdmin", slug: "org", url: "/org/profile" },
  // The members page's two lists under one link rail (`LinkTabs`).
  { id: "admin-org-members", realm: "orgAdmin", slug: "org-members", url: "/org/members" },
  {
    id: "admin-org-members-invites",
    realm: "orgAdmin",
    slug: "org-members-invites",
    url: "/org/members?tab=invites",
  },
  // The staff settings tabs for the admin with belongings, in the shape a
  // staff member with rows meets — the member's six tabs above are the shape
  // of a person with nothing yet. Security and AI draw on the community
  // server; the calendar and import source rows and the notification
  // switches need a calendar client, the two import sources' clients, a
  // mailer and push keys, which only the legal arm's server carries, so
  // those two open there by absolute URL.
  {
    // Three passkey rows, one named with a single unbroken word.
    id: "admin-settings-security",
    realm: "orgAdmin",
    slug: "staff-settings-equipped-security",
    url: "/org/profile?settings=security",
    modal: true,
  },
  {
    // Two connected AIs, each with its date and its revoke button.
    id: "admin-settings-ai",
    realm: "orgAdmin",
    slug: "staff-settings-equipped-ai",
    url: "/org/profile?settings=ai",
    modal: true,
  },
  {
    // Two calendar rows and two import source rows: of each, a live one
    // (one button) and one whose grant died (two buttons).
    id: "admin-settings-connections",
    realm: "orgAdmin",
    slug: "staff-settings-equipped-connections",
    url: `http://localhost:${VRT_LEGAL_PORT}/org/profile?settings=connections`,
    modal: true,
  },
  {
    // The email and push switches, and the row of a browser that receives push.
    id: "admin-settings-notifications",
    realm: "orgAdmin",
    slug: "staff-settings-equipped-notifications",
    url: `http://localhost:${VRT_LEGAL_PORT}/org/profile?settings=notifications`,
    modal: true,
  },
  {
    // The import rail's external-source column, drawn only by a server that
    // carries an import source's client: Google Drive whose grant died (its
    // chip and the way to the settings) and a live Notion (its pick button).
    // `staff-jobs-new` is the same page on the community server, without the
    // column. No picture is taken of it: the three walks read its boxes.
    id: "admin-jobs-new-sources",
    realm: "orgAdmin",
    slug: "jobs-new-sources",
    url: `http://localhost:${VRT_LEGAL_PORT}/jobs/new`,
  },
  {
    id: "find-candidacy-room",
    realm: "find",
    slug: "candidacy-room",
    url: `/jobs/${VRT_FIND_JOB_ID}/pipeline/${VRT_FIND_CANDIDACY_ID}`,
  },
  {
    id: "find-candidate-room",
    realm: "find",
    slug: "candidate-room",
    url: `/candidates/${VRT_FIND_PERSON_MAIN_ID}?job=${VRT_FIND_JOB_ID}`,
  },
  {
    id: "find-job-room-panel",
    realm: "find",
    slug: "job-room-panel",
    url: `/jobs/${VRT_FIND_JOB_ID}?panel=${VRT_FIND_PERSON_MAIN_ID}`,
    modal: true,
  },
  {
    // The talent pool detail: the member rows with the intent chip
    // the reflow lane first reddened at 320.
    id: "find-pool-detail",
    realm: "find",
    slug: "pool-detail",
    url: `/pools/${VRT_FIND_POOL_ID}`,
  },
  {
    // The shared error face (`ErrorFace`) as the evaluator meets the
    // full-staff gate: its way back is the one pressable target on the face.
    id: "evaluator-forbidden",
    realm: "evaluator",
    slug: "forbidden-evaluator",
    url: "/jobs",
  },
  {
    // The staff consent screen as a person in the evaluator seat reads it:
    // the same signed ask as `staff-org-oauth-consent`, drawn with that
    // seat's own lines and the one group of its permissions.
    id: "evaluator-org-oauth-consent",
    realm: "evaluator",
    slug: "org-oauth-consent-evaluator",
    url: `/org/oauth/consent?${VRT_ORG_CONSENT_QUERY}`,
    settleTestId: "entrance-frame",
  },
  { id: "candidate-decisions", realm: "candidate", slug: "decisions", url: "/decisions" },
  { id: "candidate-conditions", realm: "candidate", slug: "conditions", url: "/conditions" },
  { id: "candidate-profile", realm: "candidate", slug: "profile", url: "/profile" },
  {
    // The unonboarded /profile with one work entry: the note + solid Next footer.
    id: "onboarding-material-profile",
    realm: "onboardingMaterial",
    slug: "profile-onboarding-material",
    url: "/profile",
  },
  {
    // The unonboarded /conditions with one desired location: the note + solid Start footer.
    id: "onboarding-material-conditions",
    realm: "onboardingMaterial",
    slug: "conditions-onboarding-located",
    url: "/conditions",
  },
  {
    // The anonymous public job page: shell-less, settles on its own chrome beacon.
    id: "anonymous-public-job",
    realm: "anonymous",
    slug: "public-job",
    url: `/public/jobs/${VRT_FIND_JOB_ID}`,
    settleTestId: "public-chrome",
  },
  {
    // The anonymous index (D-083): the same chrome, the find world's one listed job as one card.
    id: "anonymous-public-jobs-index",
    realm: "anonymous",
    slug: "public-jobs-index",
    url: "/public/jobs",
    settleTestId: "public-chrome",
  },
  {
    // The 410 face (D-084): a permitted job whose seat closed.
    id: "anonymous-public-job-closed",
    realm: "anonymous",
    slug: "public-job-closed",
    url: `/public/jobs/${VRT_FIND_JOB_CLOSED_ID}`,
    settleTestId: "public-chrome",
  },
  {
    // The 200 noindex face: a permitted job taken off the market.
    id: "anonymous-public-job-paused",
    realm: "anonymous",
    slug: "public-job-paused",
    url: `/public/jobs/${VRT_FIND_JOB_PAUSED_ID}`,
    settleTestId: "public-chrome",
  },
  {
    // The candidate's own job page on a closed seat: the same face with the one hand.
    id: "candidate-search-job-closed",
    realm: "candidate",
    slug: "search-job-closed",
    url: `/search/${VRT_CAND_JOB_APPLY_ID}`,
  },
  {
    id: "candidate-oauth-consent",
    realm: "candidate",
    slug: "oauth-consent",
    url: `/oauth/consent?${VRT_CONSENT_QUERY}`,
    settleTestId: "entrance-frame",
  },
  {
    // The candidate entrance reached from the public job (D-082):
    // signed out, the find world's listed job named above the card and the
    // way back below it.
    id: "anonymous-signin-job-context",
    realm: "anonymous",
    slug: "signin-job-context",
    url: `/signin?returnTo=${encodeURIComponent(`/search/${VRT_FIND_JOB_ID}`)}`,
    settleTestId: "entrance-frame",
  },
  {
    // The legal consent face, first-consent arm (D-085): the
    // legal arm's server by absolute URL (the community server has no such
    // face), “Hanako Test” with no ledger row at all.
    id: "candidate-legal-notice-first",
    realm: "candidate",
    slug: "legal-notice-first",
    url: `http://localhost:${VRT_LEGAL_PORT}/legal-notice?returnTo=%2Fprofile`,
    settleTestId: "entrance-frame",
  },
  {
    // The same face's revision arm (consent mode): “Soroi Mori” holds rows at a
    // superseded identifier and the terms document is RECONSENT-flagged, so
    // the summary band, the kicker, the effective dates and the box all draw.
    id: "onboarding-material-legal-notice-revision",
    realm: "onboardingMaterial",
    slug: "legal-notice-revision-consent",
    url: `http://localhost:${VRT_LEGAL_PORT}/legal-notice?returnTo=%2Fprofile`,
    settleTestId: "entrance-frame",
  },
  // The candidate-side faces the real-page VRT shoots without an interaction.
  // Their moving dates are masked in the shots; axe and the census read rules
  // and boxes, never pixels, so nothing is hidden here.
  { id: "candidate-home", realm: "candidate", slug: "home-candidate", url: "/" },
  {
    id: "candidate-decide",
    realm: "candidate",
    slug: "decide",
    url: `/decisions/slot/${VRT_CAND_CANDIDACY_ID}`,
  },
  {
    id: "candidate-engagement",
    realm: "candidate",
    slug: "engagement",
    url: `/engagements/${VRT_CAND_JOB_ENGAGEMENT_ID}`,
  },
  { id: "candidate-reports", realm: "candidate", slug: "reports", url: "/reports" },
  { id: "candidate-privacy", realm: "candidate", slug: "privacy", url: "/privacy" },
  {
    id: "candidate-privacy-history",
    realm: "candidate",
    slug: "privacy-history",
    url: "/privacy/history",
  },
  // The candidate settings modal's seven tabs, deep-linked over the privacy
  // page like their VRT shots: the scan covers the whole document with the
  // dialog open, in the shape the tab's own read draws.
  {
    id: "candidate-settings-account",
    realm: "candidate",
    slug: "settings-modal-account",
    url: "/privacy?settings=account",
    modal: true,
  },
  {
    id: "candidate-settings-notifications",
    realm: "candidate",
    slug: "settings-modal-notifications",
    url: "/privacy?settings=notifications",
    modal: true,
  },
  {
    id: "candidate-settings-connections",
    realm: "candidate",
    slug: "settings-modal-connections",
    url: "/privacy?settings=connections",
    modal: true,
  },
  {
    id: "candidate-settings-ai",
    realm: "candidate",
    slug: "settings-modal-ai",
    url: "/privacy?settings=ai",
    modal: true,
  },
  {
    id: "candidate-settings-coordinator",
    realm: "candidate",
    slug: "settings-modal-coordinator",
    url: "/privacy?settings=coordinator",
    modal: true,
  },
  {
    id: "candidate-settings-security",
    realm: "candidate",
    slug: "settings-modal-security",
    url: "/privacy?settings=security",
    modal: true,
  },
  {
    id: "candidate-settings-data",
    realm: "candidate",
    slug: "settings-modal-data",
    url: "/privacy?settings=data",
    modal: true,
  },
  // The same tabs for the candidate with belongings, in the shape a person
  // with rows meets. Security and AI draw on the community server; the
  // calendar rows and the notification switches need a configured calendar
  // client, mailer and push keys, which only the legal arm's server carries,
  // so those two open there by absolute URL.
  {
    // Two-factor authentication on (the disable button) and three passkey rows.
    id: "equipped-settings-security",
    realm: "equipped",
    slug: "settings-2fa-enabled",
    url: "/privacy?settings=security",
    modal: true,
  },
  {
    // Two connected AIs, each with its date and its revoke button.
    id: "equipped-settings-ai",
    realm: "equipped",
    slug: "settings-equipped-ai",
    url: "/privacy?settings=ai",
    modal: true,
  },
  {
    // A live calendar row (one button) and one whose grant died (two buttons).
    id: "equipped-settings-connections",
    realm: "equipped",
    slug: "settings-equipped-connections",
    url: `http://localhost:${VRT_LEGAL_PORT}/privacy?settings=connections`,
    modal: true,
  },
  {
    // The email and push switches, and the row of a browser that receives push.
    id: "equipped-settings-notifications",
    realm: "equipped",
    slug: "settings-equipped-notifications",
    url: `http://localhost:${VRT_LEGAL_PORT}/privacy?settings=notifications`,
    modal: true,
  },
  { id: "search-browse", realm: "search", slug: "search", url: "/search" },
  {
    id: "search-interests",
    realm: "search",
    slug: "search-interests",
    url: "/search?tab=interests",
  },
  {
    id: "search-job",
    realm: "search",
    slug: "search-job",
    url: `/search/${VRT_SRCH_JOB_DETAIL_ID}`,
  },
  {
    id: "search-conversation",
    realm: "search",
    slug: "conversation",
    url: `/conversations/${VRT_SRCH_THREAD_ID}`,
  },
  {
    id: "search-conversation-agreement",
    realm: "search",
    slug: "conversation-agreement",
    url: `/conversations/${VRT_SRCH_AGREED_THREAD_ID}`,
  },
  {
    id: "search-decisions-fact",
    realm: "search",
    slug: "decisions-asked-fact",
    url: "/decisions?tab=fact",
  },
  { id: "onboarding-ready", realm: "onboarding", slug: "ready", url: "/ready" },
  { id: "onboarding-profile", realm: "onboarding", slug: "profile-onboarding", url: "/profile" },
  {
    id: "onboarding-conditions",
    realm: "onboarding",
    slug: "conditions-onboarding",
    url: "/conditions",
  },
] as const satisfies readonly {
  id: string;
  realm: VrtStableRealm;
  slug: string;
  url: string;
  settleTestId?: string;
  modal?: boolean;
  viewports?: readonly [VrtViewport, ...VrtViewport[]];
}[];

/** Whether axe scans `target` at `viewport`: every viewport unless the face narrows itself. */
export function scansViewport(target: VrtStableScanTarget, viewport: VrtViewport): boolean {
  // Read through the declared shape rather than the inventory's literal
  // union: with no narrowed face listed today the union has no `viewports`
  // member, and the next narrowed face must still be honoured.
  const narrowed: readonly VrtViewport[] | undefined = (
    target as { viewports?: readonly VrtViewport[] }
  ).viewports;
  return narrowed === undefined || narrowed.includes(viewport);
}

export type VrtStableScanTarget = (typeof VRT_STABLE_SCAN_TARGETS)[number];
export type VrtStableScanTargetId = VrtStableScanTarget["id"];

export function stableScanTarget(id: VrtStableScanTargetId): VrtStableScanTarget {
  const target = VRT_STABLE_SCAN_TARGETS.find((entry) => entry.id === id);
  if (!target) {
    throw new Error(`unknown stable scan target: ${id}`);
  }
  return target;
}
