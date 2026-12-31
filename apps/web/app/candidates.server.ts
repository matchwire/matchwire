import {
  pairHasMaterialRelationship,
  type CandidateProfileListFilter,
  countCandidateProfiles,
  type DisclosedMaterial,
  fileMaterialRequest,
  getCandidateProfileForOrganization,
  getDb,
  getDisclosureBoundary,
  intentViewerScopeOf,
  jobSeatListEntry,
  listCandidaciesForPerson,
  listDisclosedMaterialsForOrganization,
  listMatchDeclinesForPerson,
  listMaterialRequestsForPair,
  listOrgMemberPersonIds,
  type MaterialRequestRefusalReason,
  MaterialRequestRefusedError,
  recordMaterialAccess,
  releaseMatchDecline,
  resolveIntentViewerScopes,
  resolveMaterialMilestone,
  staffRecordViewer,
  summarizePairMaterialStatusForJob,
} from "@matchwire/db";
import type {
  AnonymousCandidateProfile,
  CandidateProfile,
  CandidateSearchFacets,
  DesiredOfficeFrequency,
  DesiredSalaryRow,
  DisclosedIntentFieldsOutput,
  DisclosureContext,
  EmploymentType,
  IntentStripped,
  MaterialDeliveryRoute,
  MaterialDisclosureSourceKind,
  Skill,
  SupportedLocale,
  WorkEntry,
} from "@matchwire/schema";
import {
  ACTIVE_CANDIDACY_STATES,
  disclosedIntent,
  materialDeliveryRoute,
  milestoneReachAtLeast,
  resolveDesiredSalaryRows,
  UUID_PATTERN,
} from "@matchwire/schema";
import { MATERIAL_DOWNLOAD_TTL_S } from "@matchwire/schema";
import type {
  JobMaterialKind,
  JobMaterialStage,
  MaterialRequestKind,
  MaterialRequestOrigin,
  MaterialRequirement,
} from "@matchwire/schema";
import { attachmentDisposition, getDownloadUrl, isStorageConfigured } from "@matchwire/storage";
import { presignCandidateAvatarUrl } from "./avatar.server";
import { loadJobPosting } from "./jobs.server";
import { displayOccupations } from "./occupation-names.server";
import type { MaterialStatusSummary } from "./components/material-status-chip";

/**
 * Server-side candidate data access for the surviving staff surfaces
 * (ADR-0077): the candidate room read, the fit-count aggregate the job
 * brief's `/candidates/count` resource reads, and the bounded staff-marker
 * lookup. The employer discovery composition that used to live here retired
 * with the search surface (ADR-0134) — the facet vocabulary survives ONLY
 * as the internal predicate behind the fit count (ADR-0141).
 */

/**
 * THE facets → filter translation: `candidateSearchFacetsSchema` keys map
 * onto {@link CandidateProfileListFilter} VERBATIM, in ONE place — the
 * fit-count aggregate builds its predicates here. The schema's `.min(1)`
 * arrays keep the filter's empty-array `RangeError` structurally
 * unreachable.
 *
 * The viewer axis rides the same one place — the aggregate excludes the
 * viewer's own card and closed org members (membership ∧ ¬openToWork), the
 * exclusions every retired discovery read applied, so the count keeps
 * describing the population an engine read would consider.
 */
function discoveryFilterOf(
  facets: CandidateSearchFacets,
  viewerPersonId: string,
): CandidateProfileListFilter {
  return {
    excludePersonId: viewerPersonId,
    excludeClosedOrgMembers: true,
    ...(facets.skills !== undefined && { skills: facets.skills }),
    ...(facets.mobility !== undefined && { mobility: facets.mobility }),
    ...(facets.desiredLocation !== undefined && {
      desiredLocation: facets.desiredLocation,
    }),
    ...(facets.occupations !== undefined && { occupations: facets.occupations }),
    ...(facets.officeFrequency !== undefined && { officeFrequency: facets.officeFrequency }),
    ...(facets.desiredSalaries !== undefined && { desiredSalaries: facets.desiredSalaries }),
    ...(facets.employmentTypes !== undefined && { employmentTypes: facets.employmentTypes }),
  };
}

/**
 * The live-count read: the filter-match total for a facet combination the
 * staff member is EDITING (not yet applied) — the `/candidates/count`
 * resource route's one data access, feeding the job brief's fit count
 * through the shared filter translation.
 */
export async function countDiscoveryCandidates(
  facets: CandidateSearchFacets,
  viewerPersonId: string,
): Promise<number> {
  return await countCandidateProfiles(getDb(), discoveryFilterOf(facets, viewerPersonId));
}

/**
 * Which of the shown cards' persons are org members — ONE bounded lookup over the shown cards (a keyset page +
 * match top-k), feeding the Staff badge on every discovery lane. A member surfaces here only when they legitimately
 * appear (openToWork on, or reached through a non-excluding surface), so the badge marks them instead of hiding
 * them.
 */
export async function loadStaffPersonIds(
  context: DisclosureContext,
  personIds: readonly string[],
): Promise<string[]> {
  return await listOrgMemberPersonIds(getDb(), context, personIds);
}

/**
 * The candidate's declared preferences — the disclosure bundle
 * that exists ONLY while openToWork is on (the EE18 posture, gated
 * loader-side so a closed candidate's preferences never travel over the
 * wire). Salary reads through `resolveDesiredSalaryRows` — the same read
 * seam the search predicate runs (the per-currency rows).
 */
export interface CandidateOpenPreferences {
  /** The desired occupations' display names in the viewer's language (D-119). */
  desiredOccupations: string[];
  desiredLocations?: string[];
  /** Per-currency resolved rows (annual, min/max) — the predicate's read. */
  desiredSalaryRows: DesiredSalaryRow[];
  desiredOfficeFrequency?: DesiredOfficeFrequency;
  /** Omit unstated employment types so the viewer never sees an empty row. */
  desiredEmploymentTypes?: EmploymentType[];
}

/**
 * The concurrent candidacy note for the `?job=` room (ADR-0136 exception line): while
 * the viewed job's candidacy is ACTIVE and the person also holds an ACTIVE
 * candidacy on ANOTHER job of the same organization, the room states the
 * concurrency in one line. The engine eligibility rule blocks engine-origin
 * concurrency, and a record opens only on the employer's own proposal to a
 * mutual pair (ADR-0135), so the parallel is the organization's
 * own doing — derived at read time with no origin column. One bounded
 * (organization × person) read; with several other
 * ACTIVE seats, the latest-progressed one names the line (the read's
 * `state_changed_at DESC, id DESC` order) — never an inventory.
 */
export interface ConcurrentCandidacyNote {
  /** The OTHER active seat's job title. */
  otherJobTitle: string;
}

/**
 * Load the concurrency fact for `/candidates/:personId?job=<jobId>` — `null`
 * unless BOTH the viewed job's candidacy and another same-organization
 * candidacy are currently ACTIVE. The line names the other job, so it names
 * only one the viewing staff member can see (ADR-0149): each other seat's
 * job is read as that person, in the list's order, and the first that reads
 * names the line.
 */
export async function loadConcurrentCandidacyNote(
  context: DisclosureContext,
  input: { personId: string; jobId: string; viewerPersonId: string },
): Promise<ConcurrentCandidacyNote | null> {
  const entries = await listCandidaciesForPerson(
    getDb(),
    staffRecordViewer(context),
    input.personId,
  );
  // The note names jobs: an agreed-terms seat (ADR-0229) is not one of them.
  const active = entries.flatMap((entry) => {
    const seat = jobSeatListEntry(entry);
    return seat !== null && (ACTIVE_CANDIDACY_STATES as readonly string[]).includes(seat.state)
      ? [seat]
      : [];
  });
  if (!active.some((entry) => entry.jobId === input.jobId)) return null;
  for (const other of active) {
    if (other.jobId === input.jobId) continue;
    if ((await loadJobPosting(context, input.viewerPersonId, other.jobId)) !== null) {
      return { otherJobTitle: other.jobTitle };
    }
  }
  return null;
}

/**
 * The room rail's decline state face: the org's ACTIVE reasoned
 * declines against this person as the viewing staff member may see them
 * (ADR-0149), newest first, bounded by the choke. Employer realm only — the
 * vocabulary never reaches a candidate-facing wire.
 */
export async function listCandidateDeclines(
  context: DisclosureContext,
  viewerPersonId: string,
  personId: string,
) {
  return await listMatchDeclinesForPerson(getDb(), context, { personId: viewerPersonId }, personId);
}

/**
 * The rail's release valve: a compensating verb, not an undo —
 * the release stamps the row and the pair may re-enter the next serve with
 * its re-entry annotation. Released as the acting staff member (ADR-0149).
 * Idempotent at the choke: an already-released, cross-organization, or
 * unknown id, and one on a job that person cannot see, is one
 * indistinguishable refusal.
 */
export async function releaseCandidateDecline(
  context: DisclosureContext,
  input: { declineId: string; releasedBy: string },
): Promise<{ ok: true } | { refused: "decline_not_found" }> {
  const released = await releaseMatchDecline(
    getDb(),
    context,
    { personId: input.releasedBy },
    { declineId: input.declineId },
  );
  return released === null ? { refused: "decline_not_found" } : { ok: true };
}

/**
 * The employer-facing read-only candidate profile view. A discriminated
 * union in ADR-0158's pattern (ADR-0200): only the `identified` arm has
 * seats for the name, the avatar, and the `basics`-derived label/summary —
 * the `anonymous` arm carries the stable pseudonymous handle instead, and
 * the fields an employer judges by (work, skills, intent, preferences) ride
 * both arms.
 */
type CandidateProfileView = {
  personId: string;
  work: WorkEntry[];
  skills: Skill[];
  /** Present only while the candidate's openToWork is on (ADR-0084). */
  intent?: DisclosedIntentFieldsOutput;
  /**
   * Present only while the candidate's openToWork is on (EE18): the intent
   * gate and the preferences bundle travel together — off the wire when off.
   */
  preferences?: CandidateOpenPreferences;
} & (
  | {
      kind: "identified";
      name: string;
      /**
       * Presigned URL of the WORKER-RENDERED display raster (ADR-0158) — the
       * only avatar bytes an employer surface may deliver; null (no avatar,
       * render pending, or storage off) renders the initials chip. Rides the
       * identity block: the anonymous arm has no seat by type.
       */
      avatarUrl: string | null;
      label?: string;
      summary?: string;
    }
  | {
      kind: "anonymous";
      /** Stable pseudonymous call-name (ADR-0200). */
      handle: string;
    }
);

/** The room read: the serializable view plus the projected profile (server-side only). */
export interface CandidateRoom {
  view: CandidateProfileView;
  /**
   * NEVER return this from a loader — assessment inputs stay server-side.
   * The fold's projection, intent-stripped on both arms (ADR-0117/0200):
   * the whole document minus intent under an active full grant, the
   * `basics`-omitted projection otherwise.
   */
  profile: IntentStripped<CandidateProfile> | IntentStripped<AnonymousCandidateProfile>;
}

/**
 * The candidate room read (`/candidates/:personId`): a read-only render of
 * the profile AS THIS ORGANIZATION MAY SEE IT — the consent fold's answer
 * through `getCandidateProfileForOrganization` (ADR-0200); `basics` (name,
 * label, summary, avatar) render only under an active full grant, and the
 * anonymous arm renders the pseudonymous card. The projected profile rides
 * for SERVER-SIDE assessment (comparison table verdicts are computed in the loader; it
 * never travels to the client). Nonexistent ids resolve to `null` — one
 * indistinguishable not-found, no existence oracle. Intent AND preferences
 * surface ONLY while openToWork (ADR-0084 / EE18 non-self posture); this
 * route logs NO impression (deliberate navigation, not ranked exposure).
 */
export async function loadCandidateRoom(
  context: DisclosureContext,
  personId: string,
  locale: SupportedLocale,
): Promise<CandidateRoom | null> {
  if (!UUID_PATTERN.test(personId)) return null;
  const record = await getCandidateProfileForOrganization(getDb(), context, personId);
  if (record === null) return null;
  const profile = record.resume;
  // The cross-organization viewer geometry (ADR-0117), resolved through the
  // deny-list seam: same-employer blind (both intent axes) plus the person's
  // active exclusions — the room must agree with the lists that link to it
  // (hidden on the list, hidden in the room). `preferences` below
  // stays keyed on the gate, so a denied viewer loses both together.
  const intentScopes = await resolveIntentViewerScopes(getDb(), {
    personIds: [personId],
    viewerOrgId: context.organizationId,
  });
  const intent = disclosedIntent(
    // BOTH arms' documents are intent-stripped (ADR-0117); the gate reads
    // the choke's separate intent seat.
    record.intentFields,
    intentViewerScopeOf(intentScopes, personId),
  );
  const preferences: CandidateOpenPreferences | undefined =
    intent === undefined
      ? undefined
      : {
          desiredOccupations: (
            await displayOccupations(locale, profile.desiredOccupations ?? [])
          ).map((entry) => entry.name),
          ...(profile.desiredLocations !== undefined && {
            desiredLocations: profile.desiredLocations,
          }),
          desiredSalaryRows: resolveDesiredSalaryRows(profile),
          ...(profile.desiredOfficeFrequency !== undefined && {
            desiredOfficeFrequency: profile.desiredOfficeFrequency,
          }),
          ...(profile.desiredEmploymentTypes !== undefined &&
            profile.desiredEmploymentTypes.length > 0 && {
              desiredEmploymentTypes: profile.desiredEmploymentTypes,
            }),
        };
  const shared = {
    personId: record.personId,
    work: profile.work ?? [],
    skills: profile.skills ?? [],
    ...(intent !== undefined && { intent }),
    ...(preferences !== undefined && { preferences }),
  };
  if (record.level === "anonymous") {
    return { view: { ...shared, kind: "anonymous", handle: record.handle }, profile };
  }
  // Display raster only (ADR-0158): the employer room never presigns the
  // client-produced original — and only the identified arm presigns at all.
  const avatarUrl = await presignCandidateAvatarUrl(personId);
  return {
    view: {
      ...shared,
      kind: "identified",
      // "" = a nameless profile; the disclosed view renders it blank.
      name: record.resume.basics.name ?? "",
      avatarUrl,
      ...(record.resume.basics.label !== undefined && { label: record.resume.basics.label }),
      ...(record.resume.basics.summary !== undefined && { summary: record.resume.basics.summary }),
    },
    profile,
  };
}
/** One disclosed material as the room's candidate documents section renders it. */
export interface RoomMaterialView {
  id: string;
  /** The closed stored-original source-kind vocabulary. */
  kind: MaterialDisclosureSourceKind;
  label: string;
  /** Registration instant (ISO) — the card's import date. */
  createdAt: string;
  /** The recorded open target, or null when nothing is servable (storage-less file rows). */
  openHref: string | null;
  /** The recorded download target — null exactly where `openHref` is. */
  downloadHref: string | null;
}

/** Storage seams for the room's material read/serve paths; production uses the real client. */
export interface RoomMaterialDeps {
  storageConfigured?: () => boolean;
  presignUrl?: typeof getDownloadUrl;
}

/**
 * The delivery route this environment can actually serve. Reachability is the
 * surface's own conjunct and it binds on the stored arm alone — an inline body
 * comes from Postgres, so a storage-less deployment still serves it.
 */
function servableRoute(
  row: DisclosedMaterial,
  storageConfigured: boolean,
): MaterialDeliveryRoute | null {
  return servableDeliveryRoute(materialDeliveryRoute(row), storageConfigured);
}

/** {@link servableRoute} for a caller that holds the row's route and not the row. */
export function servableDeliveryRoute(
  route: MaterialDeliveryRoute | null,
  storageConfigured: boolean = isStorageConfigured(),
): MaterialDeliveryRoute | null {
  return route === "stored_original" && !storageConfigured ? null : route;
}

/**
 * The room's disclosed-materials read: only what the ADR-0159
 * gate opens toward this organization — the gate composes inside the choke,
 * and the room passes its surface level (`full`, the room's unconditional
 * disclosure posture). Zero rows hide the section entirely: "no materials"
 * and "none opened" are indistinguishable (no existence oracle). Thumbnails
 * never render here — a page-1 render IS material content, and every look at
 * content must ride the recorded route.
 */
export async function loadRoomMaterials(
  context: DisclosureContext,
  personId: string,
  deps: RoomMaterialDeps = {},
): Promise<RoomMaterialView[]> {
  const rows = await listDisclosedMaterialsForOrganization(getDb(), context, {
    personId,
    level: "full",
  });
  const storageConfigured = (deps.storageConfigured ?? isStorageConfigured)();
  return rows.map((row) => {
    const href =
      servableRoute(row, storageConfigured) === null
        ? null
        : `/candidates/${personId}/materials/${row.id}/open`;
    return {
      id: row.id,
      kind: row.kind,
      label: row.label,
      createdAt: row.createdAt.toISOString(),
      openHref: href,
      downloadHref: href === null ? null : `${href}?download=1`,
    };
  });
}

/** One share ask (a material, or the person's name) as the employer room's state list renders it. */
export interface RoomMaterialRequestEntry {
  id: string;
  kind: MaterialRequestKind;
  detail: string | null;
  note: string | null;
  origin: MaterialRequestOrigin;
  /** The declared stage a declaration row was generated for; null on adhoc and offer rows. */
  stage: JobMaterialStage | null;
  status: "open" | "fulfilled" | "declined";
  resolution: "grant" | "delegation" | null;
  /**
   * Keep the candidate's decline note distinct from private employer decline data. Use
   * the wire name so the non-disclosure checks continue to catch accidental exposure
   * (ADR-0137).
   */
  declinedNote: string | null;
  /** The material a grant resolution shared; null on delegation, subject-kind and unresolved rows — kept after deletion. */
  resolvedMaterialId: string | null;
  /** That material's current label; null once deleted (rendered as deleted) or when no material answered. */
  resolvedMaterialLabel: string | null;
  createdAt: string;
  resolvedAt: string | null;
}

/**
 * The pair's material-request view for the employer room:
 * `null` when the pair has no relationship container — the SAME probe the
 * filing choke refuses `no_relationship` on, so the hand never renders where
 * filing would refuse (and a contextless or unformed room shows nothing).
 */
export async function loadRoomMaterialRequests(
  context: DisclosureContext,
  input: { personId: string; jobId: string },
): Promise<RoomMaterialRequestEntry[] | null> {
  const db = getDb();
  if (!(await pairHasMaterialRelationship(db, context, input))) return null;
  const entries = await listMaterialRequestsForPair(db, context, input);
  return entries.map((entry) => ({
    id: entry.id,
    kind: entry.kind,
    detail: entry.detail,
    note: entry.note,
    origin: entry.origin,
    stage: entry.stage,
    status: entry.status,
    resolution: entry.resolution,
    declinedNote: entry.declineNote,
    resolvedMaterialId: entry.resolvedMaterialId,
    resolvedMaterialLabel: entry.resolvedMaterialLabel,
    createdAt: entry.createdAt.toISOString(),
    resolvedAt: entry.resolvedAt?.toISOString() ?? null,
  }));
}

/**
 * The pipeline rows' material glance, keyed by personId — the
 * serializable face of `summarizePairMaterialStatusForJob`, bounded to the
 * shown rows by the caller.
 */
export async function loadPipelineMaterialStatuses(
  context: DisclosureContext,
  input: { jobId: string; personIds: string[] },
): Promise<Record<string, MaterialStatusSummary>> {
  return Object.fromEntries(await summarizePairMaterialStatusForJob(getDb(), context, input));
}

/** One not-yet-evaluated posting declaration as the room's schedule rows render it. */
export interface RoomMaterialDeclarationEntry {
  kind: JobMaterialKind;
  detail: string | null;
  stage: JobMaterialStage;
  /**
   * True ⇔ expected automatic disclosure (the ADR-0163 opening forecast): under the candidate's
   * standing settings this ask is expected to be satisfied windlessly by the
   * declared stage. The binary forecast only — never the boundary's own
   * milestone or a policy value.
   */
  autoOpen: boolean;
}

/**
 * The `?job=` posting's declarations still ahead of the pair:
 * the employer's own ask schedule, shown after the request rows. A
 * declaration drops out once its stage is reached (reach<stage — for
 * `application`, ANY reach counts as past: an applied pair evaluated it at
 * apply, and a pair already deeper in the relationship is not shown an
 * application-time forecast even though a late apply would still fire it)
 * or once a request row exists for its combo — from there the request list
 * and the disclosed-materials section tell the story. Declarations added
 * after the pair's reach never re-evaluate (the engine's read-at-reach-time
 * rule), so an unreached row here is a live forecastable ask, not history.
 */
export async function loadRoomMaterialDeclarations(
  context: DisclosureContext,
  input: {
    personId: string;
    requirements: MaterialRequirement[];
    requests: RoomMaterialRequestEntry[];
  },
): Promise<RoomMaterialDeclarationEntry[]> {
  if (input.requirements.length === 0) return [];
  const db = getDb();
  const [reach, boundary] = await Promise.all([
    resolveMaterialMilestone(db, context, input.personId),
    getDisclosureBoundary(db, context, input.personId),
  ]);
  return input.requirements.flatMap((declaration) => {
    const detail = declaration.detail ?? null;
    const reached = milestoneReachAtLeast(reach, declaration.stage);
    const rowized = input.requests.some(
      (entry) =>
        entry.origin === "declaration" &&
        entry.kind === declaration.kind &&
        entry.detail === detail &&
        entry.stage === declaration.stage,
    );
    if (reached || rowized) return [];
    const autoOpen = boundary !== null && milestoneReachAtLeast(declaration.stage, boundary);
    return [{ kind: declaration.kind, detail, stage: declaration.stage, autoOpen }];
  });
}

/** The room hand's filing result — `autoAnswered` is the within-delegation face. */
export type FileRoomMaterialRequestResult =
  | { ok: true; autoAnswered: boolean }
  | { refused: MaterialRequestRefusalReason | "invalid" };

/**
 * File one adhoc material request from the room hand — the
 * `fileMaterialRequest` choke owns every rule; this wrapper maps a malformed
 * submission (bad kind, "other" without detail) and the typed refusals to
 * stable codes for the room's error banner. The job is read as the
 * requesting staff member first (ADR-0149): a job they cannot see is the
 * job nothing holds, and nothing is filed on it.
 */
export async function fileRoomMaterialRequest(
  context: DisclosureContext,
  input: { jobId: string; personId: string; kind: string; detail?: string; note?: string },
  requestedByPersonId: string,
): Promise<FileRoomMaterialRequestResult> {
  if ((await loadJobPosting(context, requestedByPersonId, input.jobId)) === null) {
    return { refused: "job_not_found" };
  }
  try {
    const result = await fileMaterialRequest(
      getDb(),
      context,
      // The choke Zod-parses; a forged kind/detail surfaces as `invalid`.
      input as Parameters<typeof fileMaterialRequest>[2],
      requestedByPersonId,
    );
    return { ok: true, autoAnswered: result.autoAnswered };
  } catch (error) {
    if (error instanceof MaterialRequestRefusedError) {
      return { refused: error.reason };
    }
    if (error instanceof Error && error.name === "ZodError") {
      return { refused: "invalid" };
    }
    throw error;
  }
}

/**
 * Where a recorded serve sends the caller: a presigned GET, or a body to write
 * out. The label reaches the wire only as a composed `content-disposition`, on
 * both arms — the presigned one bakes it into the signature, so the route
 * transports the header and never re-derives it from candidate-authored text.
 */
export type RoomMaterialTarget =
  | { via: "redirect"; url: string }
  | { via: "text"; body: string; disposition: string | null };

/**
 * The recorded open/download target of one disclosed material:
 * re-judges the gate and appends the `viewed`/`downloaded` row in the choke,
 * THEN serves — a stored original as a short-TTL presigned GET, a pasted body
 * inline. Delivery never precedes the record, whatever the kind. Null — one
 * indistinguishable not-found — for a closed gate, another person's row, a
 * deleted material, storage-less file rows, and garbage ids; nothing is
 * recorded on a refused serve.
 */
export async function recordAndResolveRoomMaterialTarget(
  context: DisclosureContext,
  input: { personId: string; sourceId: string; download: boolean },
  deps: RoomMaterialDeps = {},
): Promise<RoomMaterialTarget | null> {
  const rows = await listDisclosedMaterialsForOrganization(getDb(), context, {
    personId: input.personId,
    level: "full",
  });
  const material = rows.find((candidate) => candidate.id === input.sourceId);
  if (material === undefined) return null;
  const route = servableRoute(material, (deps.storageConfigured ?? isStorageConfigured)());
  const body = route === "inline_text" ? material.content : null;
  if (route === null || (route === "inline_text" && body === null)) return null;
  const recorded = await recordMaterialAccess(getDb(), context, {
    personId: input.personId,
    materialId: material.id,
    level: "full",
    action: input.download ? "downloaded" : "viewed",
  });
  if (!recorded) return null;
  if (body !== null) {
    return {
      via: "text",
      body,
      disposition: input.download ? attachmentDisposition(material.label) : null,
    };
  }
  return {
    via: "redirect",
    url: await (deps.presignUrl ?? getDownloadUrl)(
      material.ref,
      MATERIAL_DOWNLOAD_TTL_S,
      input.download ? { attachmentFilename: material.label } : {},
    ),
  };
}
