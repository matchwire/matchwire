import type { DisclosurePolicy, MaterialDisclosurePolicy } from "@matchwire/schema";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import type { PrivacyLedgerEntry } from "../../privacy-ledger.server";
import { cn, STANDALONE_LINK_CLASSES } from "../ui/cn";
import { PrivacyLedgerList } from "./privacy-ledger";

/**
 * The /privacy right rail: automatic sharing — a read-only derivation
 * of the automatic sharing settings (label = the stage, value = what opens there) — and
 * Record, the merged ledger's latest three (the loader's own slice) with
 * the door to the full page once the total exceeds them.
 * The name's line derives from the folded identity policy, and
 * the contact lines from the folded email/phone policies (the
 * phone participates only while a contact-use verified number exists,
 * D-014): each sits on its chosen stage, and no automatic sharing renders as
 * its own line so the rail never silently drops a shared thing.
 * Each line stays a row, name beside value: the name keeps its floor and
 * takes up to half the row, folding inside its own box past that; the value
 * takes the rest and folds there, an unbroken material name anywhere.
 */

export interface AutoSharedMaterialView {
  materialId: string;
  label: string;
  policy: MaterialDisclosurePolicy;
}

const RAIL_CARD_CLASSES = "rounded-card border border-border-soft bg-surface p-5 shadow-card";
const RAIL_HEADING_CLASSES = "m-0 font-semibold text-fg-muted text-meta";

/** The stages that share automatically, from the earliest to open to the latest. */
const STAGES = ["on_match", "on_scheduling", "on_interview_passed"] as const;

const RAIL_TERM_CLASSES = "min-w-28 max-w-1/2 shrink-0 wrap-break-word text-fg-faint text-sub";

export function AutoSharedRailCard({
  materials,
  identityPolicy,
  emailPolicy,
  phonePolicy,
  phoneRowVisible,
}: {
  materials: AutoSharedMaterialView[];
  identityPolicy: DisclosurePolicy;
  emailPolicy: DisclosurePolicy;
  phonePolicy: DisclosurePolicy;
  /** D-014: no contact-use verified number → the phone joins no line. */
  phoneRowVisible: boolean;
}) {
  const { t } = useTranslation("settings");
  // The standing subjects, in the ① reading order — the phone exists here
  // only while a contact-use verified number does.
  const subjects = [
    { key: "name", label: t("privacy.nameLabel"), policy: identityPolicy },
    { key: "email", label: t("privacy.emailLabel"), policy: emailPolicy },
    ...(phoneRowVisible
      ? [{ key: "phone", label: t("privacy.phoneLabel"), policy: phonePolicy }]
      : []),
  ];
  return (
    <div className={RAIL_CARD_CLASSES} data-testid="privacy-rail-auto-shared">
      <p className={RAIL_HEADING_CLASSES}>{t("privacy.rail.autoHeading")}</p>
      <dl className="m-0 mt-3 flex flex-col gap-2.5 text-meta">
        {subjects
          .filter((subject) => subject.policy === "private")
          .map((subject) => (
            // Nothing opens automatically for this subject — said in so many
            // words rather than by omission (R6's private phrasing).
            <div
              key={subject.key}
              className="flex items-baseline gap-2"
              data-testid={`rail-${subject.key}-private`}
            >
              <dt className={RAIL_TERM_CLASSES}>{subject.label}</dt>
              <dd className="m-0 min-w-0 wrap-anywhere text-fg">{t("privacy.rail.namePrivate")}</dd>
            </div>
          ))}
        {STAGES.map((stage) => {
          // `private` materials never appear — nothing opens automatically.
          const items = materials.filter((material) => material.policy === stage);
          const stageSubjects = subjects.filter((subject) => subject.policy === stage);
          if (stageSubjects.length === 0 && items.length === 0) return null;
          return (
            <div key={stage} className="flex items-baseline gap-2">
              <dt className={RAIL_TERM_CLASSES}>{t(`privacy.rail.stage.${stage}`)}</dt>
              <dd className="m-0 flex min-w-0 flex-wrap items-baseline gap-x-1.5 wrap-anywhere text-fg">
                {stageSubjects.map((subject, index) => (
                  <span key={subject.key} className="inline-flex items-baseline gap-x-1.5">
                    {index > 0 ? <span aria-hidden="true">{t("privacy.rail.join")}</span> : null}
                    <span>{subject.label}</span>
                  </span>
                ))}
                {items.map((material, index) => (
                  <span
                    key={material.materialId}
                    className="inline-flex max-w-full items-baseline gap-x-1.5"
                  >
                    {stageSubjects.length > 0 || index > 0 ? (
                      <span aria-hidden="true">{t("privacy.rail.join")}</span>
                    ) : null}
                    {/* The original, in a new tab — the shelf's CardVisual=open-link grammar. */}
                    <a
                      href={`/profile/materials/${material.materialId}/file`}
                      target="_blank"
                      rel="noreferrer"
                      className={cn(STANDALONE_LINK_CLASSES, "min-w-0 max-w-full")}
                      data-testid={`rail-material-link-${material.materialId}`}
                    >
                      {material.label}
                    </a>
                  </span>
                ))}
              </dd>
            </div>
          );
        })}
      </dl>
    </div>
  );
}

export function RecordRailCard({
  entries,
  total,
  timeZone,
}: {
  /** The ledger's latest rows — the loader serves the newest three. */
  entries: PrivacyLedgerEntry[];
  /** Every row the full page holds (after the record's exclusions), not this slice's length. */
  total: number;
  timeZone: string | null;
}) {
  const { t } = useTranslation("settings");
  return (
    <div className={RAIL_CARD_CLASSES} data-testid="privacy-rail-record">
      <p className={`${RAIL_HEADING_CLASSES} flex items-baseline gap-2`}>
        {t("privacy.rail.recordHeading")}
        {/* The door earns its place once the three-row slice truncates the
            record, and says how much lies behind it — the whole ledger's
            count, never this slice's (D-047). */}
        {total > entries.length ? (
          <Link
            to="/privacy/history"
            className={cn(STANDALONE_LINK_CLASSES, "ml-auto font-normal text-sub")}
            data-testid="privacy-record-see-all"
          >
            {t("privacy.rail.recordSeeAll", { total })}
          </Link>
        ) : null}
      </p>
      {entries.length === 0 ? (
        <p className="m-0 mt-3 text-fg-faint text-sub" data-testid="privacy-record-empty">
          {t("privacy.rail.recordEmpty")} {t("privacy.rail.recordEmptyPromise")}
        </p>
      ) : (
        <div className="mt-1">
          <PrivacyLedgerList
            entries={entries}
            timeZone={timeZone}
            data-testid="privacy-record-latest"
          />
        </div>
      )}
    </div>
  );
}

export { RAIL_CARD_CLASSES, RAIL_HEADING_CLASSES };
