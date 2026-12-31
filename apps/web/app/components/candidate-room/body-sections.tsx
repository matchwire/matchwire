import type { CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { mobilityLabel, sideJobDesireLabel } from "../intent-labels";
import { locationPreferenceLabel } from "../location-labels";
import { profileEmploymentTypeLabels } from "../profile-labels";
import { salaryRangeLabel } from "../salary-labels";
import { SkillChip } from "../skill-chip";
import { Button } from "../ui/button";
import { cn } from "../ui/cn";
import { officeFrequencyRangeLabel } from "../ui/office-frequency-range";
import { SECTION_HEADING_CLASSES } from "../ui/section-heading";
import { VerificationBadge } from "../ui/verification-badge";
import { verificationClaimLabel } from "../verification-labels";
import { RoomEvaluationForm } from "./evaluation-form";
import { RoomEvaluationRollup } from "./evaluation-rollup";
import { RoomHiddenFields, useRoomFormEnv } from "./form-env";
import { RoomMaterialRequestsSection } from "./material-requests-section";
import { RoomMaterialsSection } from "./materials-section";
import {
  DD_CLASSES,
  DT_CLASSES,
  ENTRY_CLASSES,
  KICKER_CLASSES,
  LIST_CLASSES,
  SECTION_CARD_CLASSES,
} from "./room-classes";
import type { CandidateRoomView } from "./types";

/**
 * A preference label: wraps inside its own column, and stands 12px under the
 * pair above once the pairs stack (the list's 4px row gap plus this 8px).
 */
const PREF_DT_CLASSES = cn(DT_CLASSES, "min-w-0 wrap-break-word @max-3xs:not-first:mt-2");

/**
 * The room's body flow — profile, openToWork-gated preferences, skills,
 * work, the organization-internal evaluation panel, and the verification
 * panel — moved verbatim from the standalone route so a panel
 * host can compose the same body over a list.
 */
export function RoomBodySections({ view }: { view: CandidateRoomView }) {
  const { t, i18n } = useTranslation("candidates");
  const { Form, action } = useRoomFormEnv();
  const employmentTypeLabels = profileEmploymentTypeLabels(t);
  // Narrowed once so the null check reaches the map callbacks below.
  const verification = view.verification;
  return (
    <>
      <section className={SECTION_CARD_CLASSES}>
        <h2 className={SECTION_HEADING_CLASSES}>{t("candidateDetail.profileHeading")}</h2>
        {view.kind === "anonymous" ? (
          /* The anonymous arm's mask line (design guideline §7, ADR-0200):
             masked fields + one reason sentence, nothing beyond it. */
          <p className="m-0 text-fg-muted text-sub" data-testid="candidate-anonymous-note">
            {t("candidateDetail.anonymousNote")}
          </p>
        ) : (
          <>
            {view.label !== undefined ? (
              <p className="m-0 text-body text-fg" data-testid="candidate-label">
                {view.label}
              </p>
            ) : null}
            {view.summary !== undefined ? (
              <p className="m-0 text-body text-fg" data-testid="candidate-summary">
                {view.summary}
              </p>
            ) : (
              <p className="m-0 text-fg-faint text-sub">{t("candidateDetail.noSummary")}</p>
            )}
          </>
        )}
      </section>

      {/* Show job search intent and preferences only while openToWork (EE18).
          Otherwise the loader omits both. */}
      {view.intent !== undefined && view.preferences !== undefined ? (
        <section data-testid="candidate-intent" className={SECTION_CARD_CLASSES}>
          <h2 className={SECTION_HEADING_CLASSES}>{t("room.preferencesHeading")}</h2>
          {/* The box's width decides the shape, never the viewport's: two
              columns while the box holds them, the label column stopping at
              half the box so the value never thins to a strip; below that,
              each value stacks under its label. */}
          <div className="@container">
            <dl
              className="m-0 grid grid-cols-1 gap-y-1 text-meta @3xs:grid-cols-(--pref-cols) @3xs:gap-x-4 @3xs:gap-y-1.5"
              style={{ "--pref-cols": "fit-content(50%) minmax(0,1fr)" } as CSSProperties}
            >
              <dt className={PREF_DT_CLASSES}>{t("room.prefMobility")}</dt>
              <dd className={DD_CLASSES}>
                {t("card.intent", { mobility: mobilityLabel(t, view.intent.mobility) })}
                {/* Omit start date and weekly hours because candidates cannot currently edit stale values. */}
                {view.intent.sideJobDesire !== undefined
                  ? t("card.intentSideJobPart", {
                      sideJob: sideJobDesireLabel(t, view.intent.sideJobDesire),
                    })
                  : ""}
              </dd>
              {view.preferences.desiredOccupations.length > 0 ? (
                <>
                  <dt className={PREF_DT_CLASSES}>{t("room.prefOccupations")}</dt>
                  <dd className={DD_CLASSES} data-testid="candidate-occupations">
                    {view.preferences.desiredOccupations.join(t("common:separator.list"))}
                  </dd>
                </>
              ) : null}
              {view.preferences.desiredLocations !== undefined &&
              view.preferences.desiredLocations.length > 0 ? (
                <>
                  <dt className={PREF_DT_CLASSES}>{t("room.prefLocations")}</dt>
                  <dd className={DD_CLASSES} data-testid="candidate-locations">
                    {view.preferences.desiredLocations
                      .map((value) => locationPreferenceLabel(t, i18n.language, value))
                      .join(t("common:separator.list"))}
                  </dd>
                </>
              ) : null}
              {view.preferences.desiredSalaryRows.length > 0 ? (
                <>
                  <dt className={PREF_DT_CLASSES}>{t("room.prefSalary")}</dt>
                  <dd className={DD_CLASSES} data-testid="candidate-salary">
                    {view.preferences.desiredSalaryRows
                      .map((entry) => salaryRangeLabel(t, i18n.language, entry))
                      .join(t("common:separator.list"))}
                  </dd>
                </>
              ) : null}
              {view.preferences.desiredOfficeFrequency !== undefined ? (
                <>
                  <dt className={PREF_DT_CLASSES}>{t("room.prefOffice")}</dt>
                  <dd className={DD_CLASSES} data-testid="candidate-office-frequency">
                    {t("room.officeAccept", {
                      range: officeFrequencyRangeLabel(t, view.preferences.desiredOfficeFrequency),
                    })}
                  </dd>
                </>
              ) : null}
              {view.preferences.desiredEmploymentTypes !== undefined ? (
                <>
                  <dt className={PREF_DT_CLASSES}>{t("room.desiredEmployment")}</dt>
                  <dd className={DD_CLASSES} data-testid="candidate-employment-types">
                    {view.preferences.desiredEmploymentTypes
                      .map((value) => employmentTypeLabels[value])
                      .join(t("common:separator.list"))}
                  </dd>
                </>
              ) : null}
            </dl>
          </div>
        </section>
      ) : null}

      <section className={SECTION_CARD_CLASSES}>
        <h2 className={SECTION_HEADING_CLASSES}>{t("candidateDetail.skillsHeading")}</h2>
        {view.skills.length === 0 ? (
          <p className="m-0 text-fg-faint text-sub">{t("candidateDetail.noSkills")}</p>
        ) : (
          <ul className="m-0 flex list-none flex-wrap gap-1.5 p-0" data-testid="candidate-skills">
            {view.skills.map((skill, index) => {
              const badge = verification?.badges[`/skills/${index}`];
              return (
                <li key={skill.name} className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
                  {/* The candidate's own tier rides inside the claim's chip (D-140);
                      the verification badge beside it judges the whole claim. The
                      row wraps: the badge drops under its chip whole where the two
                      do not fit, and the name folds only once the chip alone is
                      wider than the row (D-320). */}
                  <SkillChip
                    name={skill.name}
                    keywords={skill.keywords}
                    proficiencyLevel={skill.proficiency?.level}
                    tierTestId={`candidate-skill-tier-${index}`}
                  />
                  {badge !== undefined ? (
                    <VerificationBadge badge={badge} testId={`detail-trust-skills-${index}`} />
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section className={SECTION_CARD_CLASSES}>
        <h2 className={SECTION_HEADING_CLASSES}>{t("candidateDetail.workHeading")}</h2>
        {view.work.length === 0 ? (
          <p className="m-0 text-fg-faint text-sub">{t("candidateDetail.noWork")}</p>
        ) : (
          <ul className={LIST_CLASSES} data-testid="candidate-work">
            {view.work.map((entry, index) => {
              const badge = verification?.badges[`/work/${index}`];
              return (
                // biome-ignore lint/suspicious/noArrayIndexKey: the verification badges are addressed by position (`/work/<index>`), so the key follows the same addressing.
                <li key={`${entry.name}-${entry.position}-${index}`} className={ENTRY_CLASSES}>
                  {t("candidateDetail.workEntry", {
                    position: entry.position,
                    company: entry.name,
                  })}{" "}
                  {badge !== undefined ? (
                    <VerificationBadge badge={badge} testId={`detail-trust-work-${index}`} />
                  ) : null}
                  {entry.summary !== undefined ? (
                    <span className="mt-1 block text-fg-faint text-sub">{entry.summary}</span>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {/* Team evaluations are internal to the organization, rendered
            ONLY on employer-facing surfaces (never to candidates). Two facts sit
            here in the mock's order: the record — the request
            path's saved evaluations — then one's own hand, the quick
            evaluation form; they never merge. */}
      <section data-testid="evaluation-panel" className={SECTION_CARD_CLASSES}>
        <h2 className={SECTION_HEADING_CLASSES}>{t("candidateDetail.evaluationHeading")}</h2>
        <p className="m-0 mb-3 text-fg-faint text-sub" data-testid="evaluation-visibility-note">
          {t("candidateDetail.evaluationVisibilityNote")}
        </p>
        <div className="flex flex-col gap-5">
          <div>
            <p className={KICKER_CLASSES} data-testid="evaluation-rollup-kicker">
              {t("candidateDetail.requestEvaluationsKicker")}
            </p>
            <RoomEvaluationRollup rows={view.itemEvaluations} />
          </div>
          <div>
            <p className={KICKER_CLASSES} data-testid="evaluation-quick-kicker">
              {t("candidateDetail.quickEvaluationKicker")}
            </p>
            <RoomEvaluationForm evaluation={view.evaluation} />
          </div>
        </div>
      </section>

      {/*
       * Claim badges are visible to every permitted viewer, while verification
       * controls require organization membership. The server choke independently
       * refuses forged writes.
       */}
      {verification === null ? null : (
        <section data-testid="verification-panel" className={SECTION_CARD_CLASSES}>
          <h2 className={SECTION_HEADING_CLASSES}>{t("candidateDetail.verificationHeading")}</h2>
          {verification.claims.length === 0 ? (
            <p className="m-0 text-fg-faint text-sub">{t("candidateDetail.noClaims")}</p>
          ) : (
            <ul className={LIST_CLASSES} data-testid="verification-claims">
              {verification.claims.map((claim) => (
                <li key={claim.claimPath} className={ENTRY_CLASSES}>
                  <div className="flex flex-wrap items-center gap-2">
                    {/* The claim's name is a value the candidate typed: it folds
                        anywhere inside its own element (D-309, D-320). */}
                    <span className="wrap-anywhere" data-testid={`claim-label-${claim.claimPath}`}>
                      {verificationClaimLabel(t, claim)}
                    </span>{" "}
                    <VerificationBadge
                      badge={claim.badge}
                      testId={`claim-trust-${claim.claimPath}`}
                    />{" "}
                    {verification.canVerify ? (
                      <>
                        <Form
                          method="post"
                          {...(action !== undefined && { action })}
                          className="inline-flex"
                        >
                          <RoomHiddenFields />
                          <input type="hidden" name="_action" value="verify-claim" />
                          <input type="hidden" name="claimPath" value={claim.claimPath} />
                          <input type="hidden" name="state" value="verified" />
                          <Button type="submit" size="sm" data-testid={`verify-${claim.claimPath}`}>
                            {t("candidateDetail.verify")}
                          </Button>
                        </Form>{" "}
                        <Form
                          method="post"
                          {...(action !== undefined && { action })}
                          className="inline-flex"
                        >
                          <RoomHiddenFields />
                          <input type="hidden" name="_action" value="verify-claim" />
                          <input type="hidden" name="claimPath" value={claim.claimPath} />
                          <input type="hidden" name="state" value="disputed" />
                          <Button
                            type="submit"
                            size="sm"
                            data-testid={`dispute-${claim.claimPath}`}
                          >
                            {t("candidateDetail.dispute")}
                          </Button>
                        </Form>
                      </>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {/* ADR-0159 disclosed materials — after the verification panel; zero
          rows render nothing (no existence oracle). */}
      <RoomMaterialsSection materials={view.materials} />
      {/* The pair's material asks + the filing hand — renders
          only with a job context and a relationship container. */}
      <RoomMaterialRequestsSection view={view} />
    </>
  );
}
