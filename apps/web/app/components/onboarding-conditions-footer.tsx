import { useOnboardingLink } from "./onboarding-steps";
import { useTranslation } from "react-i18next";
import { withReturnTo } from "./auth/entrance";
import { PageFootBar } from "./page-foot-bar";
import { ButtonLink } from "./ui/button";

/**
 * Full-viewport progression footer for the second onboarding step, the same
 * two-arm, non-blocking shape as the profile footer. The arm is decided by
 * the edit state of desired locations (a candidate without one enters no
 * new matching, so "start with this" is not said to them; the outline skip
 * link moves on and names what turns it into the primary move). Both arms
 * lead to /ready: the SMS-2FA sheet sits right after the first consent,
 * before /profile, so this step has no fork. A destination the
 * step's URL carries (validated by the shell loader) rides on to /ready.
 */
const NEXT_TO = "/ready";

export function OnboardingConditionsFooter({
  onboarded,
  hasDesiredLocations,
  readVersion,
  returnTo = null,
}: {
  onboarded: boolean;
  hasDesiredLocations: boolean;
  readVersion?: () => number | null;
  returnTo?: string | null;
}) {
  const { t } = useTranslation("onboarding");
  const onClick = useOnboardingLink(
    "conditions",
    hasDesiredLocations ? "next" : "skip",
    readVersion,
  );
  if (onboarded !== false) return null;
  const nextTo = withReturnTo(NEXT_TO, returnTo);
  return (
    <PageFootBar data-testid="onboarding-conditions-footer">
      {hasDesiredLocations ? (
        <span className="text-fg-muted text-sub" data-testid="onboarding-conditions-note">
          {t("conditionsFooter.note")}
        </span>
      ) : (
        <span className="text-fg-faint text-sub" data-testid="onboarding-conditions-skip-note">
          {t("conditionsFooter.skipNote")}
        </span>
      )}
      <div className="ml-auto">
        {hasDesiredLocations ? (
          <ButtonLink
            onClick={onClick}
            to={nextTo}
            variant="solid"
            data-testid="onboarding-conditions-next"
          >
            {t("conditionsFooter.next")}
          </ButtonLink>
        ) : (
          // Choosing a location on this page stays the primary move; skipping
          // is the quieter secondary path to the same destination.
          <ButtonLink onClick={onClick} to={nextTo} data-testid="onboarding-conditions-skip">
            {t("conditionsFooter.skip")}
          </ButtonLink>
        )}
      </div>
    </PageFootBar>
  );
}
