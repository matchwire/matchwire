import type {
  AssessmentReading,
  CandidatePostingAssessment,
  DesiredOfficeFrequency,
  EmploymentType,
  JobPosting,
  RemoteWork,
} from "@matchwire/schema";
import type {
  CandidateOpenPreferences,
  ConcurrentCandidacyNote,
  listCandidateDeclines,
  loadCandidateRoom,
  loadRoomMaterials,
  RoomMaterialDeclarationEntry,
  RoomMaterialRequestEntry,
} from "../../candidates.server";
import type {
  loadEvaluationRequestForm,
  loadOpenEvaluationRequests,
} from "../../evaluation-requests.server";
import type { loadEvaluation, loadItemEvaluations } from "../../evaluations.server";
import type {
  listFormedPairJobOptions,
  RoomProposalOption,
  RoomProposalTermsOption,
} from "../../intent.server";
import type { JobConditionRowView } from "../../lib/job-condition-rows";
import type { JobFitViewState } from "../../lib/job-fit-view";
import type { loadDiscoveryPoolContext } from "../../pools.server";
import type { loadCandidateVerificationPanel } from "../../verification.server";

/**
 * The candidate room's view contract, shared by the standalone
 * `/candidates/:personId` page and any host that reads the same loader
 * through a fetcher. Type-only imports from `*.server.ts` modules erase at
 * compile time, so this file stays client-safe while the shapes keep their
 * single server-side origin.
 */

/** The `?job=` context's serializable projection — display facts + verdicts only. */
export interface RoomJobContext {
  jobId: string;
  title: string;
  /**
   * Verdicts computed SERVER-SIDE via `assessCandidateAgainstPosting` — the
   * raw profile never travels. `null` while the candidate is not openToWork:
   * verdicts are preference-derived, so a closed candidate's are never
   * computed, never serialized (EE18 — the table's seat shows the
   * disclosure line instead).
   */
  assessment: CandidatePostingAssessment | null;
  /**
   * The summary of the same assessment, computed server-side next to the
   * verdicts — a panel host's header band renders
   * `{ assessment, reading }` through the shared label module without ever
   * folding client-side. Null exactly when `assessment` is null.
   */
  reading: AssessmentReading | null;
  conditions: {
    /** The job's occupation display names in the viewer's language (D-119); [] = unclassified. */
    occupations: string[];
    /** remote=full × applicantLocation=anywhere — the whole location axis is open. */
    anywhere: boolean;
    /** The read-through work-location list (jobLocationsOf) — country and/or region codes. */
    jobLocations?: readonly string[];
    remote?: RemoteWork;
    baseSalary?: JobPosting["baseSalary"];
    officeFrequency?: DesiredOfficeFrequency;
    /** The posting declares the employment type. Absence means undisclosed. */
    employmentType?: EmploymentType;
  };
  /**
   * Concurrent applications (ADR-0136): present ONLY while the viewed job's candidacy
   * and another same-organization candidacy are both ACTIVE — one line,
   * never a cross-job history panel.
   */
  concurrent?: ConcurrentCandidacyNote;
  /**
   * The decline notice: present while another SAME-organization
   * job holds an active job-scoped decline for this person (never
   * `company_unfit` — the rail's state face owns that, and while one is
   * active this line stays absent). Latest one only, text only, never a
   * history inventory (ADR-0136's line discipline).
   */
  declinedElsewhere?: { otherJobTitle: string };
  /**
   * Job fit and criteria: the stored criteria-fit state for this
   * (person × job) pair — ready / pending / no-brief. Independent of the
   * openToWork gate (the profile itself is what was judged); brief-derived
   * criteria text travels only inside the employer realm this view already
   * lives in.
   */
  fit: JobFitViewState;
  /** Staff notes from the current brief. The report may refer to an older version. */
  briefNotes?: {
    version: number;
    salaryLatitude: string | null;
    talkingPoints: { kind: "talking" | "avoid"; text: string }[];
  };
  /**
   * Registered conditions: the job's registered-condition rows, each the
   * original text + one state word, computed server-side against the same
   * profile the assessment reads. Present ONLY under the assessment's gate
   * (openToWork) and only when the job has rows — absent otherwise, so a
   * closed candidate's wire carries no preference-derived bit and a job
   * without registrations keeps the room byte-identical.
   */
  jobConditions?: JobConditionRowView[];
}

type RoomCore = NonNullable<Awaited<ReturnType<typeof loadCandidateRoom>>>["view"];

type RoomPoolContext = Awaited<ReturnType<typeof loadDiscoveryPoolContext>>;
type RoomEvaluation = Awaited<ReturnType<typeof loadEvaluation>>;
export type RoomItemEvaluation = Awaited<ReturnType<typeof loadItemEvaluations>>[number];
type RoomVerification = Exclude<
  Awaited<ReturnType<typeof loadCandidateVerificationPanel>>,
  "anonymous" | null
>;
type RoomRequestForm = Awaited<ReturnType<typeof loadEvaluationRequestForm>>;
type RoomOpenRequest = Awaited<ReturnType<typeof loadOpenEvaluationRequests>>[string];
export type RoomJobOption = Awaited<ReturnType<typeof listFormedPairJobOptions>>[number];
export type RoomDeclineEntry = Awaited<ReturnType<typeof listCandidateDeclines>>[number];
export type RoomMaterialEntry = Awaited<ReturnType<typeof loadRoomMaterials>>[number];

/**
 * The zero-credit fold of the room (ADR-0133, D-136 (2)): a person the
 * organization is not mutual with, while new matching is paused, reads as
 * this arm — no profile on the wire, only the way back (the `?job=` room
 * when one was named). The page and the panel render the paused sentence.
 */
export interface CandidateRoomPausedView {
  kind: "paused";
  job: { jobId: string; title: string } | null;
}

/**
 * Everything the room renders for one candidate. The loader returns
 * `{ metaTitle, view: CandidateRoomView | CandidateRoomPausedView | null }`
 * — null is the indistinguishable not-found (status 404, rendered in-page
 * so a host reading this loader through a fetcher keeps its own page
 * intact), the paused arm the zero-credit fold.
 * An intersection (not an interface) because the core view is a
 * discriminated identified/anonymous union (ADR-0200).
 */
export type CandidateRoomView = RoomCore & {
  poolContext: RoomPoolContext;
  evaluation: RoomEvaluation;
  /**
   * The request-path evaluations saved for this person: newest
   * first, the viewer's job visibility composed in the choke, ≤ 50. Listed
   * BESIDE the organization-level `evaluation` — two facts, never merged.
   */
  itemEvaluations: RoomItemEvaluation[];
  /** Null on the anonymous arm — the verification panel is full-only (ADR-0200). */
  verification: RoomVerification | null;
  isStaff: boolean;
  isSelf: boolean;
  job: RoomJobContext | null;
  jobOptions: RoomJobOption[];
  /**
   * The proposal picker's rows (product canon §3 4.): every published
   * job of the organization the viewer may see, independent of the `?job=`
   * context; `[]` while no pair is formed (the card says why) and on the
   * viewer's own page.
   */
  proposal: RoomProposalOption[];
  /**
   * The picker's terms row: terms independent of any job posting,
   * with the pair's standing state. Only the write answers that the terms
   * cannot be proposed (ADR-0143). `null` while no pair is formed and on the
   * viewer's own page.
   */
  proposalTerms: RoomProposalTermsOption | null;
  requestForm: RoomRequestForm;
  openRequest: RoomOpenRequest | null;
  /** The rail's decline state face: active reasoned declines, newest first, bounded. */
  declines: RoomDeclineEntry[];
  /** The send's landing note (`?requested=1`) — the room stays the surface. */
  requested: boolean;
  /** ADR-0159 disclosed materials — zero rows hide the section (no existence oracle). */
  materials: RoomMaterialEntry[];
  /**
   * The pair's material asks — null hides the section AND the
   * hand (no `?job=` context, or no relationship container to ask under).
   */
  materialRequests: RoomMaterialRequestEntry[] | null;
  /**
   * The posting's declarations still ahead of the pair — the
   * ask schedule under the request list; null under the same gates as
   * `materialRequests`.
   */
  materialDeclarations: RoomMaterialDeclarationEntry[] | null;
  /** The filing hand's landing note (`?materialAsked=sent|auto`). */
  materialAsked: "sent" | "auto" | null;
};

export type { CandidateOpenPreferences, RoomProposalOption, RoomProposalTermsOption };
