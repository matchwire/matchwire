import {
  companyNameInputSchema,
  disclosurePolicySchema,
  disclosureSubjectSchema,
  materialDisclosurePolicySchema,
  STRICT_UUID_PATTERN,
} from "@matchwire/schema";
import type { CSSProperties, FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { data, redirect } from "react-router";
import { consentRefusalLabel } from "../components/consent-labels";
import { candidateRefusalRefusalLabel } from "../components/refusal-labels";
import { MaterialsPrivacySection } from "../components/settings/materials-privacy-section";
import { AutoSharedRailCard, RecordRailCard } from "../components/settings/privacy-rail";
import { type RefusalRowView, RefusalSection } from "../components/settings/refusal-section";
import { SharedCompaniesSection } from "../components/settings/shared-companies-section";
import { LIST_FRAME_PROPS } from "../components/ui/answer-leave-focus";
import { Banner } from "../components/ui/banner";
import { PageHeader } from "../components/ui/page-header";
import { SECTION_HEADING_CLASSES } from "../components/ui/section-heading";
import { SendFailedBanner } from "../components/ui/send-failed-banner";
import { setDisclosurePolicyForPerson } from "../disclosure-policy.server";
import { getInstance } from "../i18n/i18next.server";
import { changeMaterialDisclosure } from "../import-tray.server";
import { type TransportFailed, guardTransport } from "../lib/transport-failure";
import { type SubmitSaveOptions, useInPageSave, usePressedHand } from "../lib/use-in-page-save";
import { useSendFailed } from "../lib/use-send-failed";
import { loadPrivacyLedger } from "../privacy-ledger.server";
import { loadPrivacyOverview } from "../privacy.server";
import {
  addRefusalForPerson,
  confirmSuggestionForPerson,
  dismissSuggestionForPerson,
  listDerivedRefusalNamesForPerson,
  listRefusalsForPerson,
  listSuggestionsForPerson,
  revokeRefusalForPerson,
} from "../refusals.server";
import { requireCandidateSession, signOutCandidateHeaders } from "../session.server";
import type { Route } from "./+types/privacy";

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: loaderData?.metaTitle ?? "matchwire" }];
}

/** Show the three latest history entries in the rail. */
const RAIL_PAGE_SIZE = 3;

/**
 * Show the standing name policy even without materials. Keep future automatic sharing
 * preferences separate from current access and its history.
 */
export async function loader({ request, context: routerContext }: Route.LoaderArgs) {
  const session = await requireCandidateSession(request);
  const { t } = getInstance(routerContext);
  const [overview, ledger] = await Promise.all([
    loadPrivacyOverview(session.personId),
    // The rail's slice: the newest three plus the total the door says.
    loadPrivacyLedger(session.personId, { page: 1, pageSize: RAIL_PAGE_SIZE }),
  ]);
  if (overview === null || ledger === null) {
    throw redirect("/signin", { headers: await signOutCandidateHeaders(request) });
  }
  // The unified rows carry the person's own words plus the bound org's live
  // official name from the seam's own join — no directory listing;
  // the add field searches the bounded `/api/organizations` route on demand
  // (ADR-0203 §5), so no full-market enumeration rides this loader.
  const refusalRows = await listRefusalsForPerson(session.personId);
  // The derived rows: current-employer names from the person's own
  // work history — computed per load exactly as the eligibility seam derives
  // them per evaluation, so ending the tenure clears the row with nothing to
  // revoke. They precede the manual rows and carry no delete control.
  const derivedRefusals = await listDerivedRefusalNamesForPerson(session.personId);
  // The suggestion lane: per name-only row, the near registrations
  // the person has not answered — derived on this load, never stored, so a
  // registration, rename, or declared name that creates nearness shows up
  // here by itself and an answered one is gone on the next load.
  const suggestionsByRow = new Map(
    (await listSuggestionsForPerson(session.personId)).map((row) => [
      row.refusalId,
      row.suggestions,
    ]),
  );
  // The rows lead with the person's own words; a bound row also carries the
  // org's LIVE official name for the quiet annotation. Name-only
  // rows (officialName null) render words-only, plus their suggestions.
  const refusals: RefusalRowView[] = refusalRows.map((refusal) => ({
    id: refusal.id,
    companyName: refusal.companyName,
    officialName: refusal.officialName,
    suggestions: suggestionsByRow.get(refusal.id) ?? [],
  }));
  return {
    metaTitle: t("settings:privacy.metaTitle"),
    sharedCompanies: overview.sharedCompanies,
    identityPolicy: overview.identityPolicy,
    emailPolicy: overview.emailPolicy,
    phonePolicy: overview.phonePolicy,
    phoneRowVisible: overview.phoneRowVisible,
    materialsSummary: overview.materialsSummary,
    autoSharedMaterials: overview.autoSharedMaterials,
    ledger,
    refusals,
    derivedRefusals,
    timeZone: overview.timeZone,
  };
}

/** Multiplexes the disclosure-control operations; refusals map to typed 400s. */
export async function action({ request, context: routerContext }: Route.ActionArgs) {
  const session = await requireCandidateSession(request);
  const { t } = getInstance(routerContext);
  const form = await request.formData();
  const actionKind = form.get("_action");

  if (actionKind === "set-disclosure-policy") {
    // One tap, no confirmation (D-034, subject-parametric): the
    // setter appends a policy row and nothing else, so accepting instantly
    // shares nothing at this instant.
    const subject = disclosureSubjectSchema.safeParse(form.get("subject"));
    const policy = disclosurePolicySchema.safeParse(form.get("policy"));
    if (!subject.success || !policy.success) {
      return data(
        { error: t("common:error.invalidSubmission"), surface: "identity" as const },
        { status: 400 },
      );
    }
    const result = await setDisclosurePolicyForPerson({
      personId: session.personId,
      actorPersonId: session.personId,
      subject: subject.data,
      policy: policy.data,
    });
    if ("refused" in result) {
      return data(
        { error: consentRefusalLabel(t, result.refused), surface: "identity" as const },
        { status: 400 },
      );
    }
    return { ok: true as const, surface: "identity" as const };
  }

  if (actionKind === "set-material-policy") {
    // The material row's select: the same one-change-no-confirm
    // grammar as the ladder — the choke appends a `policy_set` row and
    // nothing else (non-retroactive), so the moment shares nothing.
    // Refusals (another person's material, a vanished one) render on ①'s
    // banner in the shelf's own words.
    const sourceId = form.get("sourceId");
    const policy = materialDisclosurePolicySchema.safeParse(form.get("policy"));
    if (typeof sourceId !== "string" || !STRICT_UUID_PATTERN.test(sourceId) || !policy.success) {
      return data(
        { error: t("common:error.invalidSubmission"), surface: "identity" as const },
        { status: 400 },
      );
    }
    const changed = await changeMaterialDisclosure(session.personId, {
      kind: "policy",
      sourceId,
      policy: policy.data,
    });
    if (!changed.ok) {
      return data(
        {
          error: t(`profile:materials.disclosureError.${changed.error}`),
          surface: "identity" as const,
        },
        { status: 400 },
      );
    }
    return { ok: true as const, surface: "identity" as const };
  }

  if (actionKind === "add-refusal") {
    // ONE field, two arms: a pick posts refusedOrgId, a typed name
    // posts companyName — exactly one, and an empty string is no arm.
    const refusedOrgId = form.get("refusedOrgId");
    const companyName = form.get("companyName");
    const orgArm = typeof refusedOrgId === "string" && refusedOrgId !== "" ? refusedOrgId : null;
    const rawName = typeof companyName === "string" ? companyName.trim() : "";
    const nameArm = rawName === "" ? null : rawName;
    if ((orgArm === null) === (nameArm === null)) {
      return data(
        { error: t("common:error.invalidSubmission"), surface: "refusals" as const },
        { status: 400 },
      );
    }
    if (nameArm !== null && !companyNameInputSchema.safeParse(nameArm).success) {
      // Non-emptiness held above, so the only refusable axis left is the
      // ADR-0153 ceiling.
      return data(
        { error: t("settings:refusals.nameTooLong"), surface: "refusals" as const },
        { status: 400 },
      );
    }
    const result = await addRefusalForPerson(
      orgArm !== null
        ? { personId: session.personId, refusedOrgId: orgArm }
        : { personId: session.personId, companyName: nameArm as string },
    );
    if ("refused" in result) {
      return data(
        { error: candidateRefusalRefusalLabel(t, result.refused), surface: "refusals" as const },
        { status: 400 },
      );
    }
    return { ok: true as const, surface: "refusals" as const };
  }

  if (actionKind === "revoke-refusal") {
    // Row-id keyed: a name-only row leaves by the same door.
    const refusalId = form.get("refusalId");
    if (typeof refusalId !== "string" || refusalId === "") {
      return data(
        { error: t("common:error.invalidSubmission"), surface: "refusals" as const },
        { status: 400 },
      );
    }
    const result = await revokeRefusalForPerson({ personId: session.personId, refusalId });
    if ("refused" in result) {
      return data(
        { error: candidateRefusalRefusalLabel(t, result.refused), surface: "refusals" as const },
        { status: 400 },
      );
    }
    return { ok: true as const, surface: "refusals" as const };
  }

  if (actionKind === "confirm-suggestion") {
    // The service skips the similarity check and ignores rows outside the
    // person's active name-only entries.
    const refusalId = form.get("refusalId");
    const organizationId = form.get("organizationId");
    if (
      typeof refusalId !== "string" ||
      refusalId === "" ||
      typeof organizationId !== "string" ||
      organizationId === ""
    ) {
      return data(
        { error: t("common:error.invalidSubmission"), surface: "refusals" as const },
        { status: 400 },
      );
    }
    const result = await confirmSuggestionForPerson({
      personId: session.personId,
      refusalId,
      organizationId,
    });
    if ("refused" in result) {
      return data(
        { error: candidateRefusalRefusalLabel(t, result.refused), surface: "refusals" as const },
        { status: 400 },
      );
    }
    return { ok: true as const, surface: "refusals" as const };
  }

  if (actionKind === "dismiss-suggestion") {
    // Success hides the suggestion across all of this person's entries.
    const organizationId = form.get("organizationId");
    if (typeof organizationId !== "string" || organizationId === "") {
      return data(
        { error: t("common:error.invalidSubmission"), surface: "refusals" as const },
        { status: 400 },
      );
    }
    const result = await dismissSuggestionForPerson({ personId: session.personId, organizationId });
    if ("refused" in result) {
      return data(
        { error: candidateRefusalRefusalLabel(t, result.refused), surface: "refusals" as const },
        { status: 400 },
      );
    }
    return { ok: true as const, surface: "refusals" as const };
  }

  return data(
    { error: t("common:error.invalidSubmission"), surface: "consent" as const },
    {
      status: 400,
    },
  );
}

// One card per section (the /profile · /conditions · rail card, D-110) with the
// candidate-face section heading inside it (16.5px bold, D-111) — the rail's
// first card and ① start on the same y by structure, never by a padding number.
const SECTION_CLASSES =
  "page-jump-target rounded-card border border-border-soft bg-surface p-5 shadow-card";

type SaveSurface = "consent" | "identity" | "refusals";

type SaveData = { error: string; surface: SaveSurface } | { ok: true; surface: SaveSurface };

export default function PrivacyPanel({ loaderData, actionData }: Route.ComponentProps) {
  const { t } = useTranslation("settings");
  const {
    sharedCompanies,
    identityPolicy,
    emailPolicy,
    phonePolicy,
    phoneRowVisible,
    materialsSummary,
    autoSharedMaterials,
    ledger,
    refusals,
    derivedRefusals,
    timeZone,
  } = loaderData;

  // With JS every verb submits on the page's one fetcher rail (§1-6): the
  // per-surface completion toast confirms, the router's default revalidation
  // refreshes rows and the rail, and the plain form post stays as the no-JS
  // leg (whose errors arrive through actionData below).
  const {
    data: saveData,
    submitSave,
    busy,
    retry,
  } = useInPageSave<SaveData | TransportFailed>((saved) => {
    if (!("ok" in saved)) return null;
    if (saved.surface === "consent" || saved.surface === "identity") {
      return {
        title: t("privacy.consentSaved"),
        dedupeKey: `privacy-${saved.surface}-saved`,
      };
    }
    return { title: t("privacy.refusalsSaved"), dedupeKey: "privacy-refusals-saved" };
  });
  // Every hand on the rail is disabled while it carries a send, and only the
  // pressed one spins (D-363): ③'s buttons send under their own keys, ①'s
  // selects disable without spinning and take their focus back themselves.
  const { pressed, press } = usePressedHand(busy);
  const submitHand =
    (hand: string, options?: SubmitSaveOptions) => (event: FormEvent<HTMLFormElement>) => {
      const accepted = submitSave(event, options);
      if (accepted) press(hand);
      return accepted;
    };
  // The fetcher response outranks actionData: a later rail save must clear or
  // replace a banner left by an earlier no-JS post.
  function surfaceError(surface: SaveSurface): string | null {
    if (saveData !== undefined && "surface" in saveData && saveData.surface === surface) {
      return "error" in saveData ? saveData.error : null;
    }
    if (
      actionData !== undefined &&
      "surface" in actionData &&
      actionData.surface === surface &&
      "error" in actionData
    ) {
      return actionData.error;
    }
    return null;
  }
  const consentError = surfaceError("consent");
  const identityError = surfaceError("identity");
  const refusalsError = surfaceError("refusals");
  // A send cut off before the verdict names no surface, so it is the page's
  // one Banner at the top (D-248): the rail's `retry` sends the same row again.
  const sendFailed = useSendFailed(saveData ?? actionData);
  return (
    <main className="mx-auto w-full max-w-shell p-6" data-testid="privacy-panel">
      {/* Candidate pages keep the home/profile/conditions canvas across page types. */}
      <div className="mx-auto w-full max-w-shell">
        <PageHeader title={t("privacy.title")} />
        {sendFailed !== null ? (
          <SendFailedBanner
            className="mb-3"
            retry={sendFailed === "own" ? { send: retry, busy } : undefined}
          />
        ) : null}
        {/* Main column and summary rail inside the canvas (the job criteria
            tab's precedent), never a new canvas value. */}
        <div
          className="grid grid-cols-1 items-start gap-6 min-[981px]:grid-cols-(--privacy-workspace-cols)"
          style={{ "--privacy-workspace-cols": "minmax(0,1fr) 380px" } as CSSProperties}
        >
          <div className="flex min-w-0 flex-col gap-3">
            {/* Automatic sharing settings — the standing name policy keeps
                this section present even with zero materials;
                material rows join it as they exist, editable in place
                — the one banner is the section's. */}
            <section
              id="materials"
              className={SECTION_CLASSES}
              data-testid="privacy-section-materials"
            >
              <h2 className={SECTION_HEADING_CLASSES}>{t("privacy.materialsHeading")}</h2>
              {identityError !== null ? (
                <Banner variant="error" className="mb-2.5" data-testid="identity-error">
                  {identityError}
                </Banner>
              ) : null}
              <MaterialsPrivacySection
                rows={materialsSummary}
                identityPolicy={identityPolicy}
                emailPolicy={emailPolicy}
                phonePolicy={phonePolicy}
                phoneRowVisible={phoneRowVisible}
                busy={busy}
                submitSave={submitSave}
              />
            </section>

            {/* Companies with active shares. */}
            <section id="shared" className={SECTION_CLASSES} data-testid="privacy-section-shared">
              <h2 className={SECTION_HEADING_CLASSES}>
                {t("privacy.sharedHeading")}{" "}
                {sharedCompanies.length > 0 ? (
                  <span
                    className="font-normal text-fg-faint text-sub"
                    data-testid="shared-companies-count"
                  >
                    {t("privacy.sharedCount", { total: sharedCompanies.length })}
                  </span>
                ) : null}
              </h2>
              {consentError !== null ? (
                <Banner variant="error" className="mb-2.5" data-testid="consent-error">
                  {consentError}
                </Banner>
              ) : null}
              <SharedCompaniesSection rows={sharedCompanies} />
            </section>

            {/* Companies excluded from matching share one list. A frame
                (§12): a revoked row leaves, and the next Tab from the page's
                heading would scroll the list out of view (D-420).
                rows lead with the person's own words, one search-or-add
                field to add, two-step confirm to remove (removal
                widens exposure). */}
            <section
              id="refusals"
              aria-labelledby="refusals-heading"
              {...LIST_FRAME_PROPS}
              className={`${SECTION_CLASSES} outline-none`}
              data-testid="privacy-section-refusals"
            >
              <h2 className={SECTION_HEADING_CLASSES} id="refusals-heading">
                {t("privacy.refusalsHeading")}
              </h2>
              {refusalsError !== null ? (
                <Banner variant="error" className="mb-2.5" data-testid="refusals-error">
                  {refusalsError}
                </Banner>
              ) : null}
              <RefusalSection
                rows={refusals}
                derived={derivedRefusals}
                busy={busy}
                pressed={pressed}
                submitHand={submitHand}
              />
            </section>
          </div>

          <aside className="flex flex-col gap-3" aria-label={t("privacy.rail.autoHeading")}>
            <AutoSharedRailCard
              materials={autoSharedMaterials}
              identityPolicy={identityPolicy}
              emailPolicy={emailPolicy}
              phonePolicy={phonePolicy}
              phoneRowVisible={phoneRowVisible}
            />
            <RecordRailCard entries={ledger.entries} total={ledger.total} timeZone={timeZone} />
          </aside>
        </div>
      </div>
    </main>
  );
}

export async function clientAction({ serverAction }: Route.ClientActionArgs) {
  return guardTransport(serverAction);
}

// The settings modal opens over this route: a `?settings=`-only URL move
// (open/close/tab switch) re-runs no loader here.
export { shouldRevalidateIgnoringSettings as shouldRevalidate } from "../lib/settings-revalidate";
