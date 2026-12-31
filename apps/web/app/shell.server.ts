import {
  countOpenDecisionsFor,
  getDb,
  getOrganization,
  getOrgMembership,
  getPersonName,
  getPersonOnboardedAt,
} from "@matchwire/db";
import { orgSettingsNavSeat } from "@matchwire/edition";
import { presignAvatarUrl } from "./avatar.server";
import { visibleEditionNavItems } from "./edition-web-nav.server";
import { documentPath } from "./lib/document-request";
import { isNewMatchingPaused } from "./matching-pause.server";
import { loadProfile } from "./profile.server";
import type { WebSession } from "./session.server";
import type { StaffSession } from "./staff-session.server";

/**
 * Lightweight shell reads shared by layout loaders and `/`, which composes its own shell.
 * `countOpenDecisionsFor` uses the same predicate as the queue's page/top reads, so badge and queue cannot drift.
 */

export interface StaffShellData {
  /** `persons.name` — the menu identity anchor; null degrades to the email. */
  name: string | null;
  email: string;
  /**
   * `organizations.name` — the third line of the menu's identity block, under name and email
   * (D-262). Required: a staff session always has its organization row (`getOrganization` throws
   * otherwise), so no "nameless organization" branch exists for the menu to draw.
   */
  orgName: string;
  /** Controls admin navigation visibility (ADR-0091); each route gate still enforces access. */
  isAdmin: boolean;
  /** Hides full-staff links for evaluators; `requireFullStaff` remains the access gate. */
  isEvaluator: boolean;
  /** Live decision count displayed as the home-item badge. */
  decisionCount: number;
  /**
   * Whether NEW matching is paused for the organization (zero balance, auto-replenish off, sales
   * enabled — ADR-0133), read ONCE per staff page: the badge counts no matched candidate while it
   * holds, and the home and `/org/decisions` loaders fold their matched faces on this same read.
   */
  matchingPaused: boolean;
  /**
   * Staff first-run onboarding completion (`org_memberships.onboarded_at !== null`). When
   * false, shell and home loaders restore the linear flow. A missing membership still reads as true:
   * `requireFullStaff`, the staff home and the decision list answer that session 403 (ADR-0185),
   * but this derivation is reached from the shell that renders that 403, and holding the gate open
   * there would misroute the refusal into an onboarding redirect.
   */
  onboarded: boolean;
  /** Presigned self-read avatar URL (ADR-0157, staff), or null = the initials chip. */
  avatarUrl: string | null;
  /**
   * The routes of the items an EE module added to the organization settings'
   * navigation that this viewer is shown, in the module's order; the rail
   * renders those items after the core tabs. Empty in a build without a module.
   */
  editionNavItems: readonly string[];
}

export async function loadStaffShellData(session: StaffSession): Promise<StaffShellData> {
  const context = { organizationId: session.organizationId };
  // The badge's count folds the matched kind on the pause, so the count
  // waits for that one read; everything else runs beside them.
  const pauseRead = isNewMatchingPaused(session.organizationId);
  // The organization's name has one reader in the shell: the menu's identity
  // block's third line (D-262; the D-163 retirement of this read is overwritten
  // there). One organization-row read beside the membership read.
  const [membership, organization, matchingPaused, decisionCount, name, avatarUrl] =
    await Promise.all([
      getOrgMembership(getDb(), context, { personId: session.personId }),
      getOrganization(getDb(), context),
      pauseRead,
      pauseRead.then((paused) =>
        countOpenDecisionsFor(getDb(), context, session.personId, { matchingPaused: paused }),
      ),
      // The person's own name anchors the menu identity — a direct
      // settings-column read, like the candidate shell's onboarded flag.
      getPersonName(getDb(), session.personId),
      // The same person-seat presign the candidate shell renders (ADR-0157):
      // pill and account tab share one URL, refreshed together on save.
      presignAvatarUrl(session.personId),
    ]);
  const isAdmin = membership?.role === "admin";
  const isEvaluator = membership?.role === "evaluator";
  return {
    name,
    email: session.email,
    orgName: organization.name,
    isAdmin,
    isEvaluator,
    decisionCount,
    matchingPaused,
    avatarUrl,
    onboarded: membership === null || membership.onboardedAt !== null,
    // The module's own `visible` functions decide from the role; the core hands over nothing else.
    editionNavItems: await visibleEditionNavItems(orgSettingsNavSeat, { isAdmin, isEvaluator }),
  };
}

/**
 * Allowed paths during staff first-run onboarding — the employer mirror of
 * {@link isOnboardingAllowedPath}. Admins walk the two-step flow (`/company` → `/org/ready`), so
 * their allowlist includes the company page and its nested defaults editor; everyone else walks
 * the single connect step. Same `.data` normalization, same purity.
 */
export function isStaffOnboardingAllowedPath(pathname: string, isAdmin: boolean): boolean {
  const pagePath = documentPath(pathname);
  if (pagePath === "/org/ready") return true;
  return isAdmin && (pagePath === "/company" || pagePath === "/company/tell");
}

/**
 * The viewer's first step, where the staff onboarding gate redirects an out-of-allowlist request;
 * the gate attaches the refused page as `returnTo` (`staffFirstRunLocation`).
 */
export function staffOnboardingStartPath(isAdmin: boolean): string {
  return isAdmin ? "/company" : "/org/ready";
}

/**
 * Allowed paths during first-run onboarding. An incomplete candidate who leaves the linear three-step flow
 * (`/profile` → `/conditions` → `/ready`) is redirected to `/profile`, the page they asked for riding along
 * as `returnTo` (`candidateOnboardingLocation`); retired-URL stubs outside this set
 * (`/settings/conditions`, …) bounce there too — the shell gate answers before a child stub's 301 on a
 * document request. Conditions uses a prefix match so nested continuations keep step 2.
 * Pure, so it can be verified without a browser.
 *
 * Single-fetch data requests append `.data` to the page path (`/profile` client transition =
 * `GET /profile.data`). Normalize that suffix (`documentPath` in `lib/document-request.ts`) before testing
 * the allowlist; otherwise even an allowed client transition redirects and loops `/profile.data` → 302 →
 * `/profile.data`.
 */
export function isOnboardingAllowedPath(pathname: string): boolean {
  const pagePath = documentPath(pathname);
  return (
    pagePath === "/profile" ||
    pagePath === "/ready" ||
    pagePath === "/conditions" ||
    pagePath.startsWith("/conditions/")
  );
}

export interface CandidateShellData {
  /** `persons.name` (profile basics), or `null` when unreadable. */
  name: string | null;
  /** Menu-header email from the better-auth session. */
  email: string;
  /**
   * First-run onboarding completion (`persons.onboarded_at !== null`). When false, shell, home, and `/ready`
   * loaders restore the linear flow.
   */
  onboarded: boolean;
  /** Presigned self-read avatar URL (ADR-0157), or null (ref-less / storage-less) = the initials chip. */
  avatarUrl: string | null;
}

/** `null` means the person is gone; the caller signs the stale session out. */
export async function loadCandidateShellData(
  session: WebSession,
): Promise<CandidateShellData | null> {
  const [record, onboardedAt, avatarUrl] = await Promise.all([
    loadProfile(session.personId),
    // Read the setting column directly; it is outside the `resume` contract and never bumps profile version.
    getPersonOnboardedAt(getDb(), session.personId),
    presignAvatarUrl(session.personId),
  ]);
  if (record === null) return null;
  return {
    name: record.resume.basics?.name ?? null,
    email: session.email,
    onboarded: onboardedAt !== null,
    avatarUrl,
  };
}
