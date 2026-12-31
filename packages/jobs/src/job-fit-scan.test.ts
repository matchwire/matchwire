import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { jobCriteriaInputDigest, jobFitInputDigest } from "@matchwire/db";
import { describe, expect, it } from "vitest";
import {
  FIT_EXPOSURE_SURFACES,
  FIT_EXPOSURE_WINDOW_DAYS,
  FIT_PAIR_SCAN_LIMIT,
  JOB_FIT_SCAN_CRON,
  JOB_FIT_SCAN_TASK,
} from "./job-fit-scan";

/**
 * The fit-scan's structural boundaries and the two digests' determinism —
 * the DB-free half; the behavioural run lives in
 * `job-fit-scan.integration.test.ts`.
 */

const here = dirname(fileURLToPath(import.meta.url));
const withoutComments = (source: string): string =>
  source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
const source = withoutComments(readFileSync(join(here, "job-fit-scan.ts"), "utf8"));

/** The scan judges what staff already sees; it never serves, shows, writes briefs, or messages. */
const FORBIDDEN = [
  ["matchPersonsForJob", "the scan reads the exposure LOG, never re-runs the engine"],
  ["recordShownImpressions", "a background run shows nothing to anyone (ADR-0072)"],
  ["recordImpressions", "a background run shows nothing to anyone (ADR-0072)"],
  ["saveJobBrief", "the brief is read-only here — deriving criteria never edits the source"],
  [
    "listCandidateProfilesPage",
    "no organization-wide profile scan — pairs come from candidacies, the log and standing interests",
  ],
  ["request(?:Access|Permission|Approval)", "a scan cannot seek more authority"],
  ["postMessage", "brief-derived text never leaves the employer realm"],
  // The judge's materials come from the organization's consent fold,
  // never from the raw document or its version table.
  ["persons", "the raw document is never read here — the fold's answer is the material (ADR-0200)"],
  ["profileVersions", "the version pin comes from the same fold read, not a second raw query"],
  ["candidateProfileSchema", "parsing the raw document is the choke's job, not the scan's"],
  ["projectCandidateProfile", "the projection is applied by the choke, never re-derived here"],
  [
    "getCandidateProfile",
    "the self read is the person's own surface — the organization read is the only door (ADR-0200)",
  ],
] as const;

describe("the fit-scan's boundaries", () => {
  for (const [name, why] of FORBIDDEN) {
    it(`never reaches for ${name} — ${why}`, () => {
      expect(source).not.toMatch(new RegExp(`\\b${name}\\b`));
    });
  }

  it("still finds the names it DOES use (the comment stripper did not eat the code)", () => {
    expect(source).toMatch(/\blistActiveCandidacyPairsForOrganization\b/);
    expect(source).toMatch(/\blistRecentMatchExposurePairs\b/);
    expect(source).toMatch(/\blistInterestedPairsForOrganization\b/);
    expect(source).toMatch(/\bgetCandidateProfileForOrganization\b/);
    expect(source).toMatch(/\bdisclosureLevel\b/);
    expect(source).toMatch(/\bupsertJobBriefCriteria\b/);
    expect(source).toMatch(/\bupsertJobFitReport\b/);
    expect(source).toMatch(/\btelemetrySettings\b/);
  });

  it("counts attempts, not successes — and carries no run-wide ceiling or deferral", () => {
    expect(source).toMatch(/judgeAttempts \+= 1/);
    expect(source).toMatch(/derivationAttempts \+= 1/);
    expect(source).not.toMatch(/PER_RUN\b/);
    expect(source).not.toMatch(/deferred|attemptsLeft|judgeCap|deriveCap|\bremaining\b/);
  });

  it("keeps the per-organization pair window an explicit constant — the one ceiling on a run's reach", () => {
    expect(FIT_PAIR_SCAN_LIMIT).toBe(500);
    expect(FIT_EXPOSURE_WINDOW_DAYS).toBe(14);
    expect([...FIT_EXPOSURE_SURFACES].sort()).toEqual([
      "decisions:matched-candidates",
      "mcp:matched-candidates",
      "web:candidate-match",
    ]);
  });

  it("schedules in the deep-night window at 19:30 UTC = 04:30 JST, on the task the monitor names", () => {
    expect(JOB_FIT_SCAN_TASK).toBe("agent:job_fit_scan");
    expect(JOB_FIT_SCAN_CRON).toBe("30 19 * * * agent:job_fit_scan ?priority=10");
  });
});

const criteria = [
  { id: "meet-1", kind: "meet" as const, text: "Can explain design decisions" },
  { id: "decline-1", kind: "decline" as const, text: "Seeking management only" },
];
const materials = [
  { kind: "profile" as const, ref: "profile:summary", text: "Seven years as an SRE." },
];

describe("the two digests (the short-circuit premise)", () => {
  it("jobCriteriaInputDigest: deterministic, and every input moves it", () => {
    const base = jobCriteriaInputDigest({ meetCriteria: "Meet", declineCriteria: "Decline" }, "ja");
    expect(jobCriteriaInputDigest({ meetCriteria: "Meet", declineCriteria: "Decline" }, "ja")).toBe(
      base,
    );
    expect(
      jobCriteriaInputDigest({ meetCriteria: "Meet again", declineCriteria: "Decline" }, "ja"),
    ).not.toBe(base);
    expect(jobCriteriaInputDigest({ meetCriteria: "Meet", declineCriteria: null }, "ja")).not.toBe(
      base,
    );
    expect(
      jobCriteriaInputDigest({ meetCriteria: "Meet", declineCriteria: "Decline" }, "en"),
    ).not.toBe(base);
  });

  it("jobFitInputDigest is deterministic and sensitive to criteria, materials, both versions, stage and locale", () => {
    const versions = { briefVersion: 2, profileVersion: 3, disclosureLevel: "full" as const };
    const base = jobFitInputDigest(criteria, materials, versions, "ja");
    expect(jobFitInputDigest(criteria, materials, versions, "ja")).toBe(base);
    expect(jobFitInputDigest(criteria.slice(0, 1), materials, versions, "ja")).not.toBe(base);
    expect(
      jobFitInputDigest(
        criteria,
        [{ kind: "profile", ref: "profile:summary", text: "Eight years as an SRE." }],
        versions,
        "ja",
      ),
    ).not.toBe(base);
    // Both pins refresh the statement even when the derived text is identical.
    expect(jobFitInputDigest(criteria, materials, { ...versions, briefVersion: 3 }, "ja")).not.toBe(
      base,
    );
    expect(
      jobFitInputDigest(criteria, materials, { ...versions, profileVersion: 4 }, "ja"),
    ).not.toBe(base);
    expect(
      jobFitInputDigest(criteria, materials, { ...versions, profileVersion: null }, "ja"),
    ).not.toBe(base);
    // The disclosure stage alone moves it: a basics-less profile
    // projects identical materials at both stages, and the reader refuses a
    // full-stamped report to an anonymous fold — the stage must re-stamp.
    expect(
      jobFitInputDigest(criteria, materials, { ...versions, disclosureLevel: "anonymous" }, "ja"),
    ).not.toBe(base);
    expect(jobFitInputDigest(criteria, materials, versions, "en")).not.toBe(base);
  });
});
