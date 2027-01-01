import { describe, expect, it } from "vitest";
import { CLOSED_CONVERSATION_SENTENCE, replyToConversationTool } from "./conversation-tools";
import {
  AGREED_TERMS_SEAT_CLAUSE,
  EMPLOYER_ARM_PUBLISHED_JOB_CLAUSE,
  EMPLOYER_PUBLISHED_JOB_SENTENCE,
  FIRST_MOVE_ANCHOR,
} from "./guidance";
import { productTools } from "./tools";

/**
 * This is the machine-checkable half of the call-order and permission
 * description contract. Every candidate-side read tool carries the pinned
 * first-tool/role anchor; every employer write that declares the
 * published-job check carries the canonical published-job sentence verbatim,
 * and the census below pins that the declaring set IS the sentence-carrying
 * set. Candidate writes carry no permission sentence at all — their
 * permission is the connection's scopes, said once in `instructions.ts`.
 * The arrays below are the enforced surface inventory.
 */

/** Candidate-side read tools whose description must carry the first-move anchor. */
const CANDIDATE_READ_TOOLS_WITH_FIRST_MOVE_CUE = [
  "get_candidate_profile",
  "search_occupations",
  "count_jobs_in_frame",
  "get_person_time_zone",
  "recommend_jobs",
  "search_job_postings",
  "list_selections",
  "get_selection",
  "list_availability",
  "list_conversations",
  "get_conversation",
  "list_material_requests",
  // The shelf read is the first move before answering any material request:
  // share_material names a materialId only this read can supply.
  "list_materials",
  // The disclosure read is the first move before discussing disclosure: it is
  // the only place the policy in force and its current reach are visible, and
  // the receipt stream points back at it for the state.
  "list_material_disclosures",
  "list_material_disclosure_events",
  // The whole-profile ledger is the first move before discussing who sees
  // the person: grantees, receipts, and the how-they-read-now counts. The
  // refusal listing points back at it for the whole picture.
  "get_disclosure_ledger",
  "list_refusals",
  // The setting read is the first move before discussing when a company gets
  // to know the person by name or reach them: the stage per subject, defaults
  // applied, and whether a contact-use phone number exists yet.
  "get_disclosure_policies",
  // The suggestion read is the first move before proposing any profile edit:
  // it names which fact the person is actually being asked for.
  "list_candidate_suggestions",
  // The report read is the first move before discussing how the search is
  // going.
  "get_candidate_report",
  // The settings read is the first move before touching how the person is
  // reached: it is the only place the value in force — and whether the channel
  // can deliver at all — is visible.
  "get_notification_preferences",
  // The drafting-instruction read is the first move before changing how
  // matchwire drafts for the person: it is the only place the text in force
  // — and whether it is still the default — is visible.
  "get_drafting_instructions",
  // The reply draft setting read is the first move before turning reply
  // drafts on: it is the only place the notice and its version are visible.
  "get_reply_draft_setting",
  // The draft read is the first move before sending a note with
  // express_interest: it is the only place the draft matchwire holds for the
  // job — the card's, or the one kept for a job the person found — is visible.
  "get_interest_note_draft",
  // The posting read is the first move before speaking about one job the
  // person holds an id for: it is the only pointed read of the full posting
  // on this face, and the only one that records no impression.
  "get_published_job_posting",
  // The patrol digest is the first move of every patrol run: it hands the
  // since-cursor ledger and the two open-item bundles in one call.
  "get_patrol_digest",
  // The proposal read points at the digest as its first move (the digest
  // names the proposing organization) before the per-job answer.
  "get_proposal",
  // The agreement read points at the digest the same way (the digest names
  // the record) before the answer.
  "get_agreement",
] as const;

/**
 * Candidate-facing reads (`realm ∈ {candidate, both}`) that deliberately do
 * NOT carry the first-move anchor. This is an explicit exclusion list, not a
 * floor: the completeness gate below asserts cue array ∪ this list ===
 * the derived set, so registering a new candidate-facing read without
 * deciding which side it belongs to is red. Each entry records WHY the cue
 * is absent; a stale entry (tool gone, cue gained, duplicated) is red too.
 */
const READ_TOOLS_WITHOUT_FIRST_MOVE_CUE = [
  // Both callers read the same public postings.
  "search",
  // Same shape: the both-face matching read shares one description.
  "match",
  // The first-move cue lives on its twin count_jobs_in_frame; this body's
  // opening points at the twin instead of carrying its own anchor.
  "list_jobs_in_frame",
  // Agent-facing change feed — a polling surface, not a person's role runway.
  "list_notification_deliveries",
  // Own-view folded read — the runway lives on the cue-carrying interest
  // verbs, not here.
  "list_person_interests",
  "get_private_conditions",
  // Egress-configuration reads: agent-facing operational surfaces —
  // an endpoint inventory and a delivery attempt log — not a person's role
  // runway (the list_notification_deliveries shape, person-axis).
  "list_person_webhook_endpoints",
  "list_person_webhook_deliveries",
] as const;

/**
 * Employer-realm writes whose description must carry the published-job
 * sentence: an outward move toward a candidate passes only while the job is
 * published — the posting being live is the hiring team's permission.
 */
const EMPLOYER_WRITE_TOOLS_WITH_PUBLISHED_JOB_SENTENCE = [
  "transition_candidacy",
  "convert_candidacy",
  "propose_interview_slot",
  "confirm_interview_slot",
  "cancel_interview_slot",
  "record_interview_verdict",
  "transition_requisition",
  "reply_to_candidate",
  "propose_conversation_interview_slot",
  "request_material",
  "request_evaluation_resume",
] as const;

/**
 * Both-realm writes: the candidate face is decided by scope alone, and the
 * employer-arm clause states the published-job check that face carries.
 */
const BOTH_REALM_WRITE_TOOLS_WITH_EMPLOYER_CLAUSE = ["express_interest"] as const;

const TOOLS_WITH_AGREED_TERMS_SEAT_CLAUSE = [
  "transition_candidacy",
  "convert_candidacy",
  "record_interview_verdict",
  "confirm_interview_slot",
  "cancel_interview_slot",
  "propose_interview_slot",
] as const;

const byName = new Map(productTools.map((tool) => [tool.name, tool] as const));

/** Tools act within the permissions of the connection (product canon §5). */
const RETIRED_DESCRIPTION_PHRASES = [
  "approv",
  "standing delegation",
  "standing permission",
  "standing-permission",
  "ask first",
  "ask me before",
  "request_" + "permission",
  // The application door is retired (docs/product-canon.md §7–§8): a
  // description that still tells the agent to apply or submit an application
  // describes a move that no longer exists on this surface.
  "apply to a job",
  "submit an application",
] as const;

describe("candidate-side description guidance", () => {
  it.each(CANDIDATE_READ_TOOLS_WITH_FIRST_MOVE_CUE)(
    "%s (read) carries the pinned first-move/role anchor",
    (name) => {
      const tool = byName.get(name);
      expect(tool, `${name} must be a registered tool`).toBeDefined();
      expect(tool?.kind, `${name} must be a read tool`).toBe("read");
      expect(tool?.description).toContain(FIRST_MOVE_ANCHOR);
    },
  );

  it.each(EMPLOYER_WRITE_TOOLS_WITH_PUBLISHED_JOB_SENTENCE)(
    "%s (employer write) carries the exact published-job sentence",
    (name) => {
      const tool = byName.get(name);
      expect(tool, `${name} must be a registered tool`).toBeDefined();
      expect(tool?.kind, `${name} must be a write tool`).toBe("write");
      expect(tool?.description).toContain(EMPLOYER_PUBLISHED_JOB_SENTENCE);
    },
  );

  it.each(BOTH_REALM_WRITE_TOOLS_WITH_EMPLOYER_CLAUSE)(
    "%s (both-realm write) carries the employer clause",
    (name) => {
      const tool = byName.get(name);
      expect(tool, `${name} must be a registered tool`).toBeDefined();
      expect(tool?.description).toContain(EMPLOYER_ARM_PUBLISHED_JOB_CLAUSE);
    },
  );

  it.each(TOOLS_WITH_AGREED_TERMS_SEAT_CLAUSE)(
    "%s (candidacy-keyed write) carries the agreed-terms seat clause right after its published-job sentence",
    (name) => {
      const tool = byName.get(name);
      expect(tool, `${name} must be a registered tool`).toBeDefined();
      expect(tool?.kind, `${name} must be a write tool`).toBe("write");
      expect(tool?.description).toContain(
        `${EMPLOYER_PUBLISHED_JOB_SENTENCE} ${AGREED_TERMS_SEAT_CLAUSE}`,
      );
    },
  );

  it("the seat clause sits on exactly the candidacy-keyed writes — no job-keyed write speaks it (sorted identifier equality)", () => {
    const carrying = productTools
      .filter((tool) => tool.description.includes(AGREED_TERMS_SEAT_CLAUSE))
      .map((tool) => tool.name)
      .sort();
    expect(carrying).toEqual([...TOOLS_WITH_AGREED_TERMS_SEAT_CLAUSE].sort());
  });

  it("descriptions respect the permissions of the connection", () => {
    const offenders = productTools.flatMap((tool) =>
      RETIRED_DESCRIPTION_PHRASES.filter((phrase) =>
        tool.description.toLowerCase().includes(phrase),
      ).map((phrase) => `${tool.name}: ${phrase}`),
    );
    expect(offenders).toEqual([]);
  });
});

describe("surface completeness gates", () => {
  // These are identifier-equality gates, not floors: a floor loses to scope
  // drift (a new tool slips in and the count still clears), while equality
  // makes forgetting to classify a new tool a red test.

  it("cue array ∪ exclusion list === every candidate-facing read (sorted identifier equality)", () => {
    const candidateFacingReads = productTools
      .filter(
        (tool) => tool.kind === "read" && (tool.realm === "candidate" || tool.realm === "both"),
      )
      .map((tool) => tool.name)
      .sort();
    expect(
      [...CANDIDATE_READ_TOOLS_WITH_FIRST_MOVE_CUE, ...READ_TOOLS_WITHOUT_FIRST_MOVE_CUE].sort(),
    ).toEqual(candidateFacingReads);
  });

  it.each(READ_TOOLS_WITHOUT_FIRST_MOVE_CUE)(
    "%s is still a valid exclusion (registered candidate-facing read, cue-less, not duplicated)",
    (name) => {
      const tool = byName.get(name);
      expect(tool, `${name} must be a registered tool`).toBeDefined();
      expect(tool?.kind, `${name} must be a read tool`).toBe("read");
      expect(["candidate", "both"], `${name} must be a candidate-facing read`).toContain(
        tool?.realm,
      );
      expect(
        tool?.description,
        `${name} gained the first-move cue — move it to the cue array`,
      ).not.toContain(FIRST_MOVE_ANCHOR);
      expect(
        CANDIDATE_READ_TOOLS_WITH_FIRST_MOVE_CUE,
        `${name} must not sit in both arrays`,
      ).not.toContain(name);
    },
  );

  it("sentence arrays === every write declaring the published-job check (sorted identifier equality) — publish_job_posting declares none: publishing is the credential's own act", () => {
    const declaring = productTools
      .filter((tool) => tool.kind === "write" && tool.publishedJob !== undefined)
      .map((tool) => tool.name)
      .sort();
    expect(
      [
        ...EMPLOYER_WRITE_TOOLS_WITH_PUBLISHED_JOB_SENTENCE,
        ...BOTH_REALM_WRITE_TOOLS_WITH_EMPLOYER_CLAUSE,
      ].sort(),
    ).toEqual(declaring);
  });

  it("no candidate-realm write declares the published-job check — a candidate write is decided by scope alone", () => {
    const offenders = productTools
      .filter(
        (tool) =>
          tool.kind === "write" && tool.realm === "candidate" && tool.publishedJob !== undefined,
      )
      .map((tool) => tool.name);
    expect(offenders).toEqual([]);
  });
});

describe("reply_to_conversation's description", () => {
  it("carries the closed-conversation sentence whole and once", () => {
    expect(replyToConversationTool.description.split(CLOSED_CONVERSATION_SENTENCE)).toHaveLength(2);
  });
});
