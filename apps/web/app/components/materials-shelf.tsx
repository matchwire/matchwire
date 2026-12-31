import { isMaterialDisclosureSourceKind, RETRYABLE_IMPORT_ERROR_CODES } from "@matchwire/schema";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useFetcher } from "react-router";
import type { ImportTraySourceView } from "../import-tray.server";
import { useRereadAfterRefusal } from "../lib/import-poll";
import { formatDate } from "../lib/intl-format";
import { useDeviceTimeZone } from "../lib/use-device-time-zone";
import { ImportIntake, RetryHand, StatusChip } from "./import-rail";
import { MaterialDisclosureControls } from "./material-disclosure-controls";
import { useAnswerInPlace } from "./ui/answer-in-place-focus";
import { LIST_FRAME_PROPS } from "./ui/answer-leave-focus";
import { MaterialVisual } from "./material-visual";
import { Banner } from "./ui/banner";
import { Button } from "./ui/button";
import { Chip } from "./ui/chip";
import { cn, FOCUS_RING, STANDALONE_LINK_CLASSES } from "./ui/cn";
import { ConfirmPopover } from "./ui/confirm-popover";
import { Disclosure, DisclosureContent, DisclosureTrigger } from "./ui/disclosure";
import { JsonResumeIcon } from "./ui/icons";

/**
 * The candidate's materials shelf (ADR-0154/0159): the import
 * tray's candidate face, where sources stay visible as assets after
 * extraction — thumbnail cards with the import date, the extraction status,
 * stored-original materials' disclosure state chips and controls (the
 * request-answering policy + withdraw, the two-warning consent grammar), and the owner's
 * open/download/delete/retry verbs. The registration lanes are the shared
 * {@link ImportIntake}; the org faces keep the plain `ImportRail`.
 *
 * Degradation is first-class: a missing/failed thumbnail falls back to the
 * file-kind icon, and a storage-less install keeps the whole shelf on
 * icons + metadata with the file verbs hidden.
 */

/** The open target of one card, or null when the row has nothing to open. */
export function materialOpenHref(source: ImportTraySourceView): string | null {
  if (source.url !== null) return source.url;
  if (source.hasFile) return `/profile/materials/${source.id}/file`;
  return null;
}

/** Limit visible badges and show the remaining count in a single chip. */
const MAX_SECTION_BADGES = 3;

/**
 * The JSON Resume face: the braced-sheet icon plus what the extraction
 * actually read — nonzero section counts in review order. With nothing to
 * count (not yet drafted, or a basics-only draft) the kind caption stands in.
 */
function JsonResumeVisual({ source }: { source: ImportTraySourceView }) {
  const { t } = useTranslation("profile");
  const shown = source.sectionCounts.slice(0, MAX_SECTION_BADGES);
  const rest = source.sectionCounts.length - shown.length;
  return (
    <>
      <JsonResumeIcon className="h-7 w-7 text-fg-faint" />
      {shown.length === 0 ? (
        <span className="text-fg-faint text-legend tracking-kicker">
          {t("materials.jsonResumeKind")}
        </span>
      ) : (
        <span className="flex flex-wrap items-center justify-center gap-1">
          {shown.map(({ section, count }) => (
            <Chip key={section} tier={2} className="text-legend">
              {t("materials.sectionBadge", {
                label: t(`editor.section.${section}`),
                entryCount: String(count),
              })}
            </Chip>
          ))}
          {rest > 0 ? (
            <Chip tier={2} className="text-legend">
              {t("materials.sectionBadgeMore", { restCount: String(rest) })}
            </Chip>
          ) : null}
        </span>
      )}
    </>
  );
}

/** The shelf's face of {@link MaterialVisual}: the JSON Resume badge row rides in as its face. */
function CardVisual({ source }: { source: ImportTraySourceView }) {
  return (
    <MaterialVisual
      thumbnailUrl={source.thumbnailUrl}
      kind={source.kind}
      jsonResumeFace={<JsonResumeVisual source={source} />}
    />
  );
}

function MaterialDeleteControl({
  source,
  action,
  remove,
}: {
  source: ImportTraySourceView;
  action: string;
  remove: ReturnType<typeof useFetcher>;
}) {
  const { t } = useTranslation("profile");
  const { t: ti } = useTranslation("import");
  const [open, setOpen] = useState(false);
  // The send in flight, remembering the answer the fetcher showed at the
  // press: the write is over when the fetcher is idle with a DIFFERENT
  // answer (every response decodes a fresh object). The `submitting` and
  // `loading` renders are not steps of it — both can be skipped when the
  // answer lands before React commits the send.
  const sentRef = useRef<{ before: unknown } | null>(null);

  useEffect(() => {
    const isWriteNotOver =
      remove.state !== "idle" || sentRef.current === null || remove.data === sentRef.current.before;
    if (isWriteNotOver) return;
    sentRef.current = null;
  }, [remove.state, remove.data]);

  const submitRemoval = () => {
    // A same-tick double press: `remove.state` still reads idle for the second.
    if (sentRef.current !== null || remove.state !== "idle") return;
    sentRef.current = { before: remove.data };
    setOpen(false);
    remove.submit(
      { _action: "delete-import-source", sourceId: source.id },
      { method: "post", action },
    );
  };

  return (
    <ConfirmPopover
      open={open}
      onOpenChange={setOpen}
      variant="danger"
      label={ti("removeRowAria", { label: source.label })}
      trigger={
        <button
          type="button"
          aria-label={ti("removeRowAria", { label: source.label })}
          disabled={remove.state !== "idle"}
          className={cn(
            "coarse-hit-target shrink-0 text-fg-muted text-meta hover:underline disabled:opacity-60",
            FOCUS_RING,
          )}
          data-testid={`import-row-remove-${source.id}`}
        >
          {ti("remove")}
        </button>
      }
    >
      <p className="m-0 text-body text-fg">{t("materials.confirm.deleteQuestion")}</p>
      <Button
        variant="danger"
        disabled={remove.state !== "idle"}
        onClick={submitRemoval}
        data-testid={`import-row-remove-confirm-${source.id}`}
      >
        {t("materials.confirm.deleteAction")}
      </Button>
    </ConfirmPopover>
  );
}

function MaterialCard({
  source,
  action,
  remove,
  retry,
  disclosure,
}: {
  source: ImportTraySourceView;
  action: string;
  remove: ReturnType<typeof useFetcher>;
  retry: ReturnType<typeof useFetcher>;
  disclosure: ReturnType<typeof useFetcher<{ error?: string }>>;
}) {
  const { t, i18n } = useTranslation("profile");
  const { t: ti } = useTranslation("import");
  const openHref = materialOpenHref(source);
  const deviceTimeZone = useDeviceTimeZone();
  // Retry leaves with the failure it answers; the card's state takes the
  // focus the hand held (D-437).
  const landing = useAnswerInPlace();
  // The whole name is on the card: it folds anywhere inside its own column,
  // so nobody needs a hover, a focus or a press to read its end (D-327). The
  // name shares its line with Remove and the column may be narrower than a word,
  // so the element itself wears `wrap-anywhere` (D-309) — that class alone is
  // what lets the column shrink under an unbroken name.
  const label =
    openHref !== null ? (
      <a
        href={openHref}
        target="_blank"
        rel="noopener noreferrer"
        // The link is the box a finger gets, and the name folds inside it.
        className={cn(STANDALONE_LINK_CLASSES, "wrap-anywhere text-sub")}
        data-testid={`material-label-${source.id}`}
      >
        {source.label}
      </a>
    ) : (
      <span className="wrap-anywhere text-sub" data-testid={`material-label-${source.id}`}>
        {source.label}
      </span>
    );
  return (
    <li
      // §8 inline progress: the card carries aria-busy while its worker runs; the
      // status chip's Spinner is the visible half.
      aria-busy={source.status === "processing" || undefined}
      className="flex flex-col gap-2 border-border-soft border-t py-3 text-meta first:border-t-0"
      data-testid="import-row"
    >
      <div
        className="flex items-center justify-between gap-2"
        data-testid={`material-header-${source.id}`}
      >
        {label}
        <MaterialDeleteControl source={source} action={action} remove={remove} />
      </div>
      {openHref !== null ? (
        // The name link already gives keyboard access. Keep the image clickable without
        // adding a second tab stop.
        <a
          href={openHref}
          target="_blank"
          rel="noopener noreferrer"
          tabIndex={-1}
          aria-label={source.label}
          data-testid={`material-preview-${source.id}`}
        >
          <CardVisual source={source} />
        </a>
      ) : (
        <span className="block" data-testid={`material-preview-${source.id}`}>
          <CardVisual source={source} />
        </span>
      )}
      <div
        className="flex flex-wrap items-center gap-1.5"
        data-testid={`material-meta-${source.id}`}
      >
        <span className="text-fg-muted" data-testid="material-imported-at">
          {t("materials.importedAt", {
            date: formatDate(new Date(source.createdAt), deviceTimeZone, i18n.language),
          })}
        </span>
        <StatusChip source={source} landing={landing.sentence} />
      </div>
      {source.url !== null && source.thumbnailUrl !== null ? (
        <p className="m-0 text-fg-muted" data-testid="material-snapshot-note">
          {t("materials.snapshotNote")}
        </p>
      ) : null}
      {isMaterialDisclosureSourceKind(source.kind) &&
      // A row with nothing to hand over has no response to choose; the block
      // stays only while a share already on record is there to be withdrawn.
      (source.canShare || source.disclosure.shares.length > 0) ? (
        <MaterialDisclosureControls
          source={source}
          action={action}
          fetcher={disclosure}
          secondaryAction={
            source.hasFile ? (
              <a
                href={`/profile/materials/${source.id}/file?download=1`}
                className={cn(STANDALONE_LINK_CLASSES, "text-meta")}
                aria-label={`${t("materials.download")}: ${source.label}`}
                data-testid={`material-download-${source.id}`}
              >
                {t("materials.download")}
              </a>
            ) : undefined
          }
        />
      ) : null}
      {source.status === "failed" && source.error !== null ? (
        <span className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
          <span className="text-error-text text-meta" data-testid="import-row-error">
            {ti(`errorCode.${source.error}`)}
          </span>
          {/* Only causes a re-run can plausibly fix get the control;
              permanent verdicts keep their next-step wording alone. The row
              returns to `queued`, so the pending poll resumes on its own. */}
          {RETRYABLE_IMPORT_ERROR_CODES.has(source.error) ? (
            <RetryHand
              sourceId={source.id}
              action={action}
              retry={retry}
              landing={landing}
              label={ti("retry")}
            />
          ) : null}
        </span>
      ) : null}
    </li>
  );
}

export function MaterialsShelf({
  sources,
  hasPending,
  storageConfigured,
  action = "/profile",
}: {
  sources: ImportTraySourceView[];
  hasPending: boolean;
  storageConfigured: boolean;
  /** Where register/delete/retry submissions post (the candidate profile). */
  action?: string;
}) {
  const { t } = useTranslation("import");
  const { t: tp } = useTranslation("profile");
  const remove = useFetcher<{ error?: string }>();
  const retry = useFetcher();
  useRereadAfterRefusal(retry.data);
  const disclosure = useFetcher<{ error?: string }>();

  const [expanded, setExpanded] = useState(false);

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
        <span className="text-fg-muted text-sub">{t("summaryEmpty")}</span>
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
      data-testid="materials-shelf"
      className="flex flex-col gap-2"
    >
      {/* <lg: the drawer's summary bar (the rail's breakpoint contract). */}
      <DisclosureTrigger
        asChild
        className={cn(
          "coarse-hit-target flex w-full cursor-pointer flex-wrap items-center justify-between gap-2.5 rounded-preview border border-border bg-surface px-3.5 py-2.5 text-left text-meta min-[1000px]:hidden",
          FOCUS_RING,
        )}
      >
        <button type="button" data-testid="import-drawer-toggle">
          <strong className="text-meta">{tp("materials.title")}</strong>
          {summaryChips}
          <span className="shrink-0 text-meta text-wire-text">
            {expanded ? t("close") : t("open")}
          </span>
        </button>
      </DisclosureTrigger>

      {/* forceMount: past the drawer breakpoint the shelf must stay visible
          regardless of the toggle, so visibility is class-owned, not
          presence-owned. */}
      <DisclosureContent asChild forceMount>
        {/* A frame (§12): a removed row leaves, staged (D-437) or shelved,
            and so does a withdrawn share's hand whose state did not take the
            focus (D-436); the next
            Tab from the page's heading scrolls the shelf away from where the
            hand stood (D-420). */}
        <section
          aria-label={tp("materials.title")}
          {...LIST_FRAME_PROPS}
          data-testid="import-tray"
          className={cn(
            "flex-col gap-3 rounded-card border border-border-soft bg-surface p-5 shadow-card outline-none",
            expanded ? "flex" : "hidden min-[1000px]:flex",
          )}
        >
          <p className="m-0 hidden font-normal text-fg-faint text-sub tracking-kicker lg:block">
            {tp("materials.title")}
          </p>
          {remove.data !== undefined && remove.data.error !== undefined ? (
            <Banner variant="error" data-testid="material-delete-error">
              {remove.data.error}
            </Banner>
          ) : null}
          <ImportIntake
            action={action}
            acceptJson
            allowPaste
            pastePlaceholder={tp("import.pastePlaceholder")}
            storageConfigured={storageConfigured}
          />

          {/* Deliberately no EmptyState for zero materials: the intake above
              IS the empty state — the dropzone is the call to action, and
              the trust note below keeps the boundary visible (§13 note). */}
          {sources.length > 0 ? (
            <ul className="m-0 flex list-none flex-col p-0" data-testid="import-tray-rows">
              {sources.map((source) => (
                <MaterialCard
                  key={source.id}
                  source={source}
                  action={action}
                  remove={remove}
                  retry={retry}
                  disclosure={disclosure}
                />
              ))}
            </ul>
          ) : null}

          {hasPending ? (
            <p className="m-0 text-fg-muted text-sub" data-testid="import-progress">
              {tp("import.progress")}{" "}
              {/* Overall counter (neutral color, §6): all shelf rows over loaded rows. */}
              {t("progressCounter", {
                totalCount: String(sources.length),
                loadedCount: String(loadedCount),
              })}
            </p>
          ) : null}
          {/* The trust boundary is shelf furniture, not fine print (ADR-0154). */}
          <p className="m-0 text-fg-muted text-sub" data-testid="materials-trust-note">
            {tp("materials.trustNote")}
          </p>
          <p className="m-0 text-fg-muted text-sub">{t("note")}</p>
        </section>
      </DisclosureContent>
    </Disclosure>
  );
}
