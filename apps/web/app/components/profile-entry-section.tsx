import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ClaimTrustBadge } from "../verification.server";
import { returnToEntryFormDoor } from "./entry-form-door";
import { EntryAddButton, EntryBox, EntryVerbs } from "./entry-list-parts";
import { useEntryDeletion } from "./profile-entry-form";
import { useProfileDirtyState, useProfileScopesEditing } from "./profile-dirty-state";
import { Button } from "./ui/button";
import { Chip } from "./ui/chip";
import { ExplainChip } from "./ui/explain-chip";
import { VerificationBadge } from "./ui/verification-badge";

export const SECTION_CLASSES =
  "m-0 flex min-w-0 flex-col gap-3.5 rounded-card border border-border-soft bg-surface p-5 shadow-card";
export const SECTION_TITLE_CLASSES = "m-0 px-1 font-bold text-fg text-title";
export const SECTION_HEAD_CLASSES = "-mb-1.5 flex flex-wrap items-center gap-2";

/**
 * Section status distinguishes a pending import draft, confirmed content, and
 * an empty section. Text always accompanies color so status is not color-only.
 */
export function SectionStatusChip({
  hasDraft,
  confirmed,
  editingScopes = [],
  testId,
}: {
  hasDraft: boolean;
  confirmed: boolean;
  editingScopes?: readonly string[];
  testId: string;
}) {
  const { t } = useTranslation("profile");
  const editing = useProfileScopesEditing(editingScopes);
  if (editing) {
    return (
      <Chip tier={1} data-testid={`${testId}-status`}>
        {t("editor.status.editing")}
      </Chip>
    );
  }
  if (hasDraft) {
    return (
      <Chip tier={1} data-testid={`${testId}-status`}>
        {t("editor.status.draft")}
      </Chip>
    );
  }
  if (confirmed) {
    return (
      <Chip tier="confirmed" data-testid={`${testId}-status`}>
        {t("editor.status.confirmed")}
      </Chip>
    );
  }
  return (
    <Chip tier="quiet" data-testid={`${testId}-status`}>
      {t("editor.status.empty")}
    </Chip>
  );
}

/**
 * Where an entry came from, when it was not typed by the person. The chip is
 * a button: pressing it opens the one sentence that says what the word is
 * (`ExplainChip`, D-327).
 */
export function ProvenanceBadge({ provenance }: { provenance?: string }) {
  const { t } = useTranslation("profile");
  if (provenance === undefined || provenance === "provided") return null;
  return (
    <ExplainChip
      explanation={t("editor.provenanceTitle")}
      label={provenance}
      testId="provenance-badge"
    >
      <Chip tier={2}>{provenance}</Chip>
    </ExplainChip>
  );
}

export function EntryBadge({
  entry,
  badge,
  testId,
}: {
  entry: object;
  badge: ClaimTrustBadge | undefined;
  testId: string;
}) {
  if (badge !== undefined) return <VerificationBadge badge={badge} testId={testId} />;
  return <ProvenanceBadge provenance={(entry as { provenance?: string }).provenance} />;
}

function hasLocalEditor(editing: number | null, adding: boolean) {
  return editing !== null || adding;
}

/**
 * Entry-level section with inline editing, optimistic delete plus undo, and one
 * add form. Contract entries have no ID, so section and index form the identity;
 * the server-side snapshot protects deletion.
 */
export function EntryListSection<T extends object>({
  section,
  title,
  entries,
  testId,
  version,
  claimPathPrefix,
  verification,
  labelOf,
  renderDisplay,
  renderForm,
  initiallyAdding = false,
  statusChip,
  addLabel,
}: {
  section: string;
  title: string;
  entries: readonly T[];
  testId: string;
  version: number;
  claimPathPrefix?: string;
  verification?: Record<string, ClaimTrustBadge>;
  labelOf: (entry: T) => string;
  renderDisplay: (entry: T, index: number) => ReactNode;
  renderForm: (props: {
    initial?: T;
    index: number;
    onClose: () => void;
    sectionLength: number;
  }) => ReactNode;
  /** When revealed from the ghost button, open the empty form immediately. */
  initiallyAdding?: boolean;
  /** Optional section-header status chip. */
  statusChip?: ReactNode;
  addLabel?: string;
}) {
  const { t } = useTranslation("profile");
  const [editing, setEditing] = useState<number | null>(null);
  const [adding, setAdding] = useState(initiallyAdding);
  const deletion = useEntryDeletion(section, entries);
  const dirtyState = useProfileDirtyState();
  const formScope = `${section}-form`;
  const requestDelete = (args: {
    index: number;
    entry: object;
    label: string;
    version: number;
  }) => {
    const isUnsavedGuarded =
      hasLocalEditor(editing, adding) &&
      dirtyState !== null &&
      !dirtyState.confirmDiscard(formScope);
    if (isUnsavedGuarded) {
      return;
    }
    // The server addresses entries by index. Close the local editor before an
    // earlier row disappears so its draft can never be rebound to the entry
    // that shifts into the same index after revalidation.
    setEditing(null);
    setAdding(false);
    deletion.requestDelete(args);
  };

  return (
    // The id anchors the `/profile?focus=<sectionId>` deep link.
    <section className={SECTION_CLASSES} id={`section-${section}`} data-testid={testId}>
      <div className={SECTION_HEAD_CLASSES}>
        <h2 className={SECTION_TITLE_CLASSES}>{title}</h2>
        {statusChip}
      </div>
      {entries.map((entry, index) => {
        if (deletion.isHidden(index)) return null;
        if (editing === index) {
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: this surface addresses entries by position throughout (edit, delete, verification paths), so the index is the identity.
            <div key={index}>
              {renderForm({
                initial: entry,
                index,
                onClose: () => {
                  setEditing(null);
                  returnToEntryFormDoor([`${testId}-edit-${index}`]);
                },
                sectionLength: entries.length,
              })}
            </div>
          );
        }
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: same positional addressing as the editing branch above.
          <EntryBox key={index} data-testid={`${testId}-entry-${index}`}>
            {renderDisplay(entry, index)}
            <EntryVerbs>
              <EntryBadge
                entry={entry}
                badge={
                  claimPathPrefix === undefined
                    ? undefined
                    : verification?.[`${claimPathPrefix}/${index}`]
                }
                testId={`${testId}-trust-${index}`}
              />
              <Button
                size="sm"
                onClick={() => {
                  const isUnsavedGuarded =
                    hasLocalEditor(editing, adding) &&
                    dirtyState !== null &&
                    !dirtyState.confirmDiscard(formScope);
                  if (isUnsavedGuarded) return;
                  setAdding(false);
                  setEditing(index);
                }}
                data-testid={`${testId}-edit-${index}`}
              >
                {t("editor.entry.edit")}
              </Button>
              <Button
                size="sm"
                onClick={() => requestDelete({ index, entry, label: labelOf(entry), version })}
                data-testid={`${testId}-remove-${index}`}
              >
                {t("common:action.delete")}
              </Button>
            </EntryVerbs>
          </EntryBox>
        );
      })}
      {adding ? (
        renderForm({
          index: entries.length,
          onClose: () => {
            setAdding(false);
            returnToEntryFormDoor([`${testId}-add`]);
          },
          sectionLength: entries.length,
        })
      ) : (
        <EntryAddButton
          onClick={() => {
            const isUnsavedEditGuarded =
              editing !== null && dirtyState !== null && !dirtyState.confirmDiscard(formScope);
            if (isUnsavedEditGuarded) return;
            setEditing(null);
            setAdding(true);
          }}
          data-testid={`${testId}-add`}
        >
          {addLabel ?? t("editor.entry.addOpen")}
        </EntryAddButton>
      )}
    </section>
  );
}
