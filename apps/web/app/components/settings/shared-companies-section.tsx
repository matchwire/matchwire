import type { ContactSubject } from "@matchwire/schema";
import type { CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { ButtonLink } from "../ui/button";
import { Chip } from "../ui/chip";
import { STANDALONE_LINK_CLASSES } from "../ui/cn";
import { EmptyState } from "../ui/empty-state";
import { PrivacyShieldGlyph } from "./privacy-shield-glyph";

/**
 * The countdown covers the name and documents only. A contact permission
 * keeps the company here even after every engagement closes (D-035).
 */

export interface SharedCompanyRowView {
  organizationId: string;
  organizationName: string;
  /** True when the whole-profile consent fold stands at `full` (the name is shared). */
  nameShared: boolean;
  /** A permission can outlive the value. Show the channel alone (D-028). */
  contacts: ContactSubject[];
  /** Materials whose gate currently opens to this company. */
  materials: { materialId: string; label: string }[];
  /** The person's ACTIVE candidacies at this company, newest change first. */
  candidacies: { candidacyId: string; jobTitle: string }[];
  /**
   * The pair's sharing-end clock: present only when EVERY
   * engagement has ended — the grace line and its link to the selection that
   * ended last: a job's ended screen, or the chat of agreed terms. A
   * partially ended pair carries null (no grace wording); `href` is null only
   * when agreed terms name no chat.
   */
  shareEnds: { daysLeft: number; href: string | null } | null;
}

/**
 * Stacked by default; three columns once the rows' own container — never the
 * viewport — is 36rem wide. The page raises a 380px rail at 981, and the card
 * beside it is then narrower than it is on a 640px screen: the same vessel
 * width must draw the same shape.
 */
const ROW_GRID =
  "grid grid-cols-1 items-center gap-x-3.5 gap-y-1.5 border-border-soft border-t py-3 @xl:grid-cols-(--shared-row-cols)";

export function SharedCompaniesSection({
  rows,
}: {
  /** Live-share companies, name-sorted, with resolved names. */
  rows: SharedCompanyRowView[];
}) {
  const { t } = useTranslation("consent");
  const { t: ts } = useTranslation("settings");
  if (rows.length === 0) {
    return (
      <EmptyState
        frame={false}
        visual={<PrivacyShieldGlyph />}
        title={t("grants.empty")}
        description={t("grants.emptyDescription")}
        // empty-action-none: Sharing starts in a relationship. This list has no action to start one.
        action={null}
        data-testid="shared-companies-empty"
      />
    );
  }
  return (
    <div
      className="@container"
      data-testid="shared-companies-rows"
      // The column template rides ONE inherited CSS variable set on the
      // section container, so header and rows cannot drift apart. Both
      // content columns are minmax(0,1fr): an `auto` track would be sized
      // to the candidacy links' max-content and starve the info column to
      // zero width, drawing the links over the chips.
      style={
        {
          "--shared-row-cols": "minmax(9rem,14rem) minmax(0,1fr) minmax(0,1fr)",
        } as CSSProperties
      }
    >
      <div
        className={`${ROW_GRID} hidden border-t-0 py-1 text-fg-faint text-sub @xl:grid`}
        aria-hidden="true"
      >
        <span>{ts("privacy.sharedColumns.company")}</span>
        <span>{ts("privacy.sharedColumns.info")}</span>
        <span className="@xl:justify-self-end">{ts("privacy.sharedColumns.candidacies")}</span>
      </div>
      {rows.map((row) => (
        <div
          key={row.organizationId}
          className={ROW_GRID}
          data-testid={`shared-company-${row.organizationId}`}
        >
          <span className="min-w-0 font-medium text-body text-fg">{row.organizationName}</span>
          <span className="flex flex-wrap items-center gap-1.5">
            {row.nameShared ? (
              <Chip tier="quiet" wrap data-testid={`shared-name-chip-${row.organizationId}`}>
                {ts("privacy.nameLabel")}
              </Chip>
            ) : null}
            {row.contacts.map((subject) => (
              <Chip
                key={subject}
                tier="quiet"
                wrap
                data-testid={`shared-contact-chip-${subject}-${row.organizationId}`}
              >
                {subject === "email"
                  ? ts("privacy.emailPermission")
                  : ts("privacy.phonePermission")}
              </Chip>
            ))}
            {row.materials.map((material) => (
              <Chip
                key={material.materialId}
                tier="quiet"
                wrap
                // A file name may hold no break opportunity at all.
                className="wrap-anywhere"
                data-testid={`shared-material-chip-${material.materialId}`}
              >
                {material.label}
              </Chip>
            ))}
          </span>
          <span className="flex flex-wrap items-center gap-1.5 @xl:justify-self-end">
            {row.candidacies.map((candidacy) => (
              <ButtonLink
                key={candidacy.candidacyId}
                to={`/applications/${candidacy.candidacyId}`}
                size="sm"
                className="wrap-anywhere"
                data-testid={`shared-candidacy-link-${candidacy.candidacyId}`}
              >
                {candidacy.jobTitle}
              </ButtonLink>
            ))}
            {row.shareEnds !== null ? (
              <span className="text-fg-muted text-sub">
                {/* The clock-derived DAY COUNT carries the testid alone: the
                  VRT mask keyed on it must cover the moving number, never the
                  fixed link copy beside it (ADR-0194). */}
                <span data-testid={`shared-grace-${row.organizationId}`}>
                  {ts("privacy.shareEndsIn", { days: row.shareEnds.daysLeft })}
                </span>
                {row.shareEnds.href !== null ? (
                  <>
                    {" "}
                    <Link
                      to={row.shareEnds.href}
                      className={STANDALONE_LINK_CLASSES}
                      data-testid={`shared-ended-link-${row.organizationId}`}
                    >
                      {ts("privacy.shareEndsLink")}
                    </Link>
                  </>
                ) : null}
              </span>
            ) : null}
          </span>
        </div>
      ))}
    </div>
  );
}

/**
 * The /privacy/history rail's slim companies card body: name + chips, no
 * links — the right rail states the CURRENT facts while the page body holds
 * the past (the mock places past events on the left and current ones on the right).
 */
export function SharedCompaniesSlimList({ rows }: { rows: SharedCompanyRowView[] }) {
  const { t: ts } = useTranslation("settings");
  return (
    <div className="flex flex-col gap-3" data-testid="shared-companies-slim">
      {rows.map((row) => (
        <div
          key={row.organizationId}
          className="flex flex-col gap-1"
          data-testid={`shared-company-slim-${row.organizationId}`}
        >
          <span className="font-medium text-fg text-meta">{row.organizationName}</span>
          <span className="flex flex-wrap items-center gap-1.5">
            {row.nameShared ? (
              <Chip tier="quiet" wrap>
                {ts("privacy.nameLabel")}
              </Chip>
            ) : null}
            {row.contacts.map((subject) => (
              <Chip key={subject} tier="quiet" wrap>
                {subject === "email"
                  ? ts("privacy.emailPermission")
                  : ts("privacy.phonePermission")}
              </Chip>
            ))}
            {row.materials.map((material) => (
              <Chip key={material.materialId} tier="quiet" wrap className="wrap-anywhere">
                {material.label}
              </Chip>
            ))}
          </span>
        </div>
      ))}
    </div>
  );
}
