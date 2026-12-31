import { normalizeSkillTerm, type Skill } from "@matchwire/schema";
import { type ReactNode, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ClaimTrustBadge } from "../verification.server";
import { returnToEntryFormDoor, useEntryFormOpening } from "./entry-form-door";
import { IntentFailureBanner, useEntryDeletion, useProfileIntent } from "./profile-entry-form";
import { useProfileDirtyState } from "./profile-dirty-state";
import {
  EntryBadge,
  SECTION_CLASSES,
  SECTION_HEAD_CLASSES,
  SECTION_TITLE_CLASSES,
} from "./profile-entry-section";
import { parseSkillHits } from "./skill-term-hits";
import { Button } from "./ui/button";
import { ChipRemoveButton } from "./ui/chip";
import {
  CHIP_SEAT_CLASS,
  CHIP_SEAT_PROPS,
  useSeatKeys,
  watchChipRemovePressed,
} from "./ui/chip-remove-focus";
import { cn, FOCUS_RING } from "./ui/cn";
import { TermCombobox } from "./ui/term-combobox";

/**
 * Skills render as chips rather than entry rows. Adding goes through the
 * shared `TermCombobox`: picking a harvested suggestion, registering the
 * typed text as new, or pasting a comma/newline-separated list each persist
 * immediately through the existing `bulk-add-skills` action (one batch = one
 * version increment; the paste fast path stays one batch). Candidates and the
 * register row are suppressed for terms the person already holds under
 * `normalizeSkillTerm` — case/width respellings never duplicate. Proficiency
 * appears only in the edit form. Removal reuses the entry deletion and undo
 * flow. `skillSchema.proficiency` remains optional. Remove hides the chip at
 * once. Keyboard focus moves to the next chip or, at the end, the previous
 * chip. When no chips remain, focus returns to Add skills
 * (`chip-remove-focus.ts`).
 */

const SKILL_DELIMITER_PATTERN = /[、,\n]/;

/** Splits bulk input on Japanese or ASCII commas and newlines, removing blanks and duplicates. */
function splitSkillNames(raw: string, existing: readonly string[]): string[] {
  const seen = new Set(existing);
  const out: string[] = [];
  for (const token of raw.split(SKILL_DELIMITER_PATTERN)) {
    const name = token.trim();
    if (name === "" || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

/**
 * The add box's frame. It opens in place of Add skills without the entry
 * form's shell, so it takes the same opening itself: its field takes the
 * focus one beat after it appears.
 */
function BulkAddFrame({ children }: { children: ReactNode }) {
  const frameRef = useEntryFormOpening<HTMLDivElement>();
  return (
    <div
      ref={frameRef}
      className="flex flex-col gap-3 rounded-input border border-border-soft p-4"
      data-testid="skills-bulk"
      data-profile-dirty-scope="skills-bulk"
    >
      {children}
    </div>
  );
}

export function SkillsSection({
  entries,
  version,
  verification,
  statusChip,
  renderForm,
}: {
  entries: readonly Skill[];
  version: number;
  verification?: Record<string, ClaimTrustBadge>;
  /** Optional section-header status chip. */
  statusChip?: ReactNode;
  /** Edit form that exposes proficiency only during editing. */
  renderForm: (props: {
    initial: Skill;
    index: number;
    onClose: () => void;
    sectionLength: number;
  }) => ReactNode;
}) {
  const { t } = useTranslation("profile");
  const [editing, setEditing] = useState<number | null>(null);
  const [adding, setAdding] = useState(false);
  const deletion = useEntryDeletion("skills", entries);
  // Every pick/register/paste persists immediately; the add panel stays open
  // for the next term (closing is the explicit button).
  const bulk = useProfileIntent({ scope: "skills-bulk" });
  const dirtyState = useProfileDirtyState();
  // The door the last chip's focus goes to: the remove closes the add box, so
  // the door is on the page in the render that hides the chip.
  const addDoor = useRef<HTMLButtonElement>(null);
  // The list is addressed by position, each chip is keyed by a mark of its own: a chip
  // the focus landed on is the same element after the list is read again.
  const chipKeys = useSeatKeys(entries.map((entry) => entry.name));
  const requestDelete = (
    press: { currentTarget: HTMLElement; detail: number },
    args: { index: number; entry: object; label: string; version: number },
  ) => {
    if (
      (adding && dirtyState?.confirmDiscard("skills-bulk") === false) ||
      (editing !== null && dirtyState?.confirmDiscard("skills-form") === false)
    )
      return;
    // Closing positional editors before the mutation prevents a revalidation
    // from attaching their local state to the next skill in the list.
    watchChipRemovePressed(press, addDoor);
    setAdding(false);
    setEditing(null);
    deletion.requestDelete(args);
  };

  const existingKeys = new Set(entries.map((entry) => normalizeSkillTerm(entry.name)));

  const submitNames = (names: readonly string[]) => {
    if (names.length === 0 || bulk.busy) return;
    bulk.submit({
      _action: "bulk-add-skills",
      names: JSON.stringify(names),
      expectedVersion: String(version),
    });
  };

  /**
   * The paste/typed-delimiter fast path: split, then drop tokens the person
   * already holds under the normalized key (in-batch respellings collapse
   * too) — the same suppression the pick/register lanes get.
   */
  const splitForBulk = (raw: string): string[] | null => {
    if (!SKILL_DELIMITER_PATTERN.test(raw)) return null;
    const seen = new Set<string>();
    return splitSkillNames(
      raw,
      entries.map((entry) => entry.name),
    ).filter((name) => {
      const key = normalizeSkillTerm(name);
      if (existingKeys.has(key) || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  };

  return (
    <section className={SECTION_CLASSES} id="section-skills" data-testid="skills">
      <div className={SECTION_HEAD_CLASSES}>
        <h2 className={SECTION_TITLE_CLASSES}>{t("editor.section.skills")}</h2>
        {statusChip}
      </div>
      {entries.length > 0 ? (
        <ul className="m-0 flex list-none flex-wrap items-center gap-2 p-0">
          {entries.map((entry, index) => {
            if (deletion.isHidden(index)) return null;
            return (
              <li
                key={chipKeys[index]}
                {...CHIP_SEAT_PROPS}
                // The pill's face is its own (wire border, `text-fg`, the edit button
                // and the badge inside); its × is the chips' one `ChipRemoveButton`
                // × Remove (D-209, D-237), so the right padding is `Chip`'s `pr-1`.
                // The pill is a wrapping row of two: the name, and the badge with
                // the × as one group. Where the two do not fit one line the group
                // moves below the name whole, so neither yields its width to the
                // other; each folds only when it alone is longer than the row — the
                // name anywhere, the group between a plain badge's words, never
                // inside the × or a badge that opens an explanation (D-351).
                className={cn(
                  "inline-flex flex-wrap items-center gap-x-1.5 gap-y-2 rounded-full border border-wire bg-wire-tint py-0.5 pr-1 pl-2.5 font-medium text-fg text-meta",
                  CHIP_SEAT_CLASS,
                )}
                data-testid={`skills-entry-${index}`}
              >
                <button
                  type="button"
                  aria-label={t("editor.skills.editAria", { name: entry.name })}
                  className={cn(
                    "wrap-anywhere coarse-hit-target rounded-input hover:underline",
                    FOCUS_RING,
                  )}
                  onClick={() => {
                    if (
                      (adding &&
                        dirtyState !== null &&
                        !dirtyState.confirmDiscard("skills-bulk")) ||
                      (editing !== null &&
                        editing !== index &&
                        dirtyState !== null &&
                        !dirtyState.confirmDiscard("skills-form"))
                    ) {
                      return;
                    }
                    setAdding(false);
                    setEditing(index);
                  }}
                  data-testid={`skills-edit-${index}`}
                >
                  {entry.name}
                </button>
                <span className="inline-flex items-center gap-1.5">
                  <EntryBadge
                    entry={entry}
                    badge={verification?.[`/skills/${index}`]}
                    testId={`skills-trust-${index}`}
                  />
                  <ChipRemoveButton
                    aria-label={t("editor.skills.removeAria", { name: entry.name })}
                    onClick={(event) =>
                      requestDelete(event, { index, entry, label: entry.name, version })
                    }
                    data-testid={`skills-remove-${index}`}
                  />
                </span>
              </li>
            );
          })}
        </ul>
      ) : null}
      {editing !== null && entries[editing] !== undefined ? (
        // Keyed by the skill: another skill's name button opens that skill's
        // form anew, with its values and its own opening focus.
        <div key={editing}>
          {renderForm({
            initial: entries[editing],
            index: editing,
            onClose: () => {
              setEditing(null);
              returnToEntryFormDoor([`skills-edit-${editing}`]);
            },
            sectionLength: entries.length,
          })}
        </div>
      ) : null}
      {adding ? (
        <BulkAddFrame>
          <IntentFailureBanner failure={bulk.failure} testId="skills-bulk" />
          {/* Field-less on purpose: the listbox must not live inside a <label>. */}
          <div>
            <span className="mb-1 block text-fg-muted text-meta">
              {t("editor.skills.bulkLabel")}
            </span>
            <TermCombobox
              mode="multi"
              searchPath="/api/skills"
              parseHits={(data) =>
                parseSkillHits(data, (display) => existingKeys.has(normalizeSkillTerm(display)))
              }
              normalizeTerm={normalizeSkillTerm}
              onPick={(hit) => submitNames([hit.label])}
              createLabel={(name) => t("editor.skills.createOption", { name })}
              canCreate={(name) => !existingKeys.has(normalizeSkillTerm(name))}
              onCreate={(name) => submitNames([name])}
              splitBulkText={splitForBulk}
              onBulkAdd={submitNames}
              disabled={bulk.busy}
              placeholder={t("editor.skills.bulkPlaceholder")}
              ariaLabel={t("editor.skills.bulkLabel")}
              inputClassName="h-control"
              className="max-w-md"
              data-testid="skills-bulk"
            />
          </div>
          <div>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                dirtyState?.markSaved("skills-bulk");
                setAdding(false);
                returnToEntryFormDoor(["skills-add"]);
              }}
              data-testid="skills-bulk-close"
            >
              {t("common:ui.close")}
            </Button>
          </div>
        </BulkAddFrame>
      ) : (
        <div>
          <Button
            ref={addDoor}
            size="sm"
            onClick={() => {
              const isUnsavedGuarded =
                editing !== null &&
                dirtyState !== null &&
                !dirtyState.confirmDiscard("skills-form");
              if (isUnsavedGuarded) return;
              setEditing(null);
              setAdding(true);
            }}
            data-testid="skills-add"
          >
            {t("editor.add.skills")}
          </Button>
        </div>
      )}
    </section>
  );
}
