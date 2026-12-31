import type { RequisitionState } from "@matchwire/schema";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { Link, useFetcher, useNavigate } from "react-router";
import { useHeardReadFailure } from "../../lib/timed-read-failure";
import { isReadFailed, type ReadFailed } from "../../lib/transport-failure";
import { isImeCommitEnter } from "../search/ime-guard";
import { Chip } from "../ui/chip";
import { cn, FOCUS_RING, STANDALONE_LINK_CLASSES } from "../ui/cn";
import { ComboboxInput } from "../ui/combobox-input";
import { Dialog, DialogClose, DialogContent, DialogTitle, DialogTrigger } from "../ui/dialog";
import { EmptyState } from "../ui/empty-state";
import { SearchIcon } from "../ui/icons";
import { ReadFailedBanner } from "../ui/read-failed-banner";
import { progressWorkStateLabel } from "../work-state-labels";

/**
 * The job switcher: a shell-header trigger (staff realm, the jobs nav item's
 * visibility) plus Cmd/Ctrl+K open a Dialog overlay whose default face lists
 * only the jobs with waiting decisions — the ledger's order, capped short,
 * each with the countless neutral marker — and whose search face filters the
 * organization's full ledger set by title, client-side. Selecting a row is
 * one deliberate navigation to the job room, so opening selects no row: while
 * the search field is empty no row is selected, and the field — not the
 * first pending job, which nobody picked — is what a screen reader reads on
 * open and what a bare Enter acts on (nothing). ↓ selects the first row and
 * ↑ from it returns to none. Typing a title selects its first hit, so typing
 * then Enter still navigates (D-456). The rows come from one fetcher
 * read per open (`/api/job-switcher`), so the shell loader carries nothing.
 * A read that never reached the server's answer leaves the dialog open and
 * the search field as typed: the list's place says so in a Banner whose one
 * hand reads again, and neither empty face speaks for a list that did not
 * arrive (D-295). Rows that did arrive stay when a later read fails.
 * The trigger is deliberately NOT a `ShellNavItem`: the nav tree's hrefs are
 * registered page routes, and an overlay opener has no route to point at.
 */

/** The default face's cap: past it, the ledger door is the honest continuation. */
const PENDING_LIMIT = 7;

/** The index of "no row selected": the resting place while the field is empty. */
const NO_ROW = -1;

/** Mirror of the resource route's row projection; the route test pins these five fields. */
interface SwitcherRow {
  jobId: string;
  title: string;
  published: boolean;
  requisitionState: RequisitionState;
  hasPendingDecisions: boolean;
}

interface SwitcherData {
  rows: SwitcherRow[];
}

function isNotSwitcherChord(event: KeyboardEvent) {
  const hasChordModifier = event.metaKey || event.ctrlKey;
  return (
    !hasChordModifier || event.altKey || event.shiftKey || (event.key !== "k" && event.key !== "K")
  );
}

export function JobSwitcher() {
  const { t } = useTranslation("shell");
  const [open, setOpen] = useState(false);

  // Cmd/Ctrl+K opens from anywhere, editable targets included. The chord
  // cannot collide with the bare-key j/k walk, which bails on modifiers.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isNotSwitcherChord(event)) return;
      if (event.defaultPrevented) return;
      event.preventDefault();
      setOpen(true);
    };
    document.addEventListener("keydown", onKeyDown, { capture: true });
    return () => document.removeEventListener("keydown", onKeyDown, { capture: true });
  }, []);

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <button
          type="button"
          data-testid="job-switcher-trigger"
          aria-label={t("switcher.trigger")}
          aria-keyshortcuts="Meta+K Control+K"
          className={cn(
            "coarse-hit-target inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-full border border-border bg-surface px-3 py-1.5 text-fg-muted text-meta hover:bg-ink-tint",
            FOCUS_RING,
          )}
        >
          <SearchIcon />
          {/* Below `sm`, keep the glyph alone; the aria-label carries the name. */}
          <span className="hidden sm:inline">{t("switcher.trigger")}</span>
        </button>
      </DialogTrigger>
      <DialogContent aria-describedby={undefined}>
        <DialogTitle className="sr-only">{t("switcher.title")}</DialogTitle>
        {/* Mounted only while open, so its one fetcher read runs per open. */}
        <JobSwitcherPanel onDone={() => setOpen(false)} />
      </DialogContent>
    </Dialog>
  );
}

function JobSwitcherPanel({ onDone }: { onDone: () => void }) {
  const { t } = useTranslation("shell");
  const navigate = useNavigate();
  const fetcher = useFetcher<SwitcherData | ReadFailed>({ key: "job-switcher" });
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(NO_ROW);
  const lastCompositionEnd = useRef<number | null>(null);
  const listboxId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  /** The Banner's hand started the read that is on its way. */
  const rereading = useRef(false);

  const read = () => void fetcher.load("/api/job-switcher");
  // The panel mounts per open — this effect is the "one read per open" seam.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the fetcher handle is render-stable; exactly one read per mount
  useEffect(() => {
    read();
  }, []);

  // The rows that last arrived: a later read that fails answers `ReadFailed`
  // in their place, and what is on screen is still the list to pick from.
  const answer = fetcher.data;
  const [arrived, setArrived] = useState<SwitcherData>();
  if (answer !== undefined && !isReadFailed(answer) && answer !== arrived) setArrived(answer);
  const loaded = arrived !== undefined;
  // With no rows yet the failure is said; a re-read the page's clock started
  // over one already said draws nothing anew.
  const heard = useHeardReadFailure(answer, {
    scope: "",
    hasContent: loaded,
    settled: fetcher.state === "idle",
  });
  const failure = loaded ? null : heard.failure;
  const failed = failure !== null;
  const rows = arrived?.rows ?? [];

  // The Banner's button goes away with the Banner; the search field is where
  // the person goes on from.
  useEffect(() => {
    if (failed || !rereading.current) return;
    rereading.current = false;
    // A focus the person moved to another control meanwhile is left alone.
    const focused = document.activeElement;
    if (focused === null || focused.contains(inputRef.current)) inputRef.current?.focus();
  }, [failed]);
  const needle = query.trim().toLowerCase();
  const searching = needle !== "";
  const options = searching
    ? rows.filter((row) => row.title.toLowerCase().includes(needle))
    : rows.filter((row) => row.hasPendingDecisions).slice(0, PENDING_LIMIT);
  // The walk rests on no row before anything is typed and on the first hit
  // after; ↑ never climbs above that resting place.
  const restIndex = searching ? 0 : NO_ROW;
  const clampedIndex = Math.min(activeIndex, options.length - 1);
  const activeOption = clampedIndex === NO_ROW ? undefined : options[clampedIndex];
  const optionId = (index: number) => `${listboxId}-option-${index}`;

  const select = (row: SwitcherRow) => {
    onDone();
    void navigate(`/jobs/${row.jobId}`);
  };

  const onInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    // While composing, the IME owns the keys (candidate navigation/commit).
    if (event.nativeEvent.isComposing) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex(Math.min(clampedIndex + 1, options.length - 1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex(Math.max(clampedIndex - 1, restIndex));
    } else if (event.key === "Enter") {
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
      if (activeOption !== undefined) {
        event.preventDefault();
        select(activeOption);
      }
    }
  };

  return (
    <div className="flex flex-col gap-3">
      {/*
       * The title is sr-only, so this row is the first visible thing in the
       * card and sits beside the dialog's close control: `pr-22` (88px) plus
       * the card's `p-6` is 112px from the card's edge — the one number
       * `DialogTitle` reserves (`pr-28`) for × Close (D-237).
       */}
      <div className="pr-22" data-testid="job-switcher-search-row">
        <ComboboxInput
          ref={inputRef}
          data-testid="job-switcher-input"
          placeholder={t("switcher.placeholder")}
          aria-label={t("switcher.placeholder")}
          expanded={options.length > 0}
          controls={listboxId}
          activeDescendant={activeOption === undefined ? undefined : optionId(clampedIndex)}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setActiveIndex(event.target.value.trim() === "" ? NO_ROW : 0);
          }}
          onKeyDown={onInputKeyDown}
          onCompositionEnd={() => {
            lastCompositionEnd.current = Date.now();
          }}
        />
      </div>
      {searching || options.length === 0 ? null : (
        <p className="m-0 text-fg-faint text-legend" data-testid="job-switcher-pending-heading">
          {t("switcher.pendingHeading")}
        </p>
      )}
      <div
        id={listboxId}
        role="listbox"
        aria-label={t("switcher.title")}
        data-testid="job-switcher-listbox"
        className="m-0 flex max-h-80 flex-col gap-0.5 overflow-y-auto p-0"
      >
        {options.map((row, index) => (
          <button
            key={row.jobId}
            id={optionId(index)}
            type="button"
            role="option"
            aria-selected={index === clampedIndex}
            tabIndex={-1}
            data-testid={`job-switcher-option-${row.jobId}`}
            className={cn(
              "coarse-hit-target flex w-full cursor-pointer items-center gap-2 rounded-input border-0 bg-transparent px-3 py-2 text-left text-body text-fg hover:bg-ink-tint",
              index === clampedIndex ? "bg-ink-tint" : null,
            )}
            // Prevent focus movement so a click selects before any blur handling.
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => select(row)}
          >
            <span className="min-w-0 flex-1 truncate">{row.title}</span>
            {row.published ? null : (
              <span className="shrink-0 text-fg-muted text-sub">
                {row.requisitionState === "filled"
                  ? t("jobs:list.postingEnded")
                  : t("jobs:status.draft")}
              </span>
            )}
            {row.hasPendingDecisions ? (
              <Chip tier={2} data-testid={`job-switcher-decision-pending-${row.jobId}`}>
                {progressWorkStateLabel(t, "decision_pending")}
              </Chip>
            ) : null}
          </button>
        ))}
      </div>
      {failure === null ? null : (
        <ReadFailedBanner
          failure={failure}
          busy={fetcher.state !== "idle"}
          retry={() => {
            rereading.current = true;
            heard.press();
            read();
          }}
          data-testid="job-switcher-read-failed"
        />
      )}
      {loaded && options.length === 0 ? (
        <EmptyState
          frame={false}
          className="px-4 py-6"
          title={searching ? t("switcher.noMatches") : t("switcher.pendingEmpty")}
          // empty-action-none: The next step is to edit the query in this combobox.
          action={null}
          data-testid={searching ? "job-switcher-no-matches" : "job-switcher-pending-empty"}
        />
      ) : null}
      <div className="border-border-soft border-t pt-3">
        <DialogClose asChild>
          <Link
            to="/jobs"
            data-testid="job-switcher-all-jobs"
            className={cn(STANDALONE_LINK_CLASSES, "text-meta")}
          >
            {t("switcher.allJobsDoor")}
          </Link>
        </DialogClose>
      </div>
    </div>
  );
}
