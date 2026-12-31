import type {
  DisclosurePolicy,
  DisclosureSubject,
  MaterialDisclosurePolicy,
  MaterialDisclosureSourceKind,
} from "@matchwire/schema";
import { type ChangeEvent, type FormEvent, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Form } from "react-router";
import { useSendingSelect } from "../../lib/use-sending-select";
import { MaterialPolicyHelp } from "../material-disclosure-controls";
import { MaterialVisual } from "../material-visual";
import { cn, FOCUS_RING, STANDALONE_LINK_CLASSES } from "../ui/cn";
import { Disclosure, DisclosureContent, DisclosureTrigger } from "../ui/disclosure";
import { Select } from "../ui/select";

/**
 * Automatic sharing: the standing per-subject rows — name, email (present
 * from day one — D-005), and phone number (only while a contact-use verified
 * number exists, D-014) — plus the per-material rows, present only while
 * materials exist. Every row is ONE shape (D-113): a label beside a native
 * select of the same four stages (closed → opens earliest), saved on change
 * through the page's fetcher rail with no confirmation (loosening the
 * default shares nothing at that instant — the confirmation grammar belongs
 * to the moment sharing actually happens), the `<noscript>` submit button as
 * the no-JS leg. The label column is a fixed 150px so the selects' left
 * edges line up whatever the label's length or locale; below `sm` the
 * control drops under its label. A material's name is the preview-only
 * toggle when a stored original exists (the shelf card's anatomy, closed by
 * default — the settings surface never shows a document unasked). A
 * material's name is never cut: it folds inside its own column, however long
 * (D-330) — inside the toggle the name wears `wrap-anywhere` (a button is as
 * wide as its content) and the toggle reads from the left; the plain name
 * wears nothing, its column has a width of its own. No row
 * carries a live value (D-028) or an open-count chip (reached companies are
 * ②'s job), and no policy change lands on the record (D-046).
 */

export interface MaterialPrivacyRowView {
  materialId: string;
  label: string;
  /** The material's source kind — the icon face when no thumbnail exists. */
  kind: MaterialDisclosureSourceKind;
  policy: MaterialDisclosurePolicy;
  openOrganizationCount: number;
  /** The open set by name — ②'s row composition reads it; this section shows none of it. */
  openOrganizations: { organizationId: string; organizationName: string }[];
  /** Presigned GET for a `ready` thumbnail; null = file-kind icon in the preview. */
  thumbnailUrl: string | null;
  /** A stored original is reachable — the name opens the preview and the download exists. */
  hasFile: boolean;
}

// Rows inside the section card (D-110): ②'s bordered-row grammar — a top
// rule, 12px above and below, the first row without a rule.
const LIST_CLASSES = "m-0 flex list-none flex-col p-0";
const ENTRY_CLASSES = "border-border-soft border-t first:border-t-0";
// One row head for every row kind (D-113): a fixed 150px label column and
// the control column, so the selects' left edges meet on one line whatever
// the label says; below `sm` the control sits under its label.
const POLICY_ROW_GRID = "grid grid-cols-1 items-center gap-x-3 gap-y-2 sm:grid-cols-policy-row";

/** The no-JS Change button beside a select (SSR only). */
const NOSCRIPT_APPLY_CLASSES = cn(
  "inline-flex cursor-pointer items-center rounded-full border border-border bg-surface px-3 py-1 text-body text-fg-muted",
  FOCUS_RING,
);

/** The stages, closed → opens earliest (the mock's reading order). */
const STAGE_ORDER = [
  "private",
  "on_interview_passed",
  "on_scheduling",
  "on_match",
] as const satisfies readonly DisclosurePolicy[];

/**
 * A stage select's change: the chosen stage shows at once and the form
 * submits on the page's fetcher rail — no confirmation stands between the
 * choice and the write.
 */
function submitStageChange(
  event: ChangeEvent<HTMLSelectElement>,
  setSelected: (stage: DisclosurePolicy) => void,
): void {
  const next = STAGE_ORDER.find((stage) => stage === event.currentTarget.value);
  if (next === undefined) return;
  setSelected(next);
  event.currentTarget.form?.requestSubmit();
}

/** The subject rows share one grammar (D-034's name-row grammar, subject-parametric). */
function DisclosurePolicyRow({
  subject,
  policy,
  busy,
  submitSave,
}: {
  subject: DisclosureSubject;
  policy: DisclosurePolicy;
  busy: boolean;
  submitSave: (event: FormEvent<HTMLFormElement>) => boolean;
}) {
  const { t } = useTranslation("settings");
  const { t: tp } = useTranslation("profile");
  const label =
    subject === "identity"
      ? t("privacy.nameLabel")
      : subject === "email"
        ? t("privacy.emailLabel")
        : t("privacy.phoneLabel");
  // Optimistic: the chosen stage shows at once; the router's default
  // revalidation reconciles to the server's fold (identical on success, the
  // standing truth on a refused save).
  const [selected, setSelected] = useState(policy);
  useEffect(() => setSelected(policy), [policy]);
  const { select, onSubmit } = useSendingSelect(busy, submitSave);
  return (
    <li className={ENTRY_CLASSES} data-testid={`privacy-${subject}-row`}>
      {subject === "email" ? (
        <p id="privacy-contact-timing" className="pt-3 text-fg-muted text-meta">
          {t("privacy.contactTiming")}
        </p>
      ) : null}
      <Form
        method="post"
        onSubmit={onSubmit}
        className={cn(POLICY_ROW_GRID, "py-3")}
        data-policy-row=""
      >
        <input type="hidden" name="_action" value="set-disclosure-policy" />
        <input type="hidden" name="subject" value={subject} />
        <span className="min-w-0 truncate font-semibold text-body text-fg">{label}</span>
        <div className="flex min-w-0 items-center gap-2">
          {/* Immediate, no confirmation: the change submits the form on the
              page's fetcher rail. The <noscript> button is the no-JS leg —
              SSR only; a scripting browser never instantiates it. */}
          <Select
            ref={select}
            name="policy"
            variant="compact"
            value={selected}
            disabled={busy}
            aria-label={t("privacy.policyLadderLabel", { subject: label })}
            aria-describedby={
              subject === "identity" ? "privacy-name-timing" : "privacy-contact-timing"
            }
            onChange={(event) => submitStageChange(event, setSelected)}
            data-testid={`privacy-${subject}-policy`}
          >
            {STAGE_ORDER.map((stage) => (
              <option key={stage} value={stage}>
                {t(`privacy.rail.stage.${stage}`)}
              </option>
            ))}
          </Select>
          <noscript>
            <button type="submit" className={NOSCRIPT_APPLY_CLASSES}>
              {tp("materials.policyApply")}
            </button>
          </noscript>
        </div>
      </Form>
      {subject === "identity" ? (
        <p id="privacy-name-timing" className="pb-3 text-fg-muted text-meta">
          {t("privacy.nameTiming")}
        </p>
      ) : null}
    </li>
  );
}

/**
 * Use the material name to toggle the preview from the keyboard. The visual opens the
 * original without adding a second tab stop. Keep the download link distinct.
 */
function MaterialPolicyRow({
  row,
  showHelp,
  busy,
  submitSave,
}: {
  row: MaterialPrivacyRowView;
  showHelp: boolean;
  busy: boolean;
  submitSave: (event: FormEvent<HTMLFormElement>) => boolean;
}) {
  const { t } = useTranslation("settings");
  const { t: tp } = useTranslation("profile");
  // Optimistic, like the subject rows: the chosen stage shows at once and
  // the router's revalidation reconciles to the server's fold.
  const [selected, setSelected] = useState<MaterialDisclosurePolicy>(row.policy);
  useEffect(() => setSelected(row.policy), [row.policy]);
  const { select, onSubmit } = useSendingSelect(busy, submitSave);
  const fileHref = `/profile/materials/${row.materialId}/file`;
  const name = row.hasFile ? (
    <DisclosureTrigger
      className="min-w-0 max-w-full text-left font-semibold text-body"
      data-testid={`privacy-material-preview-toggle-${row.materialId}`}
    >
      <span className="wrap-anywhere">{row.label}</span>
    </DisclosureTrigger>
  ) : (
    <span
      className="font-semibold text-body text-fg"
      data-testid={`privacy-material-name-${row.materialId}`}
    >
      {row.label}
    </span>
  );
  const control = (
    <Form method="post" onSubmit={onSubmit} className="flex min-w-0 items-center gap-2">
      <input type="hidden" name="_action" value="set-material-policy" />
      <input type="hidden" name="sourceId" value={row.materialId} />
      {/* Immediate, no confirmation: the change submits the form on the
          page's fetcher rail. The <noscript> button is the no-JS leg — SSR
          only; a scripting browser never instantiates it. */}
      <Select
        ref={select}
        name="policy"
        variant="compact"
        value={selected}
        disabled={busy}
        aria-label={t("privacy.policyLadderLabel", { subject: row.label })}
        aria-describedby="privacy-material-help"
        onChange={(event) => submitStageChange(event, setSelected)}
        data-testid={`privacy-material-policy-${row.materialId}`}
      >
        {STAGE_ORDER.map((stage) => (
          <option key={stage} value={stage}>
            {t(`privacy.rail.stage.${stage}`)}
          </option>
        ))}
      </Select>
      <noscript>
        <button type="submit" className={NOSCRIPT_APPLY_CLASSES}>
          {tp("materials.policyApply")}
        </button>
      </noscript>
    </Form>
  );
  const head = (
    <div className={POLICY_ROW_GRID}>
      {name}
      {control}
    </div>
  );
  const content = row.hasFile ? (
    <Disclosure className="flex flex-col gap-3">
      {head}
      <DisclosureContent data-testid={`privacy-material-preview-${row.materialId}`}>
        <div className="flex max-w-80 flex-col gap-2 text-meta">
          {/* Pointer-only open target (the shelf's posture): out of the tab
                order, named after the material because its visual is
                aria-hidden (axe `link-name`). */}
          <a
            href={fileHref}
            target="_blank"
            rel="noopener noreferrer"
            tabIndex={-1}
            aria-label={row.label}
            data-testid={`privacy-material-open-${row.materialId}`}
          >
            <MaterialVisual thumbnailUrl={row.thumbnailUrl} kind={row.kind} />
          </a>
          <a
            href={`${fileHref}?download=1`}
            className={cn(STANDALONE_LINK_CLASSES, "self-start text-meta")}
            aria-label={`${tp("materials.download")}: ${row.label}`}
            data-testid={`privacy-material-download-${row.materialId}`}
          >
            {tp("materials.download")}
          </a>
        </div>
      </DisclosureContent>
    </Disclosure>
  ) : (
    head
  );
  return (
    <li className={ENTRY_CLASSES} data-testid={`privacy-material-${row.materialId}`}>
      {showHelp ? (
        <div className="border-border-soft border-b py-3">
          <MaterialPolicyHelp id="privacy-material-help" />
        </div>
      ) : null}
      <div className="py-3" data-policy-row="">
        {content}
      </div>
    </li>
  );
}

export function MaterialsPrivacySection({
  rows,
  identityPolicy,
  emailPolicy,
  phonePolicy,
  phoneRowVisible,
  busy,
  submitSave,
}: {
  rows: MaterialPrivacyRowView[];
  identityPolicy: DisclosurePolicy;
  emailPolicy: DisclosurePolicy;
  phonePolicy: DisclosurePolicy;
  /** D-014: Hide the phone row unless a verified number can be shared as a contact. */
  phoneRowVisible: boolean;
  /** Whether the page's rail carries a send: every select is disabled meanwhile. */
  busy: boolean;
  submitSave: (event: FormEvent<HTMLFormElement>) => boolean;
}) {
  return (
    <ul className={LIST_CLASSES} data-testid="privacy-materials-rows">
      <DisclosurePolicyRow
        subject="identity"
        policy={identityPolicy}
        busy={busy}
        submitSave={submitSave}
      />
      <DisclosurePolicyRow
        subject="email"
        policy={emailPolicy}
        busy={busy}
        submitSave={submitSave}
      />
      {phoneRowVisible ? (
        <DisclosurePolicyRow
          subject="phone"
          policy={phonePolicy}
          busy={busy}
          submitSave={submitSave}
        />
      ) : null}
      {rows.map((row, index) => (
        <MaterialPolicyRow
          key={row.materialId}
          row={row}
          showHelp={index === 0}
          busy={busy}
          submitSave={submitSave}
        />
      ))}
    </ul>
  );
}
