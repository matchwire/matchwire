import {
  EVALUATION_ASPECT_MAX_LENGTH,
  EVALUATION_ASPECT_OPTION_MAX_LENGTH,
  EVALUATION_ASPECT_OPTIONS_MAX,
  EVALUATION_ASPECT_OPTIONS_MIN,
  type EvaluationAspectStage,
  type EvaluationAspectType,
  type JobEvalAspect,
  normalizeForIdentity,
} from "@matchwire/schema";
import {
  type CSSProperties,
  type DragEvent,
  type KeyboardEvent,
  useEffect,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { useFetcher } from "react-router";
import { isTransportFailed, type TransportFailed } from "../lib/transport-failure";
import { entryFormFrame, returnToEntryFormDoor } from "./entry-form-door";
import { Button } from "./ui/button";
import { CHIP_SEAT_CLASS, CHIP_SEAT_PROPS, watchChipRemovePressed } from "./ui/chip-remove-focus";
import { cn } from "./ui/cn";
import { EmptyState } from "./ui/empty-state";
import { Field } from "./ui/field";
import { Spinner } from "./ui/icons";
import { Input } from "./ui/input";
import { inputMethodUsedKey } from "./ui/overlay-escape";
import { Select } from "./ui/select";
import { useSendAnnouncer } from "./ui/send-status";
import { Switch } from "./ui/switch";
import { toast, UNDO_TOAST_MS } from "./ui/toast";

/**
 * Keep the document and interview lists separate. Array positions identify aspects within
 * a lane, so save the complete ordered list after a move.
 */

/** What the route's action answers the fetchers with. */
type ActionResult =
  | { error: string }
  | { ok: true; intent: string; aspect?: string }
  | TransportFailed;

/**
 * The ⠿ handle's seat (D-210): the button itself holds the box — 24×24 under
 * a fine pointer (WCAG 2.5.8's floor, `size-6`), 44×44 under a coarse one
 * (`.coarse-hit-target`, D-064's one mechanism). The lone row's spacer wears
 * the same constant, so the left edge never moves when a second row arrives
 * (v15.11) under either pointer.
 */
const HANDLE_SEAT_CLASSES = "coarse-hit-target size-6 flex-none";

const HANDLE_CLASSES = cn(
  HANDLE_SEAT_CLASSES,
  "inline-flex cursor-grab touch-none self-start items-center justify-center border-0 bg-transparent p-0 text-fg-muted leading-none",
  "hover:text-fg focus-visible:outline-2 focus-visible:outline-wire focus-visible:outline-offset-1 active:cursor-grabbing disabled:cursor-default",
);

/**
 * The wrapper that shows a ⠿ only while its row is hovered or holds focus
 * (the mock's grammar); the one handle whose move is in flight is forced
 * visible, because a disabled handle has lost focus and the pointer that
 * dropped it rests on another row.
 */
const HANDLE_WRAP_CLASSES =
  "inline-flex self-start opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 motion-reduce:transition-none";

/**
 * Which send the part has in flight (§8, D-253 / D-255): every sending
 * function sets its key — one that did not would let the next send re-read
 * a stale key — and the key is read only while a fetcher is busy, so it
 * clears with the answer. `restore` has nothing to spin (its trigger lives
 * in the undo toast, which closes on press): the held hands are its face.
 */
type PressedHand = "add" | "update" | "remove" | "restore" | `move:${number}`;

/**
 * The same-width seat a lone row keeps so a second row never shifts the left
 * edge (v15.11). It sits at the row's top like the handle's wrapper does: in
 * the baseline-aligned aspect row a box with no baseline would otherwise hang
 * from the text line and push the row's content down.
 */
const HANDLE_SPACE = <span aria-hidden="true" className={cn(HANDLE_SEAT_CLASSES, "self-start")} />;

// The drop-position wire line, as a shadow so it never shifts layout (the
// mock's drag-over-above/below): the value rides the `--drop-line` var bridge
// into a `shadow-(--drop-line)` utility — a token-composed value, no new
// color (§3).
const DROP_ABOVE = "0 -2px 0 0 var(--color-wire)";
const DROP_BELOW = "0 2px 0 0 var(--color-wire)";

/**
 * HTML5 drag-and-drop over an index-addressed list (the mock's `dndRow`
 * grammar): the ⠿ handle starts the drag with its row as the drag image,
 * the row under the pointer shows a wire line above or below (drop
 * position), and the drop reports ONE (from, to) move to the owner. No
 * library — the repo's first DnD deliberately mirrors the mock's own
 * mechanics (dependency count stays zero).
 */
function useDragReorder(onMove: (from: number, to: number) => void) {
  const fromRef = useRef<number | null>(null);
  const [over, setOver] = useState<{ index: number; before: boolean } | null>(null);
  const handleProps = (index: number) => ({
    draggable: true,
    onDragStart: (event: DragEvent<HTMLElement>) => {
      fromRef.current = index;
      event.dataTransfer.effectAllowed = "move";
      const row = event.currentTarget.closest("[data-drag-row]");
      if (row instanceof HTMLElement) event.dataTransfer.setDragImage(row, 12, 12);
    },
    onDragEnd: () => {
      fromRef.current = null;
      setOver(null);
    },
  });
  const rowProps = (index: number) => ({
    "data-drag-row": "" as const,
    onDragOver: (event: DragEvent<HTMLElement>) => {
      if (fromRef.current === null) return;
      event.preventDefault();
      const rect = event.currentTarget.getBoundingClientRect();
      setOver({ index, before: event.clientY < rect.top + rect.height / 2 });
    },
    onDragLeave: () => {
      setOver((current) => (current?.index === index ? null : current));
    },
    onDrop: (event: DragEvent<HTMLElement>) => {
      const from = fromRef.current;
      if (from === null) return;
      event.preventDefault();
      const rect = event.currentTarget.getBoundingClientRect();
      const before = event.clientY < rect.top + rect.height / 2;
      let to = index + (before ? 0 : 1);
      if (from < to) to -= 1;
      fromRef.current = null;
      setOver(null);
      if (from !== to) onMove(from, to);
    },
  });
  // The `--drop-line` value for the row's literal style bridge (an absent var
  // leaves `shadow-(--drop-line)` computing to no shadow at all).
  const dropLine = (index: number): string | undefined =>
    over?.index === index ? (over.before ? DROP_ABOVE : DROP_BELOW) : undefined;
  return { handleProps, rowProps, dropLine };
}

/**
 * The standing sr-only `role="status"` region that reads each successful
 * reorder (D-210): the shared `useSendAnnouncer` (D-247) under this editor's
 * `-live` test id. Refusals stay on the error toast; only a landed move
 * speaks here.
 */
function useReorderAnnouncer(testId: string) {
  const { announce, region } = useSendAnnouncer(`${testId}-live`);
  return { announce, region };
}

/** The answer screen's type mark: ○ = pick one, □ = all that apply (aria-hidden — the marks speak visually, the row text reads on its own). */
function TypeMark({ type }: { type: EvaluationAspectType }) {
  if (type === "text") return null;
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-block size-3.5 flex-none border border-fg-faint bg-surface",
        type === "choice" ? "rounded-full" : "rounded-xs",
      )}
    />
  );
}

export interface AspectListEditorProps {
  stage: EvaluationAspectStage;
  aspects: readonly JobEvalAspect[];
  /** The lane's empty-state sentence (the mock's per-panel copy). */
  empty: string;
  /** The question input's example placeholder (per lane). */
  placeholder: string;
  "data-testid": string;
}

export function AspectListEditor({
  stage,
  aspects,
  empty,
  placeholder,
  "data-testid": testId,
}: AspectListEditorProps) {
  const { t } = useTranslation("jobs");
  const { t: tCommon } = useTranslation("common");
  const [editing, setEditing] = useState<number | "new" | null>(null);
  const editFetcher = useFetcher<ActionResult>();
  const moveFetcher = useFetcher<ActionResult>();
  const removeFetcher = useFetcher<ActionResult>();
  const restoreFetcher = useFetcher<ActionResult>();
  // The armed refs keep a stale fetcher result from re-firing toasts on
  // later revalidations (the detail-page idiom).
  const editArmed = useRef(false);
  const moveArmed = useRef(false);
  const removeArmed = useRef(false);
  const restoreArmed = useRef(false);
  // The removed aspect and its seat, held for the undo toast's restore.
  const lastRemoved = useRef<{ aspect: JobEvalAspect; index: number } | null>(null);
  // After a keyboard swap the moved row's handle takes focus back (the mock's
  // requestAnimationFrame refocus), so arrows can walk a row several seats.
  const pendingHandleFocus = useRef<number | null>(null);
  // The moved aspect and its destination, held until the move lands so the
  // live region can name them (a refusal drops them with the error toast).
  const pendingMove = useRef<{ label: string; to: number } | null>(null);
  const { announce, region: liveRegion } = useReorderAnnouncer(testId);
  const [pressedHand, setPressedHand] = useState<PressedHand | null>(null);
  const pending =
    editFetcher.state !== "idle" ||
    moveFetcher.state !== "idle" ||
    removeFetcher.state !== "idle" ||
    restoreFetcher.state !== "idle";
  const pressed = pending ? pressedHand : null;

  const aspectFields = (aspect: JobEvalAspect): FormData => {
    const form = new FormData();
    form.set("stage", stage);
    form.set("type", aspect.type);
    form.set("label", aspect.label);
    form.set("required", aspect.required ? "true" : "false");
    if (aspect.type !== "text") {
      for (const option of aspect.options) form.append("option", option);
    }
    return form;
  };

  const submitRestore = (aspect: JobEvalAspect, index: number) => {
    const form = aspectFields(aspect);
    form.set("intent", "evaluation-aspect-restore");
    form.set("index", String(index));
    restoreArmed.current = true;
    setPressedHand("restore");
    restoreFetcher.submit(form, { method: "post" });
  };

  // The card open now, for the hands that close it from an answer.
  const editingRef = useRef(editing);
  editingRef.current = editing;
  // Cancel, Escape and a successful save return focus to the row or the button that
  // opened the new question.
  const closeCard = () => {
    const open = editingRef.current;
    setEditing(null);
    if (open === null) return;
    returnToEntryFormDoor(open === "new" ? [`${testId}-add`] : [`${testId}-edit-${open}`]);
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: closeCard re-creates per render and reads the open card through a ref — the fetcher's state/data are the real signals.
  useEffect(() => {
    if (editFetcher.state !== "idle" || editFetcher.data === undefined || !editArmed.current)
      return;
    editArmed.current = false;
    const result = editFetcher.data;
    // Cut off before the verdict: the editor stays open with its text, and the
    // face's Banner says so (D-248) — no toast claims an add that never landed.
    if (isTransportFailed(result)) return;
    if ("error" in result) {
      toast({ title: result.error, variant: "error" });
      return;
    }
    closeCard();
    toast({
      title:
        result.intent === "evaluation-aspect-add"
          ? t("settingsTab.evalForm.added", { aspect: result.aspect })
          : t("settingsTab.evalForm.updated", { aspect: result.aspect }),
      variant: "success",
    });
  }, [editFetcher.state, editFetcher.data, t]);

  useEffect(() => {
    if (moveFetcher.state !== "idle" || moveFetcher.data === undefined || !moveArmed.current)
      return;
    moveArmed.current = false;
    const moved = pendingMove.current;
    pendingMove.current = null;
    if (isTransportFailed(moveFetcher.data)) return;
    if ("error" in moveFetcher.data) {
      toast({ title: moveFetcher.data.error, variant: "error" });
      return;
    }
    if (moved !== null)
      announce(t("settingsTab.evalForm.moved", { aspect: moved.label, n: moved.to + 1 }));
  }, [moveFetcher.state, moveFetcher.data, t, announce]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: submitRestore re-creates per render but only closes over the stable fetcher submit — the fetcher's state/data are the real signals.
  useEffect(() => {
    if (removeFetcher.state !== "idle" || removeFetcher.data === undefined || !removeArmed.current)
      return;
    removeArmed.current = false;
    const result = removeFetcher.data;
    if (isTransportFailed(result)) return;
    if ("error" in result) {
      toast({ title: result.error, variant: "error" });
      return;
    }
    const removed = lastRemoved.current;
    if (removed === null) return;
    // Close only after the server accepts the deletion. On rejection or interruption,
    // the reviewer can retry Delete (D-248). The original row is gone on success, so
    // focus the button for adding a question.
    setEditing(null);
    returnToEntryFormDoor([`${testId}-add`]);
    toast({
      title: t("settingsTab.evalForm.deleted", { aspect: removed.aspect.label }),
      durationMs: UNDO_TOAST_MS,
      action: {
        label: tCommon("action.undo"),
        onClick: () => submitRestore(removed.aspect, removed.index),
      },
    });
  }, [removeFetcher.state, removeFetcher.data, t, tCommon]);

  useEffect(() => {
    if (
      restoreFetcher.state !== "idle" ||
      restoreFetcher.data === undefined ||
      !restoreArmed.current
    )
      return;
    restoreArmed.current = false;
    // Success is silent — the row reappearing is the confirmation (the mock's
    // undo). A refusal (the seat filled meanwhile) speaks the shared sentence.
    if ("error" in restoreFetcher.data)
      toast({ title: restoreFetcher.data.error, variant: "error" });
  }, [restoreFetcher.state, restoreFetcher.data]);

  // One send in flight at a time: a second submit while the first is still
  // travelling would drop the first result and let a stale index and label
  // reach the server and the live region. A dropped move leaves the pressed
  // hand as it was.
  const submitMove = (from: number, to: number) => {
    if (pending) return;
    if (from === to || to < 0 || to >= aspects.length) return;
    const moving = aspects[from];
    pendingMove.current = moving === undefined ? null : { label: moving.label, to };
    moveArmed.current = true;
    setPressedHand(`move:${from}`);
    moveFetcher.submit(
      { intent: "evaluation-aspect-move", stage, from: String(from), to: String(to) },
      { method: "post" },
    );
  };

  const dnd = useDragReorder(submitMove);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the aspects array IS the signal that the reorder's revalidation landed
  useEffect(() => {
    const index = pendingHandleFocus.current;
    if (index === null) return;
    pendingHandleFocus.current = null;
    document.querySelector<HTMLElement>(`[data-testid="${testId}-handle-${index}"]`)?.focus();
  }, [aspects]);

  const handleKeydown = (index: number) => (event: KeyboardEvent<HTMLElement>) => {
    const delta = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
    if (delta === 0) return;
    const to = index + delta;
    if (to < 0 || to >= aspects.length) return;
    event.preventDefault();
    if (pending) return;
    pendingHandleFocus.current = to;
    submitMove(index, to);
  };

  const submitSave = (draft: JobEvalAspect, index: number | "new") => {
    const form = aspectFields(draft);
    if (index === "new") {
      form.set("intent", "evaluation-aspect-add");
      setPressedHand("add");
    } else {
      form.set("intent", "evaluation-aspect-update");
      form.set("index", String(index));
      setPressedHand("update");
    }
    editArmed.current = true;
    editFetcher.submit(form, { method: "post" });
  };

  // Keep the editor open and show progress on Delete until the response arrives.
  const submitRemove = (index: number) => {
    const aspect = aspects[index];
    if (aspect === undefined) return;
    lastRemoved.current = { aspect, index };
    removeArmed.current = true;
    setPressedHand("remove");
    removeFetcher.submit(
      { intent: "evaluation-aspect-remove", stage, index: String(index), label: aspect.label },
      { method: "post" },
    );
  };

  const sending =
    pressed === "add" || pressed === "update" ? "save" : pressed === "remove" ? "remove" : null;

  const addButton = (
    <Button
      type="button"
      variant="outline"
      disabled={pending}
      onClick={() => setEditing("new")}
      data-testid={`${testId}-add`}
    >
      {t("settingsTab.evalForm.addAspect")}
    </Button>
  );

  return (
    <div data-testid={testId}>
      {aspects.length === 0 && editing === null ? (
        <EmptyState
          frame={false}
          title={empty}
          action={addButton}
          data-testid={`${testId}-empty`}
        />
      ) : null}
      {aspects.map((aspect, index) =>
        editing === index ? (
          <AspectEditorCard
            key={`edit-${aspect.label}`}
            aspects={aspects}
            aspect={aspect}
            index={index}
            placeholder={placeholder}
            pending={pending}
            sending={sending}
            testId={testId}
            onSave={submitSave}
            onRemove={submitRemove}
            onClose={closeCard}
          />
        ) : (
          // The row is a plain div: the ⠿ handle and the edit button are
          // SIBLINGS inside it, never one interactive element inside another
          // (axe nested-interactive). The edit button wraps the miniature —
          // label, legend, options — so the row's whole content is the edit
          // entrance the mock asks for, and Enter/Space/click are the
          // button's own.
          <div
            key={aspect.label}
            className="group mb-1 flex w-full flex-wrap items-baseline gap-2.5 rounded-input border border-transparent px-3 py-2.5 shadow-(--drop-line) hover:bg-ink-tint"
            style={{ "--drop-line": dnd.dropLine(index) } as CSSProperties}
            data-testid={`${testId}-row`}
            {...dnd.rowProps(index)}
          >
            {aspects.length >= 2 ? (
              // The moved row's handle wears the in-flight face inside its
              // own seat: the glyph gives way to a Spinner, the seat's box
              // and accessible name stay (D-255).
              <span
                className={cn(HANDLE_WRAP_CLASSES, pressed === `move:${index}` && "opacity-100")}
              >
                <button
                  type="button"
                  className={HANDLE_CLASSES}
                  aria-label={t("settingsTab.evalForm.reorderAspect", { aspect: aspect.label })}
                  aria-busy={pressed === `move:${index}` ? "true" : undefined}
                  disabled={pending}
                  data-drag-handle=""
                  data-testid={`${testId}-handle-${index}`}
                  onKeyDown={handleKeydown(index)}
                  {...dnd.handleProps(index)}
                  draggable={pending ? undefined : true}
                >
                  {pressed === `move:${index}` ? <Spinner /> : "⠿"}
                </button>
              </span>
            ) : (
              HANDLE_SPACE
            )}
            <button
              type="button"
              aria-label={t("settingsTab.evalForm.rowEdit", { aspect: aspect.label })}
              className={cn(
                "min-w-48 flex-1 cursor-pointer border-0 bg-transparent p-0 text-left",
                "focus-visible:outline-2 focus-visible:outline-wire focus-visible:outline-offset-2",
                "disabled:cursor-default",
              )}
              disabled={pending}
              data-testid={`${testId}-edit-${index}`}
              onClick={() => setEditing(index)}
            >
              <span className="flex items-baseline gap-1.5 font-semibold text-body text-fg">
                <span className="wrap-anywhere" data-testid={`${testId}-label-${index}`}>
                  {aspect.label}
                </span>
                {aspect.required ? (
                  <span className="font-normal text-fg-muted text-legend">
                    {tCommon("ui.required")}
                  </span>
                ) : null}
              </span>
              {aspect.type === "text" ? (
                // The answer textarea's miniature holds a two-line height (the mock's 2.6em box).
                <span className="mt-1.5 block min-h-8 max-w-md rounded-input border border-border-soft px-2.5 py-1 text-fg-muted text-sub">
                  {t("settingsTab.evalForm.freeText")}
                </span>
              ) : (
                aspect.options.map((option) => (
                  <span
                    key={option}
                    className="mt-1.5 flex items-center gap-2 text-fg-muted text-meta"
                  >
                    <TypeMark type={aspect.type} />
                    <span className="wrap-anywhere" data-testid={`${testId}-option`}>
                      {option}
                    </span>
                  </span>
                ))
              )}
            </button>
          </div>
        ),
      )}
      {editing === "new" ? (
        <AspectEditorCard
          key="new"
          aspects={aspects}
          aspect={null}
          index="new"
          placeholder={placeholder}
          pending={pending}
          sending={sending}
          testId={testId}
          onSave={submitSave}
          onRemove={submitRemove}
          onClose={closeCard}
        />
      ) : editing === null && aspects.length > 0 ? (
        <div className="mt-2.5">{addButton}</div>
      ) : null}
      {liveRegion}
    </div>
  );
}

/** A draft option row: `id` is the row's own mark for its key, `text` what saves. */
interface DraftOption {
  id: number;
  text: string;
}

/**
 * Adding (`aspect: null`) and editing use the same card. Option changes stay local
 * until saved. Switching to `text` hides the options and preserves them. Escape closes
 * the card outside IME composition.
 */
function AspectEditorCard({
  aspects,
  aspect,
  index,
  placeholder,
  pending,
  sending,
  testId,
  onSave,
  onRemove,
  onClose,
}: {
  aspects: readonly JobEvalAspect[];
  aspect: JobEvalAspect | null;
  index: number | "new";
  placeholder: string;
  /** A send of the part is in flight: every hand and field of the card is held. */
  pending: boolean;
  /** Which of the card's two sending hands is the one in flight (it spins). */
  sending: "save" | "remove" | null;
  testId: string;
  onSave: (draft: JobEvalAspect, index: number | "new") => void;
  onRemove: (index: number) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation("jobs");
  const { t: tCommon } = useTranslation("common");
  const [question, setQuestion] = useState(aspect?.label ?? "");
  const [type, setType] = useState<EvaluationAspectType>(aspect?.type ?? "choice");
  const [required, setRequired] = useState(aspect?.required ?? false);
  // Each draft row keeps a mark of its own for its key, so a removed row takes
  // its DOM (and the focus inside it) with it, and a moved row carries its ⠿:
  // React's commit puts the focus back on a focused node it moved, so the
  // next arrow moves the same option on. The mark never saves.
  const nextOptionId = useRef(0);
  const [options, setOptions] = useState<DraftOption[]>(() =>
    (aspect !== null && aspect.type !== "text" ? aspect.options : []).map((text) => ({
      id: nextOptionId.current++,
      text,
    })),
  );
  const [optionDraft, setOptionDraft] = useState("");
  const optionAddField = useRef<HTMLInputElement>(null);

  const { announce, region: liveRegion } = useReorderAnnouncer(`${testId}-card`);

  // One draft-local move for the drop and the arrow keys alike: the list
  // reorders synchronously and the card's live region names the value as
  // typed (trimmed; an empty draft reads as an empty string — the draft's own edge).
  const moveOption = (from: number, to: number) => {
    const moving = options[from]?.text;
    if (moving === undefined) return;
    setOptions((current) => {
      const next = [...current];
      const [moved] = next.splice(from, 1);
      if (moved !== undefined) next.splice(to, 0, moved);
      return next;
    });
    announce(t("settingsTab.evalForm.optionMoved", { option: moving.trim(), n: to + 1 }));
  };

  const optionDnd = useDragReorder(moveOption);

  const commitOptionDraft = () => {
    const name = optionDraft.trim();
    if (name === "") return;
    // Duplicate = same `normalizeForIdentity` key (case, width, and
    // whitespace respellings are one option); the stored spellings stay.
    const key = normalizeForIdentity(name);
    if (options.some((option) => normalizeForIdentity(option.text) === key)) {
      toast({
        title: t("settingsTab.evalForm.optionDuplicate", { option: name }),
        variant: "error",
      });
      return;
    }
    if (options.length >= EVALUATION_ASPECT_OPTIONS_MAX) {
      toast({ title: t("settingsTab.evalForm.optionsMax"), variant: "error" });
      return;
    }
    setOptions((current) => [...current, { id: nextOptionId.current++, text: name }]);
    setOptionDraft("");
  };

  const save = () => {
    const name = question.trim();
    // The client anticipates the server's refusals with the SAME sentences —
    // the server (the route's action + the choke) stays the authority. The
    // duplicate check compares `normalizeForIdentity` keys, deliberately
    // stricter than the schema's raw-equality floor (tightening the stored
    // contract would strand saved forms that already hold fold duplicates);
    // a save keeping its own pre-edit key passes, so those rows stay
    // editable.
    if (name === "") {
      toast({ title: t("settingsTab.evalForm.questionRequired"), variant: "error" });
      return;
    }
    const key = normalizeForIdentity(name);
    if (
      (aspect === null || normalizeForIdentity(aspect.label) !== key) &&
      aspects.some((other, at) => at !== index && normalizeForIdentity(other.label) === key)
    ) {
      toast({ title: t("settingsTab.evalForm.duplicate", { aspect: name }), variant: "error" });
      return;
    }
    const values = options.map((option) => option.text.trim()).filter((option) => option !== "");
    if (type !== "text" && values.length < EVALUATION_ASPECT_OPTIONS_MIN) {
      toast({ title: t("settingsTab.evalForm.optionsMin"), variant: "error" });
      return;
    }
    // A text aspect carries no options KEY (the contract's strict arm) —
    // the draft keeps them so a mis-switch loses nothing until save.
    const draft: JobEvalAspect =
      type === "text"
        ? { type, label: name, required }
        : { type, label: name, required, options: values };
    onSave(draft, index);
  };

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: the keydown only catches Escape bubbling from the card's own controls (the mock's card-level Esc) — the card itself is never a tab stop.
    <div
      ref={entryFormFrame}
      className="my-2 rounded-card border border-wire bg-surface p-4"
      data-testid={`${testId}-card`}
      onKeyDown={(event) => {
        // An Escape the input method used — the second keydown of the same
        // press included — cancels the composition, not the card (D-430).
        if (event.key === "Escape" && !inputMethodUsedKey(event.nativeEvent)) {
          event.stopPropagation();
          // Escape follows Cancel. Both wait for the request to finish.
          if (!pending) onClose();
        }
      }}
    >
      <div
        className="grid grid-cols-1 gap-3 sm:grid-cols-(--aspect-card-cols)"
        style={{ "--aspect-card-cols": "minmax(0,1fr) minmax(11em,max-content)" } as CSSProperties}
      >
        <Field label={t("settingsTab.evalForm.questionLabel")} className="m-0">
          <Input
            value={question}
            onChange={(event) => setQuestion(event.currentTarget.value)}
            placeholder={placeholder}
            maxLength={EVALUATION_ASPECT_MAX_LENGTH}
            disabled={pending}
            data-testid={`${testId}-question`}
          />
        </Field>
        <Field label={t("settingsTab.evalForm.typeLabel")} className="m-0">
          <Select
            value={type}
            onChange={(event) => setType(event.currentTarget.value as EvaluationAspectType)}
            disabled={pending}
            data-testid={`${testId}-type`}
          >
            <option value="choice">{t("settingsTab.evalForm.typeChoice")}</option>
            <option value="multi">{t("settingsTab.evalForm.typeMulti")}</option>
            <option value="text">{t("settingsTab.evalForm.typeText")}</option>
          </Select>
        </Field>
      </div>
      {type !== "text" ? (
        <div className="mt-3" data-testid={`${testId}-options`}>
          {options.map((option, at) => (
            // The row is the seat a removed neighbour's focus lands on (the
            // chip's part, D-422): a named group, no control, no ring.
            // biome-ignore lint/a11y/useSemanticElements: a <fieldset> would bring its own box and a legend slot to a flex row; the seat uses the role="group" + aria-label contract (the rewrite-parts precedent).
            <div
              key={option.id}
              role="group"
              aria-label={t("settingsTab.evalForm.optionLabel", { n: at + 1 })}
              {...CHIP_SEAT_PROPS}
              className={cn(
                "group/opt mb-1.5 flex items-center gap-2 shadow-(--drop-line)",
                CHIP_SEAT_CLASS,
              )}
              style={{ "--drop-line": optionDnd.dropLine(at) } as CSSProperties}
              data-testid={`${testId}-option-row`}
              {...optionDnd.rowProps(at)}
            >
              {options.length >= 2 ? (
                <span className="inline-flex opacity-0 transition-opacity group-focus-within/opt:opacity-100 group-hover/opt:opacity-100 motion-reduce:transition-none">
                  <button
                    type="button"
                    className={HANDLE_CLASSES}
                    aria-label={t("settingsTab.evalForm.reorderOption", { n: at + 1 })}
                    disabled={pending}
                    data-drag-handle=""
                    onKeyDown={(event) => {
                      const delta =
                        event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
                      if (delta === 0) return;
                      const to = at + delta;
                      if (to < 0 || to >= options.length) return;
                      event.preventDefault();
                      moveOption(at, to);
                    }}
                    {...optionDnd.handleProps(at)}
                    draggable={pending ? undefined : true}
                  >
                    ⠿
                  </button>
                </span>
              ) : (
                HANDLE_SPACE
              )}
              <TypeMark type={type} />
              <Input
                value={option.text}
                aria-label={t("settingsTab.evalForm.optionLabel", { n: at + 1 })}
                maxLength={EVALUATION_ASPECT_OPTION_MAX_LENGTH}
                className="min-w-32 flex-1"
                disabled={pending}
                data-testid={`${testId}-option-${at}`}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  setOptions((current) =>
                    current.map((kept) =>
                      kept.id === option.id ? { ...kept, text: value } : kept,
                    ),
                  );
                }}
              />
              <span className="inline-flex opacity-0 transition-opacity group-focus-within/opt:opacity-100 group-hover/opt:opacity-100 motion-reduce:transition-none">
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  aria-label={t("settingsTab.evalForm.optionRemove", { n: at + 1 })}
                  disabled={pending}
                  data-testid={`${testId}-option-remove-${at}`}
                  onClick={(event) => {
                    watchChipRemovePressed(event, optionAddField);
                    setOptions((current) => current.filter((kept) => kept.id !== option.id));
                  }}
                >
                  {t("settingsTab.evalForm.optionDelete")}
                </Button>
              </span>
            </div>
          ))}
          {/* The add row: type to append — Enter (IME excepted) or blur commits. */}
          <div className="mb-1.5 flex items-center gap-2">
            {HANDLE_SPACE}
            <TypeMark type={type} />
            <Input
              ref={optionAddField}
              value={optionDraft}
              aria-label={t("settingsTab.evalForm.optionAdd")}
              placeholder={
                options.length === 0
                  ? t("settingsTab.evalForm.optionAddFirst")
                  : t("settingsTab.evalForm.optionAdd")
              }
              maxLength={EVALUATION_ASPECT_OPTION_MAX_LENGTH}
              className="min-w-32 flex-1"
              disabled={pending}
              data-testid={`${testId}-option-add`}
              onChange={(event) => setOptionDraft(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  commitOptionDraft();
                }
              }}
              onBlur={commitOptionDraft}
            />
          </div>
        </div>
      ) : null}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="solid"
          disabled={pending}
          busy={sending === "save"}
          onClick={save}
          data-testid={`${testId}-save`}
        >
          {t("settingsTab.evalForm.save")}
        </Button>
        <Button
          type="button"
          variant="outline"
          disabled={pending}
          onClick={onClose}
          data-testid={`${testId}-cancel`}
        >
          {t("settingsTab.evalForm.cancel")}
        </Button>
        <span className="ml-auto inline-flex items-center gap-4">
          {/* The required Switch speaks the shared legend's word (Design notes ①). */}
          <span className="inline-flex items-center gap-2 text-fg-muted text-meta">
            <span>{tCommon("ui.required")}</span>
            <Switch
              checked={required}
              aria-label={tCommon("ui.required")}
              disabled={pending}
              onClick={() => setRequired((current) => !current)}
              data-testid={`${testId}-required`}
            />
          </span>
          {index !== "new" ? (
            <Button
              type="button"
              variant="ghost"
              disabled={pending}
              busy={sending === "remove"}
              onClick={() => onRemove(index)}
              data-testid={`${testId}-delete`}
            >
              {t("settingsTab.evalForm.deleteAspect")}
            </Button>
          ) : null}
        </span>
      </div>
      {liveRegion}
    </div>
  );
}
