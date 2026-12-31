import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { CandidateProfile } from "./candidate";
import {
  CANDIDATE_MATCHING_NEEDS,
  deriveCandidateAgentRunState,
  deriveMatchingLens,
  deriveUnmetMatchingNeeds,
} from "./candidate-agent";
import { candidateProfileMatchReadiness } from "./candidate-profile-match-readiness";
import {
  deriveOpenToSideJob,
  deriveOpenToWork,
  MOBILITY_LEVELS,
  OPEN_TO_WORK_MOBILITY_LEVELS,
} from "./capture";
import { CANDIDATE_PROFILE_VERSION } from "./version";

const ONBOARDED = new Date("2026-07-01T00:00:00Z");

describe("deriveCandidateAgentRunState", () => {
  it("the full lens runs only with active intent, onboardedAt and profile material at every mobility level (AC1)", () => {
    for (const mobility of MOBILITY_LEVELS) {
      const open = (OPEN_TO_WORK_MOBILITY_LEVELS as readonly string[]).includes(mobility);
      expect(
        deriveCandidateAgentRunState({
          mobility,
          onboardedAt: ONBOARDED,
          hasProfileMaterial: true,
          hasDesiredLocations: true,
        }),
      ).toEqual(open ? { running: true, lens: "full" } : { running: false, reason: "intent_off" });
      expect(
        deriveCandidateAgentRunState({
          mobility,
          onboardedAt: null,
          hasProfileMaterial: true,
          hasDesiredLocations: true,
        }),
      ).toEqual({
        running: false,
        reason: open ? "no_material" : "intent_off",
      });
    }
  });

  it("side work alone selects side_job_only and active job search takes precedence with full", () => {
    expect(
      deriveCandidateAgentRunState({
        mobility: "not_looking",
        sideJobDesire: "open",
        onboardedAt: ONBOARDED,
        hasProfileMaterial: true,
        hasDesiredLocations: true,
      }),
    ).toEqual({ running: true, lens: "side_job_only" });
    expect(
      deriveCandidateAgentRunState({
        sideJobDesire: "open",
        onboardedAt: ONBOARDED,
        hasProfileMaterial: true,
        hasDesiredLocations: true,
      }),
    ).toEqual({ running: true, lens: "side_job_only" });
    expect(
      deriveCandidateAgentRunState({
        mobility: "open_to_move",
        sideJobDesire: "open",
        onboardedAt: ONBOARDED,
        hasProfileMaterial: true,
        hasDesiredLocations: true,
      }),
    ).toEqual({ running: true, lens: "full" });
    // not_open and deviant strings never open the side-job axis.
    for (const sideJobDesire of ["not_open", "", "open_to_side_job", null]) {
      expect(
        deriveCandidateAgentRunState({
          mobility: "not_looking",
          sideJobDesire,
          onboardedAt: ONBOARDED,
          hasProfileMaterial: true,
          hasDesiredLocations: true,
        }),
        String(sideJobDesire),
      ).toEqual({ running: false, reason: "intent_off" });
    }
  });

  it("both axes check intent before no_material including side work alone", () => {
    expect(
      deriveCandidateAgentRunState({
        mobility: "not_looking",
        sideJobDesire: "open",
        onboardedAt: null,
        hasProfileMaterial: true,
        hasDesiredLocations: true,
      }),
    ).toEqual({ running: false, reason: "no_material" });
    expect(
      deriveCandidateAgentRunState({
        mobility: "not_looking",
        sideJobDesire: "open",
        onboardedAt: ONBOARDED,
        hasProfileMaterial: false,
        hasDesiredLocations: true,
      }),
    ).toEqual({ running: false, reason: "no_material" });
    expect(
      deriveCandidateAgentRunState({
        mobility: "not_looking",
        sideJobDesire: "not_open",
        onboardedAt: null,
        hasProfileMaterial: false,
        hasDesiredLocations: true,
      }),
    ).toEqual({ running: false, reason: "intent_off" });
  });

  it("completed onboarding with active intent still yields no_material without assessment inputs", () => {
    for (const mobility of MOBILITY_LEVELS) {
      const open = (OPEN_TO_WORK_MOBILITY_LEVELS as readonly string[]).includes(mobility);
      expect(
        deriveCandidateAgentRunState({
          mobility,
          onboardedAt: ONBOARDED,
          hasProfileMaterial: false,
          hasDesiredLocations: true,
        }),
      ).toEqual({
        running: false,
        reason: open ? "no_material" : "intent_off",
      });
    }
  });

  it("treats an unset/absent intent as intent_off (fail closed)", () => {
    expect(
      deriveCandidateAgentRunState({
        onboardedAt: ONBOARDED,
        hasProfileMaterial: true,
        hasDesiredLocations: true,
      }),
    ).toEqual({
      running: false,
      reason: "intent_off",
    });
    expect(
      deriveCandidateAgentRunState({
        mobility: null,
        onboardedAt: ONBOARDED,
        hasProfileMaterial: true,
        hasDesiredLocations: true,
      }),
    ).toEqual({
      running: false,
      reason: "intent_off",
    });
    expect(
      deriveCandidateAgentRunState({ hasProfileMaterial: true, hasDesiredLocations: true }),
    ).toEqual({
      running: false,
      reason: "intent_off",
    });
  });

  it("never runs on an absent onboardedAt, whatever the intent and material", () => {
    for (const mobility of MOBILITY_LEVELS) {
      expect(
        deriveCandidateAgentRunState({
          mobility,
          hasProfileMaterial: true,
          hasDesiredLocations: true,
        }).running,
      ).toBe(false);
      expect(
        deriveCandidateAgentRunState({
          mobility,
          sideJobDesire: "open",
          hasProfileMaterial: true,
          hasDesiredLocations: true,
        }).running,
      ).toBe(false);
    }
  });

  it("checks intent_off then no_material then no_desired_locations when intent and material exist without location", () => {
    // The third interlock alone.
    expect(
      deriveCandidateAgentRunState({
        mobility: "actively_looking",
        onboardedAt: ONBOARDED,
        hasProfileMaterial: true,
        hasDesiredLocations: false,
      }),
    ).toEqual({ running: false, reason: "no_desired_locations" });
    // The side-job-only lens takes the same interlock.
    expect(
      deriveCandidateAgentRunState({
        mobility: "not_looking",
        sideJobDesire: "open",
        onboardedAt: ONBOARDED,
        hasProfileMaterial: true,
        hasDesiredLocations: false,
      }),
    ).toEqual({ running: false, reason: "no_desired_locations" });
    // Missing material takes priority over missing location. The person controls material first.
    expect(
      deriveCandidateAgentRunState({
        mobility: "actively_looking",
        onboardedAt: ONBOARDED,
        hasProfileMaterial: false,
        hasDesiredLocations: false,
      }),
    ).toEqual({ running: false, reason: "no_material" });
    // Disabled intent takes precedence over both later reasons.
    expect(
      deriveCandidateAgentRunState({
        mobility: "not_looking",
        onboardedAt: ONBOARDED,
        hasProfileMaterial: false,
        hasDesiredLocations: false,
      }),
    ).toEqual({ running: false, reason: "intent_off" });
    // An unfinished flow reads as no_material before the locations interlock.
    expect(
      deriveCandidateAgentRunState({
        mobility: "actively_looking",
        onboardedAt: null,
        hasProfileMaterial: true,
        hasDesiredLocations: false,
      }),
    ).toEqual({ running: false, reason: "no_material" });
  });

  it("agrees with the two derivations for ANY stored strings (ADR-0084/0165 are not re-implemented)", () => {
    fc.assert(
      fc.property(
        fc.string(),
        fc.string(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        (mobility, sideJobDesire, onboarded, hasProfileMaterial, hasDesiredLocations) => {
          const state = deriveCandidateAgentRunState({
            mobility,
            sideJobDesire,
            onboardedAt: onboarded ? ONBOARDED : null,
            hasProfileMaterial,
            hasDesiredLocations,
          });
          const jobChangeOutward = deriveOpenToWork(mobility);
          const outward = jobChangeOutward || deriveOpenToSideJob(sideJobDesire);
          expect(state.running).toBe(
            outward && onboarded && hasProfileMaterial && hasDesiredLocations,
          );
          // The lens and the intent gate are ONE read (`deriveMatchingLens`):
          // the counts a person reads derive the same lens from the same
          // strings, so the two cannot disagree for any stored value.
          const lens = deriveMatchingLens({ mobility, sideJobDesire });
          expect(lens).toBe(outward ? (jobChangeOutward ? "full" : "side_job_only") : null);
          if (state.running) {
            expect(state.lens).toBe(jobChangeOutward ? "full" : "side_job_only");
            expect(state.lens).toBe(lens);
          } else {
            const expectedReason = !outward
              ? "intent_off"
              : !(onboarded && hasProfileMaterial)
                ? "no_material"
                : "no_desired_locations";
            expect(state.reason).toBe(expectedReason);
          }
        },
      ),
    );
  });
});

describe("deriveUnmetMatchingNeeds", () => {
  it("lists exactly the unmet needs in the vocabulary's order, and the run-state rule answers from that list", () => {
    expect(CANDIDATE_MATCHING_NEEDS).toEqual(["intent", "entry", "desired_location", "setup"]);
    fc.assert(
      fc.property(
        fc.constantFrom(...MOBILITY_LEVELS, "", undefined, null),
        fc.constantFrom("open", "not_open", "", undefined, null),
        fc.constantFrom(ONBOARDED, null, undefined),
        fc.boolean(),
        fc.boolean(),
        (mobility, sideJobDesire, onboardedAt, hasProfileMaterial, hasDesiredLocations) => {
          const input = {
            mobility,
            sideJobDesire,
            onboardedAt,
            hasProfileMaterial,
            hasDesiredLocations,
          };
          const outward = deriveOpenToWork(mobility ?? undefined)
            ? true
            : deriveOpenToSideJob(sideJobDesire ?? undefined);
          const lacks = deriveUnmetMatchingNeeds(input);
          expect(lacks).toEqual([
            ...(outward ? [] : ["intent"]),
            ...(hasProfileMaterial ? [] : ["entry"]),
            ...(hasDesiredLocations ? [] : ["desired_location"]),
            ...(onboardedAt instanceof Date ? [] : ["setup"]),
          ]);
          const state = deriveCandidateAgentRunState(input);
          expect(state.running).toBe(lacks.length === 0);
          if (!state.running) {
            expect(state.reason).toBe(
              lacks.includes("intent")
                ? "intent_off"
                : lacks.includes("entry") || lacks.includes("setup")
                  ? "no_material"
                  : "no_desired_locations",
            );
          }
        },
      ),
    );
  });

  it("a person as sign-up stores them lacks an entry, a location and setup, and not intent", () => {
    expect(
      deriveUnmetMatchingNeeds({
        mobility: "open_to_move",
        onboardedAt: null,
        hasProfileMaterial: false,
        hasDesiredLocations: false,
      }),
    ).toEqual(["entry", "desired_location", "setup"]);
  });
});

describe("deriveMatchingLens", () => {
  it("all four combinations choose full for active job search, side_job_only for side work alone or null for neither", () => {
    for (const mobility of ["actively_looking", "open_to_move"]) {
      for (const sideJobDesire of ["open", "not_open", undefined]) {
        expect(deriveMatchingLens({ mobility, sideJobDesire })).toBe("full");
      }
    }
    for (const mobility of ["not_looking", undefined, null]) {
      expect(deriveMatchingLens({ mobility, sideJobDesire: "open" })).toBe("side_job_only");
      expect(deriveMatchingLens({ mobility, sideJobDesire: "not_open" })).toBeNull();
      expect(deriveMatchingLens({ mobility, sideJobDesire: undefined })).toBeNull();
      expect(deriveMatchingLens({ mobility, sideJobDesire: null })).toBeNull();
    }
    // A profile that never declared either axis reads as outside matching.
    expect(deriveMatchingLens({})).toBeNull();
  });
});

// One work or education entry suffices. Validation of the dates happens on save.
describe("deriveCandidateAgentRunState × candidateProfileMatchReadiness", () => {
  const headlineOnly: CandidateProfile = {
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: { name: "Headline Only", label: "Engineer", summary: "Just an introduction." },
    mobility: "actively_looking",
  };

  it("active intent after onboarding with only a headline or introduction yields no_material", () => {
    expect(
      deriveCandidateAgentRunState({
        mobility: headlineOnly.mobility,
        onboardedAt: ONBOARDED,
        hasProfileMaterial: candidateProfileMatchReadiness(headlineOnly).ready,
        hasDesiredLocations: true,
      }),
    ).toEqual({ running: false, reason: "no_material" });
  });

  it("active intent after onboarding with skills alone yields no_material", () => {
    const skillsOnly: CandidateProfile = {
      ...headlineOnly,
      skills: [{ name: "TypeScript", provenance: "provided" }],
    };
    expect(
      deriveCandidateAgentRunState({
        mobility: skillsOnly.mobility,
        onboardedAt: ONBOARDED,
        hasProfileMaterial: candidateProfileMatchReadiness(skillsOnly).ready,
        hasDesiredLocations: true,
      }),
    ).toEqual({ running: false, reason: "no_material" });
  });

  it("active intent after onboarding with one education entry enables full matching for graduates", () => {
    const educationOnly: CandidateProfile = {
      ...headlineOnly,
      education: [{ institution: "University of Tokyo", provenance: "provided" }],
    };
    expect(
      deriveCandidateAgentRunState({
        mobility: educationOnly.mobility,
        onboardedAt: ONBOARDED,
        hasProfileMaterial: candidateProfileMatchReadiness(educationOnly).ready,
        hasDesiredLocations: true,
      }),
    ).toEqual({ running: true, lens: "full" });
  });

  it("active intent after onboarding with one work entry enables full matching", () => {
    const oneWorkEntry: CandidateProfile = {
      ...headlineOnly,
      work: [{ name: "Acme", position: "Developer", provenance: "provided" }],
    };
    expect(
      deriveCandidateAgentRunState({
        mobility: oneWorkEntry.mobility,
        onboardedAt: ONBOARDED,
        hasProfileMaterial: candidateProfileMatchReadiness(oneWorkEntry).ready,
        hasDesiredLocations: true,
      }),
    ).toEqual({ running: true, lens: "full" });
  });
});
