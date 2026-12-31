import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Markdown } from "./markdown";
import { cn, FOCUS_RING } from "./ui/cn";
import { Textarea } from "./ui/input";
import { toast } from "./ui/toast";

/**
 * Markdown editor with write/preview tabs, deduplicated heading suggestions,
 * and syntax guidance. Surfaces share chrome and common copy while supplying
 * their own section vocabulary. It supports controlled state or an uncontrolled
 * named field submitted by the enclosing form.
 */

/**
 * The textarea's name comes from exactly one place: a visible
 * `<label htmlFor={id}>` (then no `aria-label` is set) or an `aria-label`.
 * The union makes a nameless editor a type error.
 */
type MdEditorNaming =
  | {
      /** Lands on the textarea so a visible `<label htmlFor>` can name it. */
      id: string;
      ariaLabel?: undefined;
    }
  | {
      /** The textarea's name when no visible label names it. */
      ariaLabel: string;
      id?: undefined;
    };

export type MdEditorProps = MdEditorNaming & {
  /** Field name submitted by the enclosing form; optional in controlled mode. */
  name?: string;
  defaultValue?: string;
  /**
   * Passing `value` and `onChange` makes parent state authoritative. Otherwise
   * `name` and `defaultValue` provide uncontrolled form behavior.
   */
  value?: string;
  onChange?: (next: string) => void;
  rows?: number;
  /** The error box the textarea describes itself with. */
  "aria-describedby"?: string;
  /** Surface-specific headings appended as `### {name}`. */
  sections?: readonly string[];
  /** Textarea ref used to restore focus after applying an edit. */
  textareaRef?: React.Ref<HTMLTextAreaElement>;
  /** Server refusal state for the controlled textarea. */
  invalid?: boolean;
  /**
   * Controls drawn at the right end of the tab row, outside the tablist so its
   * children stay tabs only; too wide for the row, they sit on a line of their
   * own above the tabs. Omitted, the markup is the tablist alone.
   */
  actions?: React.ReactNode;
};

const TAB_CLASSES = cn(
  "coarse-hit-target cursor-pointer rounded-t-input border-0 bg-transparent px-3 py-1.5 text-body",
  FOCUS_RING,
);

export function MdEditor({
  name,
  defaultValue,
  value: controlledValue,
  onChange,
  rows = 10,
  ariaLabel,
  id,
  "aria-describedby": describedBy,
  sections,
  textareaRef,
  invalid,
  actions,
}: MdEditorProps) {
  const { t } = useTranslation("common");
  const [innerValue, setInnerValue] = useState(defaultValue ?? "");
  const [preview, setPreview] = useState(false);
  const value = controlledValue ?? innerValue;
  const setValue = (next: string) => {
    onChange?.(next);
    if (controlledValue === undefined) setInnerValue(next);
  };

  function insertSection(sectionName: string): void {
    if (value.includes(`### ${sectionName}`)) {
      toast({ title: t("mdEditor.duplicateHeading", { name: sectionName }) });
      return;
    }
    const trimmed = value.replace(/\s+$/, "");
    setValue(`${trimmed}${trimmed === "" ? "" : "\n\n"}### ${sectionName}\n`);
    setPreview(false);
  }

  // `cond && <X />` hands over `false`; that is "no actions" too.
  const hasActions = actions !== undefined && actions !== null && actions !== false;
  const tablist = (
    <div
      role="tablist"
      aria-label={t("mdEditor.tablistLabel")}
      // With actions the rule belongs to the enclosing row, so it runs the
      // full width under both the tabs and the actions.
      className={hasActions ? "flex gap-1" : "flex gap-1 border-border border-b"}
    >
      <button
        type="button"
        role="tab"
        aria-selected={!preview}
        onClick={() => setPreview(false)}
        className={cn(
          TAB_CLASSES,
          preview
            ? "text-fg-muted hover:bg-ink-tint"
            : "-mb-px border-fg border-b-2 font-semibold text-fg",
        )}
      >
        {t("mdEditor.write")}
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={preview}
        onClick={() => setPreview(true)}
        className={cn(
          TAB_CLASSES,
          preview
            ? "-mb-px border-fg border-b-2 font-semibold text-fg"
            : "text-fg-muted hover:bg-ink-tint",
        )}
      >
        {t("mdEditor.preview")}
      </button>
    </div>
  );

  return (
    <div className="flex flex-col gap-2">
      {hasActions ? (
        // Where the tabs and the actions do not fit on one line the actions
        // move whole to a line above the tabs, at its right end: the reversed
        // wrap keeps the tabs on the rule at every width (D-326).
        <div className="flex flex-wrap-reverse items-stretch justify-between gap-2 border-border border-b">
          {tablist}
          <div className="ml-auto flex shrink-0 items-center">{actions}</div>
        </div>
      ) : (
        tablist
      )}
      <Textarea
        ref={textareaRef}
        name={name}
        value={value}
        onChange={(event) => setValue(event.target.value)}
        rows={rows}
        id={id}
        aria-label={id === undefined ? ariaLabel : undefined}
        aria-describedby={describedBy}
        invalid={invalid}
        hidden={preview}
        className="max-w-none font-mono text-sub"
        data-testid="md-editor-textarea"
      />
      {preview ? (
        <div
          className="rounded-input border border-border bg-surface p-4"
          data-testid="md-editor-preview"
        >
          <Markdown text={value} />
        </div>
      ) : null}
      {sections !== undefined && sections.length > 0 ? (
        <div className="flex flex-wrap gap-2">
          {sections.map((sectionName) => (
            <button
              key={sectionName}
              type="button"
              onClick={() => insertSection(sectionName)}
              data-testid="md-section-suggestion"
              className={cn(
                "coarse-hit-target cursor-pointer rounded-input border border-border border-dashed bg-transparent px-2.5 py-1 text-fg-muted text-meta hover:bg-ink-tint",
                FOCUS_RING,
              )}
            >
              {t("mdEditor.addSection", { name: sectionName })}
            </button>
          ))}
        </div>
      ) : null}
      <p className="m-0 text-fg-faint text-sub">{t("mdEditor.hint")}</p>
    </div>
  );
}
