import {
  type ImportConnectorProvider,
  type ImportSourceErrorCode,
  type ImportSourceStage,
  type ImportSourceStatus,
  pastedTextLabel,
  RETRYABLE_IMPORT_ERROR_CODES,
} from "@matchwire/schema";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, useFetcher } from "react-router";
import {
  admitImportFiles,
  admitImportSlots,
  appendImportFiles,
  IMPORT_SOURCES_MAX_PER_REQUEST,
  type ImportSeat,
  type ImportStagingRefusal,
  importFileAccept,
  importSeatFormats,
} from "../lib/import-documents";
import { isImeCommitEnter } from "./search/ime-guard";
import { staffSettingsHref } from "./settings-params";
import { useAnswerInPlace } from "./ui/answer-in-place-focus";
import { LIST_FRAME_PROPS, watchAnswerPressed } from "./ui/answer-leave-focus";
import { Banner } from "./ui/banner";
import { Button } from "./ui/button";
import { Chip } from "./ui/chip";
import { cn, FOCUS_RING, HELD_FACE, STANDALONE_LINK_CLASSES } from "./ui/cn";
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog";
import { DROPZONE_CLASSES } from "./ui/dropzone";
import { Disclosure, DisclosureContent, DisclosureTrigger } from "./ui/disclosure";
import { Field } from "./ui/field";
import { useHeldPress } from "./ui/held-press";
import { Spinner } from "./ui/icons";
import { Input, Textarea } from "./ui/input";
import { useKeptHand } from "./ui/kept-hand";
import { dropThePressRepeatsOn } from "./ui/press-repeats";
import { useRereadAfterRefusal } from "../lib/import-poll";
import { useSendFailedInPlace } from "../lib/use-send-failed";
import { SendFailedBanner } from "./ui/send-failed-banner";

/**
 * Workspace import tray that registers files and URLs in one batch, then grows
 * drafts asynchronously. Below `lg`, a summary toggles the drawer; larger
 * viewports keep it open. Registration returns immediately; a page that
 * re-reads while queued or processing sources exist does so itself
 * (`lib/import-poll.ts`).
 *
 * Both realms share the card and `import` copy. Each surface supplies its action,
 * accepted file kinds, and specific wording. Defaults represent the candidate
 * tray. URLs are always offered, and the file seat wherever it would take
 * something (`importFileAccept`); the pasted-text lane is opt-in
 * (`allowPaste` — every registration surface passes it, but the flag stays so
 * markup-only renders and future read-only faces keep the lane out by default).
 */

/** The row slice the rail renders — both realms' tray views satisfy it. */
export interface ImportRailSourceView {
  id: string;
  label: string;
  status: ImportSourceStatus;
  /** Worker stage while `processing`; null falls back to the generic processing label. */
  stage: ImportSourceStage | null;
  error: ImportSourceErrorCode | null;
  /** Draft entries grown from this source (0 until drafted). */
  draftCount: number;
  /** Draft entries already applied or excluded during review. */
  resolvedCount: number;
}

type RegisterResult = { ok: true; registered: number } | { error: string };

/**
 * One provider's lane state — token-free, assembled by the loaders
 * (env-unset providers never reach this array, so an empty array hides the
 * whole lane, the `allowPaste` gate posture).
 */
export interface ConnectorLaneView {
  provider: ImportConnectorProvider;
  /** A live connection exists (an invalid one reads as NOT connected). */
  connected: boolean;
  /** The connection exists but its authorization died — reconnect on the settings modal's connections tab. */
  invalid: boolean;
}

/** One staged pick: the provider's file/page id + its display label at pick time. */
export interface ConnectorPick {
  provider: ImportConnectorProvider;
  ref: string;
  label: string;
}

/** Fold duplicate picks — one (provider, ref) stages once; the first pick's label stays. */
export function mergeConnectorPicks(
  current: ConnectorPick[],
  added: ConnectorPick[],
): ConnectorPick[] {
  const merged = [...current];
  for (const pick of added) {
    if (!merged.some((entry) => entry.provider === pick.provider && entry.ref === pick.ref)) {
      merged.push(pick);
    }
  }
  return merged;
}

type ConnectorSearchResponse =
  | { ok: true; results: Array<{ ref: string; label: string }> }
  | { error: string };

/**
 * The in-app picker (ADR-0148 — no provider script is ever loaded): search
 * the connected corpus, multi-select from the top hits, and hand the picks
 * to the rail's staging. Search posts to the surface's own action
 * (`_action=connector-search`) and results are never persisted.
 */
function ConnectorPickerDialog({
  provider,
  action,
  onClose,
  onAdd,
}: {
  provider: ImportConnectorProvider;
  action: string;
  onClose: () => void;
  onAdd: (picks: ConnectorPick[]) => void;
}) {
  const { t } = useTranslation("import");
  const search = useFetcher<ConnectorSearchResponse>();
  // The search dialog covers the page's Banner, so a cut-off search says so
  // inside it; the search button is the retry (D-248).
  const searchFailed = useSendFailedInPlace(search.state === "idle" ? search.data : undefined);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<Record<string, ConnectorPick>>({});
  const providerName = t(`connector.provider.${provider}`);
  const results = search.data !== undefined && "ok" in search.data ? search.data.results : null;
  const runSearch = () => {
    const value = query.trim();
    if (value === "" || search.state !== "idle") return;
    search.submit(
      { _action: "connector-search", provider, query: value },
      { method: "post", action },
    );
  };
  const toggle = (result: { ref: string; label: string }) => {
    setSelected((current) => {
      const next = { ...current };
      if (next[result.ref] !== undefined) delete next[result.ref];
      else next[result.ref] = { provider, ref: result.ref, label: result.label };
      return next;
    });
  };
  const selectedCount = Object.keys(selected).length;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent aria-describedby={undefined}>
        <DialogTitle>{t("connector.pickerTitle", { provider: providerName })}</DialogTitle>
        <div className="mt-3 flex items-end gap-2">
          <Field label={t("connector.searchLabel")} className="min-w-0 grow">
            <Input
              variant="compact"
              value={query}
              placeholder={t("connector.searchPlaceholder")}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  runSearch();
                }
              }}
              data-testid="connector-search-input"
            />
          </Field>
          <Button
            variant="outline"
            size="control-compact"
            onClick={runSearch}
            busy={search.state !== "idle"}
            disabled={query.trim() === "" || search.state !== "idle"}
            data-testid="connector-search-run"
          >
            {t("connector.searchRun")}
          </Button>
        </div>
        {search.data !== undefined && "error" in search.data ? (
          <Banner variant="error" className="mt-3" data-testid="connector-search-error">
            {search.data.error}
          </Banner>
        ) : null}
        {searchFailed ? <SendFailedBanner failed={search.data} className="mt-3" /> : null}
        {results !== null ? (
          results.length === 0 ? (
            <p className="m-0 mt-3 text-fg-muted text-sub" data-testid="connector-search-empty">
              {t("connector.searchEmpty")}
            </p>
          ) : (
            <ul
              className="m-0 mt-3 flex max-h-80 list-none flex-col gap-1 overflow-y-auto p-0"
              data-testid="connector-search-results"
            >
              {results.map((result) => {
                const picked = selected[result.ref] !== undefined;
                return (
                  <li key={result.ref}>
                    <button
                      type="button"
                      aria-pressed={picked}
                      onClick={() => toggle(result)}
                      className={cn(
                        "coarse-hit-target flex w-full items-center gap-2 rounded-input border px-2 py-1.5 text-left text-sub",
                        picked ? "border-wire bg-wire-tint" : "border-border-soft",
                        FOCUS_RING,
                      )}
                      data-testid={`connector-result-${result.ref}`}
                    >
                      <span className="wrap-anywhere">{result.label}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )
        ) : null}
        <div className="mt-4">
          <Button
            variant="solid"
            size="sm"
            disabled={selectedCount === 0}
            onClick={() => onAdd(Object.values(selected))}
            data-testid="connector-add-selected"
          >
            {t("connector.addSelected", { selected: String(selectedCount) })}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/**
 * One staged row — a file, a URL, a pasted text or a connector pick, before it
 * is registered (D-335). The name folds beside Remove and is never cut: it
 * wears `wrap-anywhere` alone. `min-w-0` is left off on purpose — with it the
 * name folds by the document's default too, and taking `wrap-anywhere` away
 * would no longer show. Remove leaves with its row, and the focus it held goes
 * to the tray's frame (D-437): each row keeps its own key, so the pressed
 * button is never handed to the row below.
 */
function StagedRow({
  name,
  onRemove,
  testId,
}: {
  name: string;
  onRemove: () => void;
  testId?: string;
}) {
  const { t } = useTranslation("import");
  return (
    <li className="flex items-center justify-between gap-2 text-sub" data-testid={testId}>
      <span className="wrap-anywhere" data-testid="import-staged-name">
        {name}
      </span>
      <button
        type="button"
        className={cn(
          "coarse-hit-target shrink-0 text-fg-muted text-meta hover:underline",
          FOCUS_RING,
        )}
        onClick={() => {
          watchAnswerPressed();
          onRemove();
        }}
      >
        {t("remove")}
      </button>
    </li>
  );
}

/**
 * A row's state. A failed row's Retry leaves when the row turns back to
 * queued, and the state that replaced the failure says the answer where the
 * hand stood: with `landing` (`useAnswerInPlace`'s sentence) the live state
 * takes the focus the hand held (D-437). It is no control — `tabIndex=-1`,
 * `outline-none` — and stays the same node from queued to imported, so a
 * landed focus is kept as the worker moves the row on.
 */
export function StatusChip({
  source,
  landing,
}: {
  source: Pick<ImportRailSourceView, "id" | "status" | "stage" | "draftCount" | "resolvedCount">;
  landing?: (element: HTMLElement | null) => (() => void) | undefined;
}) {
  const { t } = useTranslation("import");
  const live = {
    ref: landing,
    tabIndex: landing === undefined ? undefined : -1,
    className: landing === undefined ? undefined : "outline-none",
  };
  if (source.status === "failed") {
    return (
      <Chip
        tier="quiet"
        className="border-error-text text-error-text"
        data-testid={`import-row-status-${source.id}`}
      >
        {t("state.failed")}
      </Chip>
    );
  }
  if (source.status === "drafted") {
    const settled = source.draftCount > 0 && source.resolvedCount >= source.draftCount;
    return (
      <Chip {...live} tier={settled ? "quiet" : 1} data-testid={`import-row-status-${source.id}`}>
        {settled
          ? t("state.resolved")
          : t("state.drafted", { draftCount: String(source.draftCount) })}
      </Chip>
    );
  }
  if (source.status === "processing") {
    // Real worker stages only (§8 inline progress: Spinner + container aria-busy);
    // a stage-less row (the pre-stage instant) falls back to the generic label.
    const label =
      source.stage === "reading"
        ? t("state.reading")
        : source.stage === "extracting"
          ? t("state.extracting")
          : t("state.processing");
    return (
      <Chip {...live} tier="quiet" data-testid={`import-row-status-${source.id}`}>
        <Spinner />
        {label}
      </Chip>
    );
  }
  return (
    <Chip {...live} tier="quiet" data-testid={`import-row-status-${source.id}`}>
      {t("state.queued")}
    </Chip>
  );
}

/**
 * The registration lanes shared by every tray face: dropzone + URL, plus
 * the opt-in paste and connector lanes, with staging, the submit batch,
 * and the server's error banner. Extracted so the candidate materials
 * shelf reuses the exact registration behavior without inheriting
 * the rail's row rendering.
 */
export function ImportIntake({
  action,
  acceptJson = true,
  allowPaste = false,
  connectors = [],
  storageConfigured,
  dropzoneHint,
  urlPlaceholder,
  pastePlaceholder,
}: {
  /** Where register submissions post. */
  action: string;
  /** Whether JSON Resume files are staged (candidate face only). */
  acceptJson?: boolean;
  /** Whether the pasted-text lane is offered; every face now opts in through its own surface. */
  allowPaste?: boolean;
  /** Configured connector lanes (ADR-0148); empty/omitted hides the lane — the job faces opt in. */
  connectors?: ConnectorLaneView[];
  storageConfigured: boolean;
  /** Face-specific dropzone hint (default: the candidate copy). */
  dropzoneHint?: string;
  /** Face-specific URL placeholder (default: the candidate copy). */
  urlPlaceholder?: string;
  /** Face-specific paste placeholder (default: the employer copy). */
  pastePlaceholder?: string;
}) {
  const { t } = useTranslation("import");
  const { t: tp } = useTranslation("profile");
  const register = useFetcher<RegisterResult>();

  const [files, setFiles] = useState<File[]>([]);
  const [urls, setUrls] = useState<string[]>([]);
  const [urlInput, setUrlInput] = useState("");
  const lastCompositionEnd = useRef<number | null>(null);
  // A staged row's key is its own, never its place in the list: a key by
  // index hands the pressed Remove to the row below it.
  const [pastes, setPastes] = useState<Array<{ key: number; text: string }>>([]);
  const lastKey = useRef(0);
  const fileKeys = useRef(new WeakMap<File, number>());
  const fileKey = (file: File): number => {
    const known = fileKeys.current.get(file);
    if (known !== undefined) return known;
    lastKey.current += 1;
    fileKeys.current.set(file, lastKey.current);
    return lastKey.current;
  };
  const [pasteInput, setPasteInput] = useState("");
  const [connectorPicks, setConnectorPicks] = useState<ConnectorPick[]>([]);
  const [pickerProvider, setPickerProvider] = useState<ImportConnectorProvider | null>(null);
  // Dragged files enter the same staged-file validation path as selected
  // files; the server remains the authoritative gate.
  const [dragActive, setDragActive] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const pendingRef = useRef(false);
  // Submitting the batch empties the staged rows when its send is through, and
  // is unavailable from then on: the person who pressed it with the focus on
  // it keeps their place until they move on (D-395, D-437). A refused or
  // cut-off send leaves the rows and the hand available, and is forgotten.
  const {
    kept: keptSubmit,
    keep: keepSubmit,
    release: releaseSubmit,
    forget: forgetSubmit,
  } = useKeptHand<"submit">();
  // What the last staging step left out. It shares the server
  // refusal's Banner, one answer at a time: `over` is the register answer it
  // replaced, so a newer answer takes the slot back without an effect, and
  // `seq` remounts the alert so the same refusal twice is announced twice.
  const [refusal, setRefusal] = useState<{
    seq: number;
    lines: ImportStagingRefusal[];
    over: RegisterResult | undefined;
  } | null>(null);
  // The register answer a staging refusal has replaced stays replaced after
  // that refusal clears — an old server refusal never comes back on its own.
  const [replacedAnswer, setReplacedAnswer] = useState<RegisterResult | undefined>(undefined);
  const refusalSeq = useRef(0);
  /** Settle one staging step: show what it left out, or clear the last refusal. */
  const settleStaging = (lines: ImportStagingRefusal[]) => {
    if (lines.length === 0) {
      setRefusal(null);
      return;
    }
    refusalSeq.current += 1;
    setRefusal({ seq: refusalSeq.current, lines, over: register.data });
    setReplacedAnswer(register.data);
  };

  // Clear as soon as the action succeeds; waiting for idle can race revalidation.
  useEffect(() => {
    if (register.state === "submitting" || register.data === undefined || !pendingRef.current) {
      return;
    }
    pendingRef.current = false;
    if (!("ok" in register.data)) {
      forgetSubmit();
      return;
    }
    setFiles([]);
    setUrls([]);
    setUrlInput("");
    setPastes([]);
    setPasteInput("");
    setConnectorPicks([]);
    if (fileInputRef.current !== null) fileInputRef.current.value = "";
  }, [register.state, register.data, forgetSubmit]);

  const stagedCount = files.length + urls.length + pastes.length + connectorPicks.length;

  const seat: ImportSeat = { acceptJson, storageConfigured };
  const acceptTypes = importFileAccept(seat);
  // A face whose seat would take nothing draws no seat: the URL and paste
  // lanes below are the whole intake there.
  const filesOffered = acceptTypes !== "";
  // Without object storage the candidate seat takes JSON Resume alone, and
  // its hint names only that.
  const hint =
    acceptJson && !storageConfigured
      ? tp("import.dropzoneHintJsonOnly")
      : (dropzoneHint ?? tp("import.dropzoneHint"));

  const full = stagedCount >= IMPORT_SOURCES_MAX_PER_REQUEST;

  /** Both file doors — the picker and the drop — stage through this one step. */
  const stageFiles = (picked: File[]) => {
    if (picked.length === 0) return;
    const { admitted, refusals } = admitImportFiles(picked, stagedCount, seat);
    if (admitted.length > 0) setFiles((current) => [...current, ...admitted]);
    settleStaging(refusals);
  };

  // Pressing Add clears its field and is unavailable until something is
  // typed again, and the browser takes the focus off a button as it turns off.
  // The hand that held the focus passes it to the field it emptied — where the
  // next one is typed, and where the field's own Enter already leaves it. A
  // press that left the field as it was (the rail is full, the URL is already
  // staged) leaves the hand available and the focus on it.
  const urlFieldRef = useRef<HTMLInputElement | null>(null);
  const pasteFieldRef = useRef<HTMLTextAreaElement | null>(null);
  const passFocusTo = (field: HTMLElement | null, hand: HTMLElement | undefined) => {
    if (field === null || hand === undefined || document.activeElement !== hand) return;
    field.focus();
    dropThePressRepeatsOn(field);
  };

  /** `hand` is the pressed Add; the field's own Enter passes none. */
  const addUrl = (hand?: HTMLElement) => {
    const value = urlInput.trim();
    if (value === "" || urls.includes(value)) return;
    if (full) {
      // The typed value stays in the field for after a slot is freed.
      settleStaging([{ kind: "too_many" }]);
      return;
    }
    setUrls((current) => [...current, value]);
    setUrlInput("");
    settleStaging([]);
    passFocusTo(urlFieldRef.current, hand);
  };

  const addPaste = (hand: HTMLElement) => {
    if (pasteInput.trim() === "") return;
    if (full) {
      settleStaging([{ kind: "too_many" }]);
      return;
    }
    lastKey.current += 1;
    const key = lastKey.current;
    setPastes((current) => [...current, { key, text: pasteInput }]);
    setPasteInput("");
    settleStaging([]);
    passFocusTo(pasteFieldRef.current, hand);
  };

  const addConnectorPicks = (picks: ConnectorPick[]) => {
    const fresh = mergeConnectorPicks(connectorPicks, picks).slice(connectorPicks.length);
    const admitted = admitImportSlots(fresh, stagedCount);
    if (admitted.length > 0) setConnectorPicks((current) => [...current, ...admitted]);
    settleStaging(admitted.length < fresh.length ? [{ kind: "too_many" }] : []);
  };

  const submit = () => {
    const formData = new FormData();
    formData.set("_action", "register-imports");
    for (const url of urls) formData.append("url", url);
    appendImportFiles(formData, files);
    for (const paste of pastes) formData.append("paste", paste.text);
    for (const pick of connectorPicks) formData.append("connector", JSON.stringify(pick));
    pendingRef.current = true;
    setRefusal(null);
    register.submit(formData, {
      method: "post",
      action,
      encType: "multipart/form-data",
    });
  };

  return (
    <>
      {refusal !== null && refusal.over === register.data ? (
        <Banner
          key={refusal.seq}
          variant="error"
          className="wrap-anywhere"
          data-testid="import-error"
        >
          {refusal.lines.map((line, index) => (
            <p key={`${line.kind}-${String(index)}`} className="m-0">
              {line.kind === "too_many"
                ? t("formError.too_many")
                : line.kind === "unsupported_file"
                  ? t("formError.unsupported_file", {
                      formats: importSeatFormats(seat),
                      name: line.name,
                    })
                  : t(`formError.${line.kind}`, { name: line.name })}
            </p>
          ))}
        </Banner>
      ) : register.data !== undefined &&
        "error" in register.data &&
        register.data !== replacedAnswer ? (
        <Banner variant="error" className="wrap-anywhere" data-testid="import-error">
          {register.data.error}
        </Banner>
      ) : null}

      {filesOffered ? (
        <label
          className={cn(
            DROPZONE_CLASSES,
            "cursor-pointer",
            dragActive && "border-wire bg-wire-tint",
            FOCUS_RING,
          )}
          onDragOver={(event) => {
            event.preventDefault();
            setDragActive(true);
          }}
          onDragLeave={(event) => {
            // Ignore movement into descendants so the drop highlight does not flicker.
            if (!event.currentTarget.contains(event.relatedTarget as Node)) setDragActive(false);
          }}
          onDrop={(event) => {
            event.preventDefault();
            setDragActive(false);
            // Everything dropped goes through the step a pick goes through,
            // which says what it leaves out; a drag that carries no file
            // (text, a link) is an empty list and changes nothing.
            stageFiles(Array.from(event.dataTransfer.files));
          }}
          data-testid="import-dropzone"
        >
          <strong className="mb-0.5 text-body">{t("dropzoneTitle")}</strong>
          <span className="text-fg-muted text-sub">{hint}</span>
          <input
            ref={fileInputRef}
            type="file"
            accept={acceptTypes}
            multiple
            className="sr-only"
            data-testid="import-file"
            onChange={(event) => {
              stageFiles(Array.from(event.target.files ?? []));
            }}
          />
        </label>
      ) : null}

      <div className="flex items-end gap-2">
        <Field label={t("urlLabel")} className="min-w-0 grow">
          <Input
            ref={urlFieldRef}
            type="url"
            variant="compact"
            value={urlInput}
            placeholder={urlPlaceholder ?? tp("import.urlPlaceholder")}
            onChange={(event) => setUrlInput(event.target.value)}
            onCompositionEnd={() => {
              lastCompositionEnd.current = Date.now();
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.key !== "Enter") return;
              event.preventDefault();
              if (
                isImeCommitEnter(
                  {
                    key: event.key,
                    isComposing: event.nativeEvent.isComposing,
                    keyCode: event.nativeEvent.keyCode,
                    at: Date.now(),
                  },
                  lastCompositionEnd.current,
                )
              ) {
                return;
              }
              addUrl();
            }}
            data-testid="import-url-input"
          />
        </Field>
        <Button
          variant="outline"
          size="control-compact"
          className="whitespace-nowrap"
          onClick={(event) => addUrl(event.currentTarget)}
          disabled={urlInput.trim() === ""}
          data-testid="import-url-add"
        >
          {t("urlAdd")}
        </Button>
      </div>

      {/* Paste lane: text carried in the submission body — the one lane
          that needs neither a fetchable URL nor storage. */}
      {allowPaste ? (
        <div className="flex flex-col gap-2">
          <Field label={t("pasteLabel")}>
            <Textarea
              ref={pasteFieldRef}
              rows={3}
              className="max-w-none"
              value={pasteInput}
              placeholder={pastePlaceholder ?? t("pastePlaceholder")}
              onChange={(event) => setPasteInput(event.target.value)}
              data-testid="import-paste-input"
            />
          </Field>
          <div>
            <Button
              variant="outline"
              size="sm"
              onClick={(event) => addPaste(event.currentTarget)}
              disabled={pasteInput.trim() === ""}
              data-testid="import-paste-add"
            >
              {t("pasteAdd")}
            </Button>
          </div>
        </div>
      ) : null}

      {/* Connector lane (ADR-0148): configured providers only — the
          loaders drop env-unset providers, so absence hides the lane
          entirely. Connection state renders honestly (the storage
          mirror's posture); the server re-validates on register. */}
      {connectors.length > 0 ? (
        <div className="flex flex-col gap-2" data-testid="import-connectors">
          <p className="m-0 text-fg-faint text-meta">{t("connector.heading")}</p>
          {connectors.map((lane) => {
            const providerName = t(`connector.provider.${lane.provider}`);
            return (
              <div
                key={lane.provider}
                className="flex flex-wrap items-center gap-2"
                data-testid={`import-connector-${lane.provider}`}
              >
                <span className="text-fg text-sub">{providerName}</span>
                {lane.connected ? (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setPickerProvider(lane.provider)}
                    data-testid={`connector-pick-${lane.provider}`}
                  >
                    {t("connector.pick")}
                  </Button>
                ) : (
                  <>
                    {lane.invalid ? (
                      <Chip tier={2} data-testid={`connector-lane-invalid-${lane.provider}`}>
                        {t("connector.invalidChip")}
                      </Chip>
                    ) : null}
                    {/* All full staff members manage sources in the connections tab of staff settings (ADR-0148). */}
                    <Link
                      to={staffSettingsHref("connections")}
                      className={cn(STANDALONE_LINK_CLASSES, "text-meta")}
                      data-testid={`connector-settings-link-${lane.provider}`}
                    >
                      {lane.invalid ? t("connector.reconnectLink") : t("connector.connectLink")}
                    </Link>
                  </>
                )}
              </div>
            );
          })}
        </div>
      ) : null}
      {pickerProvider !== null ? (
        <ConnectorPickerDialog
          provider={pickerProvider}
          action={action}
          onClose={() => setPickerProvider(null)}
          onAdd={(picks) => {
            addConnectorPicks(picks);
            setPickerProvider(null);
          }}
        />
      ) : null}

      {stagedCount > 0 ? (
        <ul className="m-0 flex list-none flex-col gap-2 p-0" data-testid="import-staged">
          {files.map((file) => (
            <StagedRow
              key={`file-${String(fileKey(file))}`}
              name={file.name}
              onRemove={() => {
                setFiles((current) => current.filter((entry) => entry !== file));
                setRefusal(null);
              }}
            />
          ))}
          {urls.map((url) => (
            <StagedRow
              key={`url-${url}`}
              name={url}
              onRemove={() => {
                setUrls((current) => current.filter((u) => u !== url));
                setRefusal(null);
              }}
            />
          ))}
          {pastes.map((paste) => (
            <StagedRow
              key={`paste-${String(paste.key)}`}
              name={pastedTextLabel(paste.text)}
              onRemove={() => {
                setPastes((current) => current.filter((entry) => entry.key !== paste.key));
                setRefusal(null);
              }}
            />
          ))}
          {connectorPicks.map((pick) => (
            <StagedRow
              key={`connector-${pick.provider}:${pick.ref}`}
              name={pick.label}
              testId="connector-staged-pick"
              onRemove={() => {
                setConnectorPicks((current) =>
                  current.filter(
                    (entry) => !(entry.provider === pick.provider && entry.ref === pick.ref),
                  ),
                );
                setRefusal(null);
              }}
            />
          ))}
        </ul>
      ) : null}

      <div>
        <Button
          variant="solid"
          size="sm"
          busy={register.state !== "idle"}
          keepsFocus={keptSubmit === "submit"}
          disabled={stagedCount === 0 || register.state !== "idle"}
          onClick={(event) => {
            keepSubmit("submit", event.currentTarget);
            submit();
          }}
          onBlur={(event) => releaseSubmit("submit", event.currentTarget)}
          data-testid="import-submit"
        >
          {t("submit", { stagedCount: String(stagedCount) })}
        </Button>
      </div>
    </>
  );
}

/**
 * A failed row's Retry, on the rail and on the materials shelf alike. Its
 * press goes down the face's one retry road; while that road is out, the hand
 * that sent it keeps the person's focus in the held face (`aria-disabled`
 * with `aria-busy`, `HELD_FACE`, no Spinner) and discards every press
 * (`useHeldPress`), while the Retry buttons in other rows use native `disabled`.
 * Which hand sent is read off the road itself: its `formData` names the row
 * through the action's answer and the page's re-read. A success replaces the
 * hand with the row's state, which takes the focus (`useAnswerInPlace`,
 * D-437); a refusal and a cut-off send give the hand back pressable with the
 * focus still on it (D-463).
 */
export function RetryHand({
  sourceId,
  action,
  retry,
  landing,
  label,
}: {
  sourceId: string;
  action: string;
  retry: ReturnType<typeof useFetcher>;
  landing: ReturnType<typeof useAnswerInPlace>;
  label: string;
}) {
  const sending = retry.state !== "idle";
  const pressed = sending && retry.formData?.get("sourceId") === sourceId;
  const heldPress = useHeldPress(pressed, undefined, undefined);
  return (
    <button
      type="button"
      disabled={sending && !pressed}
      aria-busy={pressed ? "true" : undefined}
      className={cn(
        "coarse-hit-target shrink-0 text-meta text-wire-text hover:underline disabled:opacity-60",
        HELD_FACE,
        FOCUS_RING,
      )}
      onClick={(event) => {
        watchAnswerPressed();
        landing.pressed(event.currentTarget);
        retry.submit({ _action: "retry-import-source", sourceId }, { method: "post", action });
      }}
      data-testid={`import-row-retry-${sourceId}`}
      {...heldPress}
    >
      {label}
    </button>
  );
}

/**
 * One registered row of the rail. Remove takes the row away with its answer,
 * and the focus it held goes to the tray (D-437). Retry (`RetryHand`) holds
 * the focus through its send (D-463) and leaves with the failure it answers;
 * the row's state takes the focus the hand held (`useAnswerInPlace`, D-396,
 * D-437). A refused Retry re-reads the page
 * (`useRereadAfterRefusal`): a row that moved on hands the focus to its state
 * the same way, and a row someone else deleted leaves like Remove's, its
 * focus going to the tray (D-457).
 */
function RailRow({
  source,
  action,
  allowRetry,
  remove,
  retry,
}: {
  source: ImportRailSourceView;
  action: string;
  allowRetry: boolean;
  remove: ReturnType<typeof useFetcher>;
  retry: ReturnType<typeof useFetcher>;
}) {
  const { t } = useTranslation("import");
  const landing = useAnswerInPlace();
  return (
    <li
      // §8 inline progress: the row container carries aria-busy while its
      // worker runs; the chip's Spinner is the visible half.
      aria-busy={source.status === "processing" || undefined}
      className="flex flex-col gap-1 border-border-soft border-t py-2 text-meta first:border-t-0"
      data-testid="import-row"
    >
      {/* A wrapping row (D-327): the name is whole on the row.
          While the name, the status and the remove control fit
          one line they share it; when they do not, the pair moves
          whole to the right of a line of its own and the name
          takes the row's full width, where a word longer than the
          row folds by the document's default. A row that moves a
          line wears `max-w-full` on the name and no
          `wrap-anywhere` (D-308, D-309). */}
      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
        <span className="max-w-full text-sub" data-testid="import-row-label">
          {source.label}
        </span>
        <span className="ml-auto flex shrink-0 items-center gap-1.5">
          <StatusChip source={source} landing={landing.sentence} />
          <button
            type="button"
            aria-label={t("removeRowAria", { label: source.label })}
            className={cn("coarse-hit-target text-fg-muted text-meta hover:underline", FOCUS_RING)}
            onClick={() => {
              // The row leaves with its answer; the focus goes to the tray (D-437).
              watchAnswerPressed();
              remove.submit(
                { _action: "delete-import-source", sourceId: source.id },
                { method: "post", action },
              );
            }}
            data-testid={`import-row-remove-${source.id}`}
          >
            {t("remove")}
          </button>
        </span>
      </div>
      {source.status === "failed" && source.error !== null ? (
        <span className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
          <span className="text-error-text text-meta" data-testid="import-row-error">
            {t(`errorCode.${source.error}`)}
          </span>
          {/* Only causes a re-run can plausibly fix get the
              control; permanent verdicts keep their next-step
              wording alone. The row returns to `queued`, so the
              pending poll resumes on its own. */}
          {allowRetry && RETRYABLE_IMPORT_ERROR_CODES.has(source.error) ? (
            <RetryHand
              sourceId={source.id}
              action={action}
              retry={retry}
              landing={landing}
              label={t("retry")}
            />
          ) : null}
        </span>
      ) : null}
    </li>
  );
}

export function ImportRail({
  sources,
  hasPending,
  storageConfigured,
  action = "/profile",
  acceptJson = true,
  allowPaste = false,
  connectors = [],
  allowRetry = false,
  dropzoneHint,
  urlPlaceholder,
  progress,
  defaultExpanded = false,
}: {
  sources: ImportRailSourceView[];
  hasPending: boolean;
  storageConfigured: boolean;
  /** Where register/delete submissions post (default: the candidate profile). */
  action?: string;
  /** Whether JSON Resume files are staged (candidate face only). */
  acceptJson?: boolean;
  /** Whether the pasted-text lane is offered; every registration surface opts in. */
  allowPaste?: boolean;
  /** Configured connector lanes (ADR-0148); empty/omitted hides the lane — the job faces opt in. */
  connectors?: ConnectorLaneView[];
  /** Whether failed retryable rows offer the re-run control; every registration face with rows opts in. */
  allowRetry?: boolean;
  /** Face-specific dropzone hint (default: the candidate copy). */
  dropzoneHint?: string;
  /** Face-specific URL placeholder (default: the candidate copy). */
  urlPlaceholder?: string;
  /** Face-specific progress line (default: the candidate copy). */
  progress?: string;
  /** Whether the compact drawer starts expanded; only `/jobs/new` opts in. */
  defaultExpanded?: boolean;
}) {
  const { t } = useTranslation("import");
  const { t: tp } = useTranslation("profile");
  const remove = useFetcher();
  const retry = useFetcher();
  useRereadAfterRefusal(retry.data);

  const [expanded, setExpanded] = useState(defaultExpanded);

  const loadedCount = sources.filter((source) => source.status === "drafted").length;
  const pendingCount = sources.filter(
    (source) => source.status === "queued" || source.status === "processing",
  ).length;

  const summaryChips = (
    <span className="flex flex-wrap items-center gap-1.5">
      {loadedCount > 0 ? (
        <Chip tier="quiet" data-testid="import-summary-loaded">
          {t("summaryLoaded", { loadedCount: String(loadedCount) })}
        </Chip>
      ) : (
        <span className="text-fg-muted text-sub">
          {importFileAccept({ acceptJson, storageConfigured }) === ""
            ? t("summaryEmptyNoFiles")
            : t("summaryEmpty")}
        </span>
      )}
      {pendingCount > 0 ? (
        <Chip tier={1} data-testid="import-summary-pending">
          {t("summaryPending", { pendingCount: String(pendingCount) })}
        </Chip>
      ) : null}
    </span>
  );

  return (
    <Disclosure
      open={expanded}
      onOpenChange={setExpanded}
      data-testid="import-rail"
      className="flex flex-col gap-2"
    >
      {/* <lg: the drawer's summary bar (mock `import-drawer > summary`). */}
      <DisclosureTrigger
        asChild
        className={cn(
          "coarse-hit-target flex w-full cursor-pointer flex-wrap items-center justify-between gap-2.5 rounded-preview border border-border bg-surface px-3.5 py-2.5 text-left text-meta min-[1000px]:hidden",
          FOCUS_RING,
        )}
      >
        <button type="button" data-testid="import-drawer-toggle">
          <strong className="text-meta">{t("title")}</strong>
          {summaryChips}
          <span className="shrink-0 text-meta text-wire-text">
            {expanded ? t("close") : t("open")}
          </span>
        </button>
      </DisclosureTrigger>

      {/* forceMount: past the drawer breakpoint the tray must stay visible
          regardless of the toggle, so visibility is class-owned, not
          presence-owned. */}
      <DisclosureContent asChild forceMount>
        {/* A frame (§12): a removed row leaves, staged or registered, and the
            focus from its Remove button lands here (D-437). */}
        <section
          aria-label={t("title")}
          {...LIST_FRAME_PROPS}
          data-testid="import-tray"
          className={cn(
            "flex-col gap-3 rounded-card border border-border-soft bg-surface p-5 shadow-card outline-none",
            expanded ? "flex" : "hidden min-[1000px]:flex",
          )}
        >
          <p className="m-0 hidden font-normal text-fg-faint text-sub tracking-kicker lg:block">
            {t("title")}
          </p>
          <ImportIntake
            action={action}
            acceptJson={acceptJson}
            allowPaste={allowPaste}
            connectors={connectors}
            storageConfigured={storageConfigured}
            dropzoneHint={dropzoneHint}
            urlPlaceholder={urlPlaceholder}
          />

          {sources.length > 0 ? (
            <ul className="m-0 flex list-none flex-col p-0" data-testid="import-tray-rows">
              {sources.map((source) => (
                <RailRow
                  key={source.id}
                  source={source}
                  action={action}
                  allowRetry={allowRetry}
                  remove={remove}
                  retry={retry}
                />
              ))}
            </ul>
          ) : null}

          {hasPending ? (
            <p className="m-0 text-fg-muted text-sub" data-testid="import-progress">
              {progress ?? tp("import.progress")}{" "}
              {/* Overall counter (neutral color, §6): all tray rows over loaded rows. */}
              {t("progressCounter", {
                totalCount: String(sources.length),
                loadedCount: String(loadedCount),
              })}
            </p>
          ) : null}
          <p className="m-0 text-fg-muted text-sub">{t("note")}</p>
        </section>
      </DisclosureContent>
    </Disclosure>
  );
}
