import { useTranslation } from "react-i18next";
import { Form, Link } from "react-router";
import { Banner } from "../ui/banner";
import { Button } from "../ui/button";
import { cn, FOCUS_RING } from "../ui/cn";
import { Confirm } from "../ui/confirm";
import { OperationRow } from "./operation-row";

/**
 * Deletion section of the settings modal's data tab: one operation row whose right-end verb
 * arms the two-step confirmation — the
 * first click only opens the confirm face in place, the destructive button
 * never receives default focus, and the arm trigger wears `danger` like
 * every destructive arm (the connections revoke). The honest consequence
 * enumeration stays permanently visible below the row, and it says what the
 * candidate door will actually do (ADR-0219): for a person who also holds
 * an organization seat (`keepsOrganizationSeat`) the verb CLOSES the
 * candidate account — the candidate-side rows go, the person, their seat
 * and their identity stay, and full erasure is pointed at the staff realm's
 * own door; for everyone else the account is the person and the whole
 * person erases. `_action=erase` reaches the `deleteCandidateAccount` door
 * through the hosting action — the injected fetcher form + resource action.
 * Success signs out and redirects to `/signin`; the typed `last_admin`
 * refusal (a seat granted mid-erasure) renders as a Banner with the session
 * intact and zero writes. Copy remains in the existing `profile` namespace.
 */

const LINK_CLASSES = cn("inline-link rounded-input", FOCUS_RING);
const SUBSECTION_HEADING_CLASSES = "font-semibold text-fg text-title";
const BODY_CLASSES = "text-body text-fg";

export function PrivacyDeleteSection({
  name,
  keepsOrganizationSeat,
  lastAdminRefused,
  FormComponent = Form,
  action,
}: {
  name: string;
  /** The person also holds an organization seat: the verb closes the candidate account and the enumeration says what stays. */
  keepsOrganizationSeat: boolean;
  lastAdminRefused: boolean;
  /** A fetcher's `Form` for overlay hosts; defaults to the navigating Form. */
  FormComponent?: typeof Form;
  action?: string;
}) {
  const { t } = useTranslation("profile");
  const consequences = keepsOrganizationSeat
    ? [
        t("delete.close.consequence.signIn"),
        t("delete.consequence.profile"),
        t("delete.consequence.searchChunks"),
        t("delete.close.consequence.messages"),
        t("delete.consequence.applications"),
        t("delete.close.consequence.settings"),
        t("delete.consequence.restricted"),
      ]
    : [
        t("delete.consequence.profile"),
        t("delete.consequence.searchChunks"),
        t("delete.consequence.messages"),
        t("delete.consequence.applications"),
        t("delete.consequence.memberships"),
        t("delete.consequence.settings"),
        t("delete.consequence.restricted"),
        t("delete.consequence.accountLinks"),
      ];
  return (
    <div className="space-y-5" data-testid="privacy-delete">
      {lastAdminRefused ? (
        <Banner variant="error" data-testid="delete-error">
          {t("delete.lastAdminBefore")}{" "}
          <Link
            to="/org/members"
            data-testid="delete-error-org-members-link"
            className={LINK_CLASSES}
          >
            {t("delete.lastAdminMembersLink")}
          </Link>{" "}
          {t("delete.lastAdminAfter")}
        </Banner>
      ) : null}

      <OperationRow label={t("delete.rowLabel")} description={t("delete.immediate")}>
        {/* The first click only arms the confirmation; nothing is written
            until the explicit confirm submits, and focus lands on cancel —
            never the destructive button. */}
        <Confirm
          variant="danger"
          trigger={
            <Button variant="danger" data-testid="delete-start">
              {keepsOrganizationSeat ? t("delete.close.startButton") : t("delete.startButton")}
            </Button>
          }
          question={
            <span data-testid="delete-question">
              {keepsOrganizationSeat
                ? t("delete.close.confirmQuestion", { name })
                : t("delete.confirmQuestion", { name })}
            </span>
          }
        >
          <FormComponent method="post" action={action} className="inline-flex">
            <input type="hidden" name="_action" value="erase" />
            <Button type="submit" variant="danger" data-testid="delete-confirm">
              {keepsOrganizationSeat ? t("delete.close.confirmButton") : t("delete.confirmButton")}
            </Button>
          </FormComponent>
        </Confirm>
      </OperationRow>

      <section
        data-testid="delete-consequences"
        data-mode={keepsOrganizationSeat ? "close" : "erase"}
        className="space-y-4"
      >
        <h3 className={SUBSECTION_HEADING_CLASSES}>{t("delete.consequencesHeading")}</h3>
        <ul className="flex list-none flex-col gap-2">
          {consequences.map((item) => (
            <li key={item} className="text-body text-fg">
              {item}
            </li>
          ))}
        </ul>
        <h3 className={SUBSECTION_HEADING_CLASSES}>{t("delete.remainsHeading")}</h3>
        <p className={BODY_CLASSES}>
          {keepsOrganizationSeat ? t("delete.close.remainsBody") : t("delete.remainsBody")}
        </p>
      </section>
    </div>
  );
}
