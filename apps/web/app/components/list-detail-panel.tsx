import { listDetailPanelPausedPoint } from "@matchwire/edition";
import type { CandidateProposalDecision, EmployerDecision } from "@matchwire/schema";
import {
  Fragment,
  type KeyboardEvent,
  type ReactNode,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import {
  UNSAFE_DataRouterContext,
  useFetcher,
  useFetchers,
  useLocation,
  useNavigate,
  useNavigation,
  useRevalidator,
  useSearchParams,
} from "react-router";
import type { AdvanceVerdict } from "../employer-decisions.server";
import { useDeviceTimeZone } from "../lib/use-device-time-zone";
import { CandidateAvatar } from "./candidate-avatar";
import type { CandidateRoomPausedView, CandidateRoomView } from "./candidate-room/types";
import type { JobConditionRowView } from "../lib/job-condition-rows";
import {
  AdvanceContext,
  type CandidacyTransitionRow,
  ScheduleContext,
  StaffDecisionDoor,
  StaffNotMineBanner,
} from "./decision-detail/staff-context";
import { DecisionFold, type DecisionFoldView } from "./decision-detail/decision-fold";
import { RoomFormEnvProvider, roomSending } from "./candidate-room/form-env";
import { RoomBodySections } from "./candidate-room/body-sections";
import {
  RoomHandsCard,
  type RoomPostData,
  RoomProposeCard,
  useHandToast,
  useProposalToast,
} from "./candidate-room/hands-card";
import { RoomMatchCard } from "./candidate-room/match-card";
import {
  advanceNextState,
  AdvanceVerdictLine,
  EmployerDecisionCard,
} from "./employer-decision-card";
import { JobReferenceTrigger } from "./job-reference-env";
import { JobReferenceHost } from "./job-reference-panel";
import { employerDecisionKindLabels } from "./employer-journey-labels";
import { candidacyStateLabel } from "./candidacy-labels";
import {
  armDecisionAckRevalidation,
  disarmDecisionAckRevalidation,
} from "../lib/selection-revalidate";
import { seatPanelDoors } from "../lib/panel-door";
import { changesPanelAlone, isPanelHandMove, panelHandMoveState } from "../lib/panel-hand-move";
import { newRereadWatch, owesRereadAfter } from "../lib/reread-debt";
import { endTimedReread } from "../lib/timed-reread";
import {
  beginPanelMeasure,
  discardPanelMeasures,
  endPanelMeasure,
  PANEL_LATENCY_BUDGET_MS,
  usePendingGrace,
} from "./panel-latency";
import {
  PANEL_PARAM,
  type PanelGrammar,
  type PanelKind,
  type PanelSelection,
  panelCanonicalHref,
  panelFetchHref,
  panelOpenHref,
  panelValueOf,
  parsePanelValue,
  STAFF_PANEL_GRAMMAR,
  searchWithPanel,
} from "./panel-params";
import { FragmentPoint } from "./fragment-point";
import { Banner } from "./ui/banner";
import { Button } from "./ui/button";
import { useKeptHand } from "./ui/kept-hand";
import { Spinner } from "./ui/icons";
import { overlayDoorNow } from "./ui/overlay-close-focus";
import { resolveOverlayOpenFocusTarget } from "./ui/overlay-open-focus";
import { ReadFailedBanner } from "./ui/read-failed-banner";
import {
  SLIDE_OVER_HEADER_WIDE_ONLY_CLASSES,
  SlideOver,
  SlideOverContent,
  SlideOverHeader,
  SlideOverTitle,
} from "./ui/slide-over";
import { useHeardReadFailure } from "../lib/timed-read-failure";
import { isReadFailed, type ReadFailed, type TransportFailed } from "../lib/transport-failure";
import { useSendFailedInPlace } from "../lib/use-send-failed";
import { SendFailedBanner } from "./ui/send-failed-banner";

/**
 * The list-over-detail panel kernel: ONE SlideOver whose `open`
 * derives from the host URL's `?panel=` value and whose content is the
 * EXISTING standalone detail loaders read through per-target keyed fetchers —
 * `/candidates/:personId(?job=)` for a candidate, `/org/decisions/:kind/:ref`
 * for a decision. No panel-only read route exists (single origin), the
 * fetcher read records nothing (both loaders are deliberate-navigation
 * reads, ADR-0072), and selection-only URL moves re-run no host loader
 * (`shouldRevalidate`) — so walking the queue fuels no
 * navigation scrim.
 *
 * Walk order = the host's visible rows (D-235): the host passes, per
 * kind, the VALUE of every door it draws for that kind, in display order,
 * deduplicated — a door whose value the host left out of its rows opens as
 * —/N, while a row without a door (a blind evaluate's subject) only adds to
 * N; prev/next (and `j`/`k`, dead inside editable targets) replace the
 * `panel` value; ends disable. A target that vanished from the rows (decided
 * elsewhere) keeps its last known index — the counter shows —/N and next
 * walks to the row now at that slot; a deep link to a value outside the
 * rows reads the same way. An
 * in-panel decision confirms → auto-advance to the next row at confirm
 * time, or close when none remains. Display-only: no fold, no
 * predicate — band material arrives computed (the room loader's
 * assessment+reading pair, the list rows' advanceVerdicts, or the fetched
 * detail's verdict).
 *
 * A read that never reached the server's answer arrives as `ReadFailed`
 * (the detail routes' `clientLoader`, D-295) and stops here: the kernel
 * keeps the shown target's last real answer and hands the hosts only that,
 * so no renderer ever draws a failure as content. With nothing to show the
 * body says so where the content would be and offers the read again; over
 * content already shown it says so in the header band's notice seat, pinned
 * with the band, and the content stays as it is. A hand's refusal and a send
 * cut off are said in that same seat, for as long as the person stays on the
 * target they stood on when it was said.
 * A neighbour's failed prefetch says nothing — nobody asked for that target
 * yet — and is read again, once, on arriving there. A re-read the page's
 * clock started says nothing over content either, and draws no notice anew
 * over one already standing (`heardReadFailure`).
 *
 * A person's own step or close shows at the press (D-383). The kernel draws
 * the selection the hand asked for at once and holds it as `localMove`; the
 * URL follows — at once when the router shows no read in flight, and when the
 * reads return otherwise. The move is kept off the router while a read is
 * out because a move started then picks the read up and waits on it
 * (`selection-revalidate.ts`, "NO consult at all"), and a second move that
 * interrupts such a one can leave the read "loading" in the router for good
 * (react-router 8.5.1: the write's own pass lowers the flag that would have
 * made the second move pick it up again), where it would hold every later
 * ack's move. A hand's move the router IS waiting on — sent while a write was
 * still going out, or pressed over another move — is drawn at its destination
 * too. Every reader of "the selection" in this file
 * reads that one value (`shown`), never the URL beside it: a reader left on
 * the URL sees a panel just closed as a value still standing and acts on it.
 * The person's hands mark their move (`panel-hand-move.ts`) and the root
 * scrim leaves it alone; the ack's automatic move is unmarked.
 *
 * A row's door on the list takes the same seat while a hand's move is still
 * waiting here, or while reads are on their way back (D-390): the kernel
 * hears the press on the page, draws that row at once and sends the door's
 * own move — a push, one history step, unmarked like the link's — when the
 * reads return. Left to the link, that move would replace the hand still
 * waiting, pick the reads up and wait on them under the scrim. With neither
 * a hand waiting nor such reads out, the door is the link's, as it always was.
 */

/** The candidate detail loader's data, structurally (`{ metaTitle, view }`) — the paused arm is the zero-credit fold. */
interface CandidatePanelData {
  metaTitle: string;
  view: CandidateRoomView | CandidateRoomPausedView | null;
}

/** The decision detail loader's staff arm, structurally (the panel's reads only). */
type DecisionPanelView =
  | {
      kind: EmployerDecision["kind"];
      decision: EmployerDecision;
      verdict?: AdvanceVerdict | null;
      selfRequested?: boolean;
      /** The advance arm's candidacy history. */
      transitions?: CandidacyTransitionRow[];
      /** Registered conditions for advancement. */
      conditions?: JobConditionRowView[] | null;
    }
  /** A settled ref whose subject is still readable — the R4 fold, no actions. */
  | { kind: "fold"; fold: DecisionFoldView };

interface DecisionPanelData {
  realm: "staff" | "candidate";
  isAddressee?: boolean;
  /** The staff read's viewer role (D-191): the settled fold draws no history door for an evaluator. */
  isEvaluator?: boolean;
  timeZone?: string | null;
  view: DecisionPanelView | null;
}

type PanelFetcherData = CandidatePanelData | DecisionPanelData;

function isDecisionData(data: PanelFetcherData): data is DecisionPanelData {
  return "realm" in data;
}

/** The kernel's opaque read answer — each host narrows it to its own loader shape. */
export type PanelAnswer = object;

/** The selector of the walk's opening focus: Previous while it can be pressed, else Next. */
const PANEL_WALK_FOCUS_SELECTOR =
  "[data-testid='panel-prev']:enabled, [data-testid='panel-next']:enabled";

function panelWalkFocusTarget(panel: HTMLElement): HTMLElement | null {
  return panel.querySelector<HTMLElement>(PANEL_WALK_FOCUS_SELECTOR);
}

/** The in-panel write channel: actions answer JSON and `useNavigation` never moves. */
type PanelPostFetcher = ReturnType<
  typeof useFetcher<{ ok: true } | { error: string; field?: "detail" } | TransportFailed>
>;

/** The target a post was sent for: its panel value and the read answer standing at the send. */
export interface PanelSentFor {
  value: string;
  data: PanelAnswer;
}

/** The kernel material a host's renderers may draw on. */
interface PanelHostEnv {
  /** The page's search parameters as the panel is drawn — ahead of the URL while a hand's move waits. */
  search: string;
  candidateJobId?: string;
  /** The host accepts `candidate` selections — a card's person door may step this panel over. */
  candidateAccepted: boolean;
  advanceVerdicts?: Record<string, AdvanceVerdict>;
  postFetcher: PanelPostFetcher;
  /** The body calls this at a decide ack — the kernel auto-advances or closes. */
  onDecided: () => void;
  /**
   * The surface's hold for a proposal item whose last row was answered
   * interested: the list beneath keeps the item with its chat
   * door while the kernel advances.
   */
  onProposalSettled?: (decision: CandidateProposalDecision) => void;
}

/**
 * The realm adapter: ONE kernel, and each hosting surface injects its
 * realm's `?panel=` grammar plus header/body renderers. The walk, the keyed
 * fetcher cache, ±1 prefetch, the latency budget, measures, Esc layering
 * and focus return stay kernel-shared — a second kernel must never exist.
 */
export interface ListDetailPanelHost {
  grammar: PanelGrammar;
  /**
   * Names the panel in every scene: until the subject answers — pending, not
   * read, not found — the title says the kind of thing the selection opened.
   */
  renderHeader: (
    selection: PanelSelection,
    data: PanelAnswer | undefined,
    env: PanelHostEnv,
  ) => ReactNode;
  renderBody: (selection: PanelSelection, data: PanelAnswer, env: PanelHostEnv) => ReactNode;
  /** The reference supply derived from the ANSWERING data; null = no supply. */
  referenceJobIdOf: (data: PanelAnswer, candidateJobId?: string) => string | null;
  /**
   * The realm's completion announcer for the kernel's post fetcher:
   * drawn ONCE outside the keyed body, open or closed, with the target the
   * hand was sent for — so a walk or a close before the answer lands never
   * changes whose name the toast says, and never silences it. A host with
   * no hands leaves it unset.
   */
  renderAnnouncer?: (sentFor: PanelSentFor | null, env: PanelHostEnv) => ReactNode;
  /**
   * The realm whose DECISION paths the host reads — the panel read and the
   * link to the full page. The candidate host reads `/decisions/…`; the staff hosts leave
   * it unset and read `/org/decisions/…`.
   */
  decisionRealm?: "candidate";
}

export interface ListDetailPanelProps {
  /** Which selection kinds this surface accepts (R1 per-surface acceptance). */
  accept: readonly PanelKind[];
  /** Walk rows per kind — panel VALUES in the surface's visible order (R4). */
  rows: Partial<Record<PanelKind, readonly string[]>>;
  /** The surface's `?job=` context for candidate panels (R3 — the surface decides). */
  candidateJobId?: string;
  /** The decision rows' verdict material the list already holds. */
  advanceVerdicts?: Record<string, AdvanceVerdict>;
  /** The surface's realm adapter; the staff surfaces keep the default. */
  host?: ListDetailPanelHost;
  /** The surface's hold for a settled proposal item (`PanelHostEnv.onProposalSettled`). */
  onProposalSettled?: (decision: CandidateProposalDecision) => void;
}

/**
 * The walk targets for one value inside the visible rows (R4). A vanished
 * value (decided in another tab) anchors on its LAST KNOWN index: the row
 * now occupying that slot is the former next row, so `next` points there
 * and the counter shows —/N.
 */
export function walkTargets(
  rows: readonly string[],
  value: string | null,
  lastKnownIndex: number,
): { liveIndex: number; prevValue: string | undefined; nextValue: string | undefined } {
  const liveIndex = value === null ? -1 : rows.indexOf(value);
  const isValuePresent = liveIndex >= 0;
  const anchorIndex = isValuePresent ? liveIndex : lastKnownIndex;
  const nextValue = isValuePresent ? rows[liveIndex + 1] : rows[anchorIndex];
  const prevValue = anchorIndex > 0 ? rows[anchorIndex - 1] : undefined;
  return { liveIndex, prevValue, nextValue };
}

/**
 * One fetcher key per walk target: a key can only ever hold its own
 * target's answer (attribution is structural), the data survives while any
 * holder keeps the key mounted. The ±1 window and the first surviving
 * automatic successor retain their keys; all others leave with their last
 * holder — memory stays bounded. The key omits
 * the surface's `candidateJobId` deliberately: every hosting surface pins
 * ONE job context for its lifetime, so a value never aliases two contexts;
 * a surface with a mutable job filter would need the context in the key.
 */
function panelFetcherKey(value: string | null): string {
  return value === null ? "panel:closed" : `panel:${value}`;
}

/**
 * Invisible holder pinning one target's keyed fetcher. React keys these by
 * target VALUE, so a walk step hands a still-mounted holder from one role
 * (next) to another (current) and the router's fetcher ref count never
 * reaches zero mid-step — re-keying the role hooks alone would drop the
 * data during the cleanup→setup gap of a single commit.
 */
function PanelTargetHolder({ value }: { value: string }) {
  useFetcher({ key: panelFetcherKey(value) });
  return null;
}

/**
 * Invisible holder of one read the router shows in flight, by the router's
 * own key — a panel target's, the job reference's, a card's window. A hand's
 * move redraws the panel at the press, and what it unmounts may be the last
 * holder of a read still out. The router skips a read nobody holds when a
 * write or a pass interrupts the reads in flight, and that read then stays
 * "loading" in the router for good, where it would hold every later ack's
 * move. So the kernel holds each read for exactly as long as the router
 * shows it in flight; a read that returned leaves with its last real holder.
 */
function InFlightReadHolder({ fetcherKey }: { fetcherKey: string }) {
  useFetcher({ key: fetcherKey });
  return null;
}

function isEditableTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable ||
      target.tagName === "INPUT" ||
      target.tagName === "TEXTAREA" ||
      target.tagName === "SELECT")
  );
}

/**
 * A key pressed in an open menu is the menu's: a letter there is its
 * typeahead. The menu's content is portaled, but its keys still bubble to
 * the panel through the React tree.
 */
function isInMenu(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest("[role='menu']") !== null;
}

export function ListDetailPanel({
  accept,
  rows,
  candidateJobId,
  advanceVerdicts,
  host = STAFF_PANEL_HOST,
  onProposalSettled,
}: ListDetailPanelProps) {
  const { t } = useTranslation("common");
  const [, setSearchParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const navigation = useNavigation();
  const revalidator = useRevalidator();
  const router = useContext(UNSAFE_DataRouterContext)?.router;

  // Where the router is moving to, when that move is a panel hand's — marked,
  // and changing only `?panel=` on this page: the selection drawn is the
  // destination's, at once, and the root scrim leaves the same move alone.
  // Any other move is drawn when it lands: a host's door, the ack's own, a
  // move behind a submission, to another page, or with another tab or page
  // of the list.
  const pendingMove =
    navigation.state === "loading" &&
    navigation.formMethod === undefined &&
    isPanelHandMove(location, navigation.location, navigation.location.state)
      ? navigation.location
      : null;
  // The selection a hand of this kernel asked for, drawn before the URL
  // holds it: `panel` over the URL's `over`. It stands for the location it was
  // pressed on. That location is known twice — as the router had it at the
  // press (`from`) and as React had drawn it (`drawnFrom`), which can be a
  // landing behind — and the move stands on either, so neither a render
  // catching up nor an effect running ahead of one drops it.
  //
  // When something else lands first, the URL speaks again — with one
  // exception. A host's own move made meanwhile (a row's checkbox, a filter)
  // rebuilds the search from the URL it sees, and that URL still names the
  // panel the hand just left: landing, it would bring a closed panel back.
  // Such a landing keeps `?panel=` as it was and changes something else — or
  // changes nothing and came behind a submission (a page form answered in
  // place) — and the hand stands across it. A landing that changes `?panel=`,
  // or a plain move that changes nothing at all (the door of the very row
  // that was closed), is a later word on the selection, and the hand yields
  // to it.
  //
  // A panel hand's move the router is waiting on started later, or is this
  // one on its way, and is read first.
  // `push` is a door's move (one history step); a hand's replaces.
  const [localMove, setLocalMove] = useState<{
    panel: string | null;
    over: string | null;
    from: string;
    drawnFrom: string;
    push: boolean;
  } | null>(null);
  const drawnLocationRef = useRef(location);
  // Whether the last commit drew the router waiting on a submission. A
  // landing is judged against it in the render that first shows it; a
  // submission that lands without ever being drawn as pending reads as a
  // plain move.
  const drawnPendingSubmissionRef = useRef(false);
  const carriedOver =
    localMove !== null &&
    drawnLocationRef.current.key !== location.key &&
    (drawnLocationRef.current.key === localMove.from ||
      drawnLocationRef.current.key === localMove.drawnFrom) &&
    drawnLocationRef.current.pathname === location.pathname &&
    new URLSearchParams(location.search).get(PANEL_PARAM) === localMove.over &&
    (drawnPendingSubmissionRef.current ||
      new URLSearchParams(location.search).toString() !==
        new URLSearchParams(drawnLocationRef.current.search).toString());
  const standingMove =
    localMove !== null &&
    (localMove.from === location.key || localMove.drawnFrom === location.key || carriedOver)
      ? localMove
      : null;
  useEffect(() => {
    // The hand carried over a landing stands on the landed location from here.
    if (carriedOver && localMove !== null) {
      setLocalMove({ ...localMove, from: location.key, drawnFrom: location.key });
    }
    drawnLocationRef.current = location;
    drawnPendingSubmissionRef.current =
      navigation.state !== "idle" && navigation.formMethod !== undefined;
  }, [carriedOver, localMove, location, navigation.state, navigation.formMethod]);
  const shownSearchParams =
    pendingMove !== null
      ? new URLSearchParams(pendingMove.search)
      : standingMove !== null
        ? searchWithPanel(new URLSearchParams(location.search), standingMove.panel)
        : new URLSearchParams(location.search);
  // One spelling of the shown search, for the kernel's own comparisons: the
  // URL's can be the same parameters written another way.
  const shownSearch = shownSearchParams.toString();
  const shownState =
    pendingMove !== null ? pendingMove.state : standingMove !== null ? null : location.state;

  const rawPanelValue = shownSearchParams.get(PANEL_PARAM);
  const parsed = parsePanelValue(rawPanelValue, host.grammar);
  const selection = parsed !== null && accept.includes(parsed.kind) ? parsed : null;
  const value = selection === null ? null : panelValueOf(selection);
  const open = selection !== null;
  const kindRows: readonly string[] = selection === null ? [] : (rows[selection.kind] ?? []);
  const [recoveryDismissed, setRecoveryDismissed] = useState(false);
  const recoveryCarried =
    typeof shownState === "object" &&
    shownState !== null &&
    "mwPanelInvalid" in shownState &&
    shownState.mwPanelInvalid === true;
  const invalidValue = rawPanelValue !== null && selection === null;
  const invalidRecovery = !recoveryDismissed && (invalidValue || recoveryCarried);

  // The repair reads the shown selection like every other reader here: after
  // a close the URL still names the panel that was just closed until it
  // catches up, and a repair judged on the URL would act on a selection
  // nobody is looking at.
  useEffect(() => {
    if (!invalidValue) return;
    const repaired = searchWithPanel(new URLSearchParams(shownSearch), null).toString();
    navigate(`${location.pathname}?${repaired}`, {
      replace: true,
      preventScrollReset: true,
      state: { mwPanelInvalid: true },
    });
  }, [invalidValue, location.pathname, navigate, shownSearch]);

  // The opening door, captured on the closed→open TRANSITION during render —
  // React commits this render before Radix's focus trap moves focus, so the
  // activeElement here IS the door. A deep-link landing has none (`body`),
  // and neither has a link that arrived with the panel open (the navigation
  // scrim held focus). The close restores it (see onCloseAutoFocus below).
  const openerRef = useRef<HTMLElement | null>(null);
  const prevOpenRef = useRef(false);
  if (open && !prevOpenRef.current) {
    // SSR renders a deep-linked panel already open — no document, no opener.
    openerRef.current = typeof document !== "undefined" ? overlayDoorNow() : null;
  }
  prevOpenRef.current = open;

  // R4's vanished-target memory: while the value is present its index is
  // remembered; a value no longer in the rows keeps walking from that slot.
  const lastIndexRef = useRef(0);
  const { liveIndex, prevValue, nextValue } = walkTargets(kindRows, value, lastIndexRef.current);
  const isValuePresent = liveIndex >= 0;
  if (isValuePresent) lastIndexRef.current = liveIndex;
  // Automatic decisions follow identities, not the vanished row's old index:
  // a refresh can remove several earlier answers before this ack arrives.
  // Keep the observed successors until this selection leaves; manual walking
  // keeps R4's separate last-index rule above.
  // Null means the target has never appeared in this list (a deep link),
  // which retains the existing last-index fallback. An observed empty tail
  // instead means this was the last row and must close.
  const successorsRef = useRef<{ value: string | null; rows: readonly string[] | null }>({
    value: null,
    rows: null,
  });
  if (isValuePresent) {
    successorsRef.current = { value, rows: kindRows.slice(liveIndex + 1) };
  } else if (successorsRef.current.value !== value) {
    successorsRef.current = { value, rows: null };
  }

  // The reads in flight as the router itself shows them — never as React has
  // drawn them, which can be a commit behind.
  const routerReadInFlight = () => {
    for (const fetcher of router?.state.fetchers.values() ?? []) {
      if (fetcher.state !== "idle" && fetcher.formMethod === undefined) return true;
    }
    return false;
  };
  // Whether a hand's move should wait here instead of on the router. The
  // router carries a read in flight on a move only while its revalidation
  // flag is up, and the flag is private; what raises it shows: a pass that is
  // out, or a write that was answered and is re-reading. Those reads are
  // already on their way back, so the move waits for them here. With neither,
  // a move leaves the reads alone and lands at once (a walk over a neighbor
  // still warming). A write still being SENT is the other case the flag is
  // up, and there the move goes to the router now: the send cancelled the
  // reads in flight and nothing reads them again before the answer but a
  // move — the cold row walked to would stay blank until then. That move is
  // drawn at its destination all the same, and marked, so no scrim.
  const readsRideAMove = (whileSending: boolean) => {
    const live = router?.state;
    if (live === undefined) return false;
    let flagUp = live.revalidation !== "idle";
    let readOut = false;
    for (const fetcher of live.fetchers.values()) {
      if (fetcher.state === "idle") continue;
      if (fetcher.formMethod === undefined) readOut = true;
      else if (whileSending || fetcher.state === "loading") flagUp = true;
    }
    return flagUp && readOut;
  };
  const moveShouldWaitForReads = () => readsRideAMove(false);
  // The same question for the ack's automatic move, asked at the instant it
  // would go. It differs from a hand's in two places. A write still being
  // sent counts too: a hand's move goes to the router then because it is
  // drawn at its destination and marked; the automatic move is neither, so a
  // read it carried would put the scrim over the list. And a move the router
  // is already waiting on is a person's — the automatic move would take its
  // place.
  const autoMoveShouldWait = () =>
    router !== undefined && (router.state.navigation.state !== "idle" || readsRideAMove(true));
  // Steps and close REPLACE (the walk leaves no history trail; open is the
  // host door's push) and never move scroll (R1). They start from the shown
  // selection, so a second press before the URL caught up counts from what
  // is on screen. `hand` marks the person's own move for the root scrim; the
  // ack's automatic move goes unmarked.
  const sentMoveRef = useRef<object | null>(null);
  // The move drawn here that the router has not been handed yet.
  const unsentMove =
    standingMove !== null && sentMoveRef.current !== standingMove ? standingMove : null;
  const sendMove = (params: URLSearchParams, hand: boolean, push = false) => {
    setSearchParams(params, {
      replace: !push,
      preventScrollReset: true,
      ...(hand && { state: panelHandMoveState() }),
    });
  };
  const setPanel = (next: string | null, hand: boolean) => {
    // A hand pressed while reads are on their way back is drawn here and
    // now, and waits for them before it touches the router (the effect below
    // sends it). Every other move goes to the router at once and is drawn
    // when it lands, as it always was — a few milliseconds, with nothing to
    // wait on: a hand with no such read out, and the ack's move, which its own
    // hold sends at the moment no read is out. A hand pressed over a move the
    // router is still waiting on replaces that move now (waiting for it to
    // land would hand the selection back to the URL it brings) and is drawn
    // as the move the router waits on.
    const live = router?.state;
    const target = searchWithPanel(shownSearchParams, next);
    if (
      live !== undefined &&
      live.navigation.state === "idle" &&
      target.toString() === new URLSearchParams(live.location.search).toString()
    ) {
      // Back where the URL already is (a step out and back before it caught
      // up): nothing to send. A move to the URL the router is on would read
      // as a re-read of the page, not as a selection move.
      setLocalMove(null);
      return;
    }
    const waits =
      hand && live !== undefined && live.navigation.state === "idle" && moveShouldWaitForReads();
    if (waits) {
      setLocalMove({
        panel: next,
        over: new URLSearchParams(live.location.search).get(PANEL_PARAM),
        from: live.location.key,
        drawnFrom: location.key,
        // A step over a door not yet sent is still that door's one entry.
        push: next !== null && unsentMove?.push === true,
      });
      return;
    }
    sendMove(target, hand);
    // A hand's move still waiting to be sent is behind this one now, and
    // never goes out.
    sentMoveRef.current = localMove;
  };
  // The walk's hand pressed with the focus on it keeps the focus once the
  // walk reaches the first or last row (D-395's shape): the person keeps
  // their place, `k` / `j` still walk from it, and the next Tab goes on.
  const { kept: keptStep, keep: keepStep, release: releaseStep } = useKeptHand<"prev" | "next">();
  const step = (target: string | undefined) => {
    if (target === undefined) return;
    beginPanelMeasure("mw:panel:step");
    setPanel(target, true);
  };
  // A row's door (D-390). The doors are the hosts' own, drawn beside this
  // kernel, so a link's press is heard on the page, before the link acts on
  // it — a plain press of a link outside the panel (the panel's own doors are
  // hands already) — and a door that is no link asks through
  // `panel-door.ts`. A door stays on this page, changes `?panel=` alone and
  // names a selection this surface accepts. While a move drawn here has not
  // gone out, or reads are on their way back, the kernel takes it: the row is
  // drawn now, and the door's push follows the reads. Any other door is left
  // to move itself.
  const contentRef = useRef<HTMLDivElement | null>(null);
  const takeDoorRef = useRef<(to: { pathname: string; search: string }) => boolean>(() => false);
  takeDoorRef.current = (to) => {
    const live = router?.state;
    if (live === undefined || live.navigation.state !== "idle") return false;
    if (!changesPanelAlone(live.location, to)) return false;
    const pressed = new URLSearchParams(to.search).get(PANEL_PARAM);
    const door = parsePanelValue(pressed, host.grammar);
    if (pressed === null || door === null || !accept.includes(door.kind)) return false;
    if (unsentMove === null && !moveShouldWaitForReads()) return false;
    const over = new URLSearchParams(live.location.search).get(PANEL_PARAM);
    // The door of the row the URL still names (closed a moment ago, the close
    // not yet sent): the URL already reads this way, and nothing goes out.
    setLocalMove(
      pressed === over
        ? null
        : { panel: pressed, over, from: live.location.key, drawnFrom: location.key, push: true },
    );
    return true;
  };
  useEffect(() => {
    const onClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0) return;
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const link = event.target instanceof Element ? event.target.closest("a[href]") : null;
      if (!(link instanceof HTMLAnchorElement)) return;
      if ((link.target !== "" && link.target !== "_self") || link.hasAttribute("download")) return;
      if (link.origin !== window.location.origin) return;
      if (contentRef.current?.contains(link) === true) return;
      if (takeDoorRef.current(link)) event.preventDefault();
    };
    document.addEventListener("click", onClick, true);
    const unseat = seatPanelDoors((href) => {
      const to = new URL(href, window.location.origin);
      return takeDoorRef.current(to);
    });
    return () => {
      document.removeEventListener("click", onClick, true);
      unseat();
    };
  }, []);

  // The content read: the standalone detail loaders through per-target
  // keyed fetchers. A warm key renders synchronously on a step; a cold key
  // can never show the previous target's content (the key IS the target).
  const readFetcher = useFetcher<PanelAnswer | ReadFailed>({ key: panelFetcherKey(value) });
  const nextFetcher = useFetcher<PanelAnswer | ReadFailed>({
    key: panelFetcherKey(nextValue ?? null),
  });
  const prevFetcher = useFetcher<PanelAnswer | ReadFailed>({
    key: panelFetcherKey(prevValue ?? null),
  });
  const detailHref =
    selection === null ? null : panelFetchHref(selection, candidateJobId, host.decisionRealm);
  const answer = open ? readFetcher.data : undefined;
  // `useFetcher` follows a changed key one render pass late: on the pass
  // that first sees a new target it still returns the previous key's fetcher,
  // then re-renders at once. That pass is discarded, but a ref written during
  // it would keep the previous target's answer under the new target's name —
  // so the refs below are written only on a pass whose fetcher is the
  // target's own. The mirror changes in the same re-render as the hook's key.
  const [boundValue, setBoundValue] = useState(value);
  const answerIsTargets = boundValue === value;
  if (!answerIsTargets) setBoundValue(value);
  // The failure this arrival found already standing on the key — a prefetch
  // that failed while the person was on a neighbour. Nobody was told of it,
  // so arriving reads the target again (below) and it is never the failure
  // the body speaks for. Written during render like `openerRef`.
  const arrivalRef = useRef<{ value: string | null; stale: ReadFailed | null }>({
    value: null,
    stale: null,
  });
  if (answerIsTargets && arrivalRef.current.value !== value) {
    arrivalRef.current = { value, stale: isReadFailed(answer) ? answer : null };
  }
  // A key holding an answer is never re-loaded on arrival; one holding only
  // a failed read is, once (the effect runs per arrival).
  // biome-ignore lint/correctness/useExhaustiveDependencies: detailHref is the load target's full identity; the fetcher handle is render-stable state
  useEffect(() => {
    if (detailHref === null) return;
    if (readFetcher.state !== "idle") return;
    if (readFetcher.data !== undefined && !isReadFailed(readFetcher.data)) return;
    void readFetcher.load(detailHref);
  }, [detailHref]);
  // The shown target's last real answer: a later read that fails answers
  // `ReadFailed` in its place on the fetcher, and what is on screen stays.
  const shownRef = useRef<{ value: string | null; data: PanelAnswer | undefined }>({
    value: null,
    data: undefined,
  });
  if (answerIsTargets) {
    if (shownRef.current.value !== value) shownRef.current = { value, data: undefined };
    if (answer !== undefined && !isReadFailed(answer)) shownRef.current = { value, data: answer };
  }
  const data = open && shownRef.current.value === value ? shownRef.current.data : undefined;
  const reading = readFetcher.state !== "idle";
  // A re-read the page's clock started is nobody's press: over content it is
  // not spoken for, and over a failure already spoken it draws nothing anew.
  const heard = useHeardReadFailure(
    answerIsTargets && answer !== arrivalRef.current.stale ? answer : undefined,
    { scope: value ?? "", hasContent: data !== undefined, settled: answerIsTargets && !reading },
  );
  const readFailure = heard.failure;
  const ready = open && !reading && data !== undefined;
  // The read again arrived and the Banner left with the pressed button: the
  // focus goes where an opening puts it (D-293), unless the person moved it
  // to another control meanwhile. A press belongs to the target it was for.
  const retriedRef = useRef(false);
  const retriedForRef = useRef<string | null>(null);
  if (retriedForRef.current !== value) retriedRef.current = false;
  retriedForRef.current = value;
  const retryRead = () => {
    if (detailHref === null || reading) return;
    retriedRef.current = true;
    heard.press();
    void readFetcher.load(detailHref);
  };
  const failureStands = readFailure !== null;
  useEffect(() => {
    if (failureStands || !retriedRef.current) return;
    retriedRef.current = false;
    const panel = contentRef.current;
    if (panel === null) return;
    const focused = document.activeElement;
    if (focused !== null && focused !== document.body && focused !== panel) return;
    resolveOverlayOpenFocusTarget(panel, panelWalkFocusTarget).focus({ preventScroll: true });
  }, [failureStands]);

  // Adjacency prefetch, next before prev, only once the current target
  // answered — the neighbor reads hit the same no-record detail loaders, so
  // warming them adds no exposure row.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the fetcher handles are render-stable state; data-holding keys are skipped inside
  useEffect(() => {
    if (!ready) return;
    for (const [neighborValue, neighborFetcher] of [
      [nextValue, nextFetcher],
      [prevValue, prevFetcher],
    ] as const) {
      if (neighborValue === undefined) continue;
      if (neighborFetcher.data !== undefined || neighborFetcher.state !== "idle") continue;
      const neighbor = parsePanelValue(neighborValue, host.grammar);
      if (neighbor === null) continue;
      void neighborFetcher.load(panelFetchHref(neighbor, candidateJobId, host.decisionRealm));
    }
  }, [ready, nextValue, prevValue, candidateJobId]);

  // Both neighbors hold data (ends excuse their absent side).
  const neighborsWarm =
    ready &&
    (nextValue === undefined || nextFetcher.data !== undefined) &&
    (prevValue === undefined || prevFetcher.data !== undefined);

  // Progress discipline: within the budget a cold target shows nothing
  // (blank + aria-busy); only overdue reads confess with the Spinner.
  // A read known not to have arrived is not pending: no Spinner beside the Banner.
  const pendingOverdue = usePendingGrace(open && data === undefined && readFailure === null, value);

  // A transition measure ends at the first commit that SHOWS the new
  // target's content (header and body land together) — content presence,
  // not fetcher idleness, so a post-ack revalidation of an already-warm
  // target never inflates the measure.
  const dataPresent = data !== undefined;
  // biome-ignore lint/correctness/useExhaustiveDependencies: `value` is the trigger, not a read — switching target while data stays present must still end the measure.
  useLayoutEffect(() => {
    if (!dataPresent) return;
    endPanelMeasure("mw:panel:step");
    endPanelMeasure("mw:panel:advance");
  }, [dataPresent, value]);
  // A step that landed on a read that did not arrive measured nothing: its
  // mark must not close against the content a later read-again brings.
  useLayoutEffect(() => {
    if (failureStands && !dataPresent) discardPanelMeasures();
  }, [failureStands, dataPresent]);
  // Opening or closing is a transition boundary: an unfinished mark from a
  // previous panel life must not close against this one's first commit.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `open` is the boundary this effect exists to observe, not a value it reads.
  useEffect(() => {
    discardPanelMeasures();
    return () => discardPanelMeasures();
  }, [open]);

  // Selection navigation can cancel the action's list refresh. Revalidate after the
  // acknowledgement lands so the refresh cannot delay navigation or show the overlay.
  // Keep the request pending until it settles at the same router location key. If another
  // selection replaced it on this page, retry once the router rests. A different page
  // loads its own lists (D-374).
  const [ackRefresh, setAckRefresh] = useState<{
    pathname: string;
    search: string | null;
    out: boolean;
  } | null>(null);
  // The same debt for a re-read this kernel did not ask for (D-387): a write
  // anywhere on the page whose list re-read a selection move aborted on
  // landing, and reads a move was carrying when another move replaced it —
  // the router keeps those "loading" for good, and the panel opened on one
  // never shows it. Read off the router's own updates (`reread-debt.ts`),
  // so a host's door, back and forward owe it like the kernel's own moves. It
  // joins a debt already standing and is paid by the one pass below.
  useEffect(() => {
    if (router === undefined) return;
    const watch = newRereadWatch();
    let seen = router.state;
    owesRereadAfter(watch, seen, seen);
    return router.subscribe((state) => {
      const owes = owesRereadAfter(watch, seen, state);
      seen = state;
      if (!owes) return;
      const pathname = state.location.pathname;
      setAckRefresh((owed) => owed ?? { pathname, search: null, out: false });
    });
  }, [router]);
  const askedDebtRef = useRef<object | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the armed pass is driven by revalidator.state; depending on the revalidate identity or the router handle too would re-enter this effect on every router churn.
  useEffect(() => {
    if (ackRefresh === null) return;
    // A real navigation ran real loaders — nothing left to refresh.
    if (location.pathname !== ackRefresh.pathname) {
      setAckRefresh(null);
      return;
    }
    if (ackRefresh.out) return;
    // The ack's replace navigation has not landed yet (advance and close
    // both change the search).
    if (ackRefresh.search !== null && shownSearch === ackRefresh.search) return;
    // A move drawn but not yet in the URL lands first: a pass asked now would
    // be cut by it and asked again, one list read more than the move costs.
    if (standingMove !== null) return;
    if (navigation.state !== "idle" || revalidator.state !== "idle") return;
    // Asked one microtask later, after every effect of this commit: the
    // commit that shows a cancelled pass back at idle is the same commit
    // that asks again, and an idle effect running after the arm (the one
    // below, the polling host's) disarms the pass it just armed. The
    // router's own consult has run by then, so the read still goes out
    // today (measured); a consult made any later in the pass would be
    // vetoed, and the latch's contract is one whole pass.
    queueMicrotask(() => {
      // One ask for one debt: a second commit can run this effect again
      // before the microtask of the first has marked the debt as out. And the
      // router has the last word on being at rest — a debt taken from its own
      // update can be drawn a commit ahead of the move that raised it.
      if (askedDebtRef.current === ackRefresh) return;
      if (router !== undefined && router.state.navigation.state !== "idle") return;
      askedDebtRef.current = ackRefresh;
      const asked = { ...ackRefresh, out: true };
      setAckRefresh((owed) => (owed === ackRefresh ? asked : owed));
      armDecisionAckRevalidation("ack");
      // This pass is the panel's, never the clock's: a beat that started since
      // the render above shares the router's pass with it, and its mark must
      // not answer for this one's failed read (`timed-reread.ts`).
      endTimedReread();
      const askedOn = router?.state.location;
      void revalidator.revalidate().then(() => {
        const settledOn = router?.state.location;
        const cut =
          askedOn !== undefined &&
          settledOn !== undefined &&
          settledOn.key !== askedOn.key &&
          settledOn.pathname === askedOn.pathname;
        // A later decision's own debt, if one was taken meanwhile, stands in
        // this one's place and waits for its own move.
        setAckRefresh((owed) => {
          if (owed !== asked) return owed;
          return cut ? { pathname: asked.pathname, search: null, out: false } : null;
        });
      });
    });
  }, [ackRefresh, location, shownSearch, standingMove, navigation.state, revalidator.state]);
  // The armed window closes when the refresh settles (idempotent at mount).
  useEffect(() => {
    if (revalidator.state === "idle") disarmDecisionAckRevalidation();
  }, [revalidator.state]);
  // The walk's warm state, exposed on the DOM for deterministic e2e waits:
  // the neighbors hold data AND no post-ack refresh is queued or running —
  // a last row has no neighbor to warm, so without the second half it would
  // read warm in the gap between the ack's landing and its refresh.
  const walkWarm = neighborsWarm && ackRefresh === null && revalidator.state === "idle";

  // The reads in flight right now: every fetcher the router shows mid-read
  // with no submission on it — the panel's own three and any window a host
  // keeps resident (chat, calendar, proposal options). Sends never count.
  // The hooks above already re-render the kernel on every router update, so
  // reading the whole fetcher map here adds no render.
  const fetchers = useFetchers();
  const readInFlight = fetchers.some(
    (fetcher) => fetcher.state !== "idle" && fetcher.formMethod === undefined,
  );
  // The same question put to the router itself. A card hears its answer
  // through the router's own store, which the router fills before React
  // commits the state that shows the reads that answer started. An ack heard
  // in that gap reads the fetchers of the render before it, finds none in
  // flight and moves with a read on board — the scrim the hold exists to
  // prevent (measured on react-router 8.5.1: 4 of 240 press-without-waiting
  // walks, the router showing the read 3–7 ms before the move; 0 of 230 on
  // 8.3.1). So the ack also asks the router (`routerReadInFlight`,
  // in `onDecided`), and so does the release of the hold below
  // (`autoMoveShouldWait`).

  // The move carries no read. A read still in flight at the ack — the
  // previous ack's refresh re-reading the residents, a neighbor's prefetch, a
  // resident window the write re-reads — would ride the selection move
  // unasked: the router re-reads a cancelled or mid-load fetcher on the next
  // navigation without consulting any predicate, and the navigation then
  // waits on it past the scrim's grace (`selection-revalidate.race.test.tsx`).
  // So the ack HOLDS the move while a read is in flight and moves the moment
  // none is: the write's revalidation settles every read it re-read in one
  // pass, which is also the instant the sender's window closes. A settled ack
  // moves at once, as before. The hold binds to the ack's location and to the
  // observed successor order: a person who moved meanwhile (walk, close,
  // another door, another page) keeps their move, and a next row still listed
  // stays the target even when the refreshed list dropped more than the
  // decided row — the aborted refresh never landed the earlier decision's
  // removal, so the last-known-index rule alone would skip a row.
  const [heldAdvance, setHeldAdvance] = useState<{
    pathname: string;
    search: string;
    successors: readonly string[] | null;
    fallbackNext: string | undefined;
  } | null>(null);
  // The budget clock starts at the move (the server round-trip and a hold
  // stay outside it) and only when a next subject exists — a close measures
  // nothing.
  const advance = (next: string | undefined) => {
    if (next !== undefined) {
      beginPanelMeasure("mw:panel:advance");
      setPanel(next, false);
    } else {
      setPanel(null, false);
    }
  };
  // Judged after every commit while a hold stands, with no dependency list
  // to keep: a read that starts and returns without ever being drawn still
  // ends in a router update, and that update's commit is the one that
  // releases.
  useEffect(() => {
    if (heldAdvance === null) return;
    if (location.pathname !== heldAdvance.pathname || shownSearch !== heldAdvance.search) {
      setHeldAdvance(null);
      return;
    }
    // The drawn half: a move this render shows pending, or a read it shows
    // in flight, keeps the hold. A person's move drawn pending keeps it even
    // once the router has landed that move: the commit that draws the landing
    // ends the hold on the lines above.
    if (navigation.state !== "idle" || readInFlight) return;
    // The router's half. This render shows every read back, and the next
    // subject is picked from the rows it drew, but the router can be a commit
    // ahead of it: a read started since — a resident window's, under a pass
    // or a write that went out in the same beat — would ride a move sent now,
    // and the router would hold that move until the read returned; a
    // person's move started since would be replaced. Only reads a move
    // carries are asked about: one started with no pass and no write out (the
    // job reference of the subject being left, started by an effect of this
    // same commit) holds nothing, as before.
    if (autoMoveShouldWait()) return;
    setHeldAdvance(null);
    const nextSubject =
      heldAdvance.successors !== null
        ? heldAdvance.successors.find((row) => kindRows.includes(row))
        : heldAdvance.fallbackNext === undefined || kindRows.includes(heldAdvance.fallbackNext)
          ? heldAdvance.fallbackNext
          : walkTargets(kindRows, value, lastIndexRef.current).nextValue;
    advance(nextSubject);
  });

  // The URL catches up with a hand's move once the reads it waited for are
  // back and no move is pending — it then lands at once. Judged on the
  // router's own state, not on this render's. An ack held on the same reads
  // moves from here itself, so its hold goes first.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the wait ends on the router's state (a landing, a pending move, the reads), which every router update re-renders through `fetchers`; the setter and the router handle are read at that instant, never a trigger.
  useEffect(() => {
    if (localMove === null) return;
    if (standingMove === null) {
      // Something landed, and this render shows it.
      setLocalMove(null);
      return;
    }
    const live = router?.state;
    if (live === undefined) return;
    if (sentMoveRef.current === localMove || heldAdvance !== null) return;
    // A landing this render has not shown yet is judged when it is drawn.
    if (live.location.key !== localMove.from) return;
    if (live.navigation.state !== "idle" || moveShouldWaitForReads()) return;
    const target = searchWithPanel(new URLSearchParams(live.location.search), localMove.panel);
    if (target.toString() === new URLSearchParams(live.location.search).toString()) {
      // Nothing left to send: the URL already reads this way.
      setLocalMove(null);
      return;
    }
    sentMoveRef.current = localMove;
    // A door's move goes out as the link would have sent it: a push, unmarked
    // — with the reads back it lands at once, and the history entry it leaves
    // is a door's, so back and forward over it keep the scrim.
    sendMove(target, !localMove.push, localMove.push);
  }, [localMove, standingMove, heldAdvance, location, navigation.state, fetchers]);

  // In-panel candidate writes post through their OWN fetcher to the
  // canonical room URL with the `_panel` marker: the action answers JSON,
  // completion revalidates the read fetcher and the host list, and
  // `useNavigation` never moves (R3).
  const postFetcher = useFetcher<RoomPostData>();
  // The target the post was sent FOR, latched on the render where
  // a NEW submission stands on the fetcher: hands draw only in a body whose
  // answer stands, so `data` is that target's. A walk, a close or a
  // revalidation never clears it; the next send overwrites it (a second
  // submit on one fetcher aborts the first, so the earlier answer never
  // lands). The send is identified by its `formData` reference (one per
  // submit, kept through loading, gone at idle), not by an idle→busy edge:
  // a writer that does not disable itself while another write is in flight
  // (the proposal's submit) can send again before the fetcher ever returns
  // to idle, and that send is for the subject shown NOW. The idle edge stays
  // as the fallback for a submission without formData. Written during render
  // like `openerRef` and `referenceJobIdRef`.
  const sentForRef = useRef<PanelSentFor | null>(null);
  const lastPostStateRef = useRef(postFetcher.state);
  const lastPostFormDataRef = useRef(postFetcher.formData);
  const newSubmission =
    postFetcher.state !== "idle" &&
    (postFetcher.formData !== lastPostFormDataRef.current || lastPostStateRef.current === "idle");
  if (newSubmission && value !== null && data !== undefined) {
    sentForRef.current = { value, data };
  }
  lastPostStateRef.current = postFetcher.state;
  lastPostFormDataRef.current = postFetcher.formData;
  // A refusal that names a field is the field's (the room part reads it
  // through the env's `answer`), never the Banner's (D-227).
  // What a hand was answered is said over the target the person was on when
  // it was said: a walk or a close leaves it behind, and coming back does not
  // bring it back. The answer of a hand still in flight at the move, or sent
  // after it, is new, and is said where the person is when it lands (on the
  // next opening, when it landed with the panel closed) — the
  // fetcher keeps the earlier answer until then, so "new" is a later answer
  // or the return to idle of a later send. Written during render like
  // `openerRef`.
  const postLeftRef = useRef<{ value: string | null; answer: unknown; sentSince: boolean }>({
    value,
    answer: undefined,
    sentSince: false,
  });
  if (postLeftRef.current.value !== value) {
    const left = postLeftRef.current;
    // An answer that landed while the panel was closed was told to nobody:
    // opening tells it, and the next move leaves it behind.
    const unheard =
      left.value === null &&
      (postFetcher.data !== left.answer || (left.sentSince && postFetcher.state === "idle"));
    postLeftRef.current = unheard
      ? { value, answer: left.answer, sentSince: left.sentSince }
      : { value, answer: postFetcher.data, sentSince: postFetcher.state !== "idle" };
  } else if (newSubmission) {
    postLeftRef.current.sentSince = true;
  }
  const postAnswer =
    postFetcher.data !== postLeftRef.current.answer ||
    (postLeftRef.current.sentSince && postFetcher.state === "idle")
      ? postFetcher.data
      : undefined;
  const postError =
    postAnswer !== undefined && "error" in postAnswer && !("field" in postAnswer)
      ? postAnswer.error
      : null;
  // A room hand cut off before the verdict says so in the panel, over the
  // page's own Banner; the pressed hand is the retry (D-248). The panel
  // stays its seat after the person walked on, so the page behind never
  // takes it up.
  const postSendFailedInPlace = useSendFailedInPlace(
    postFetcher.state === "idle" ? postFetcher.data : undefined,
  );
  const postSendFailed = postSendFailedInPlace && postAnswer !== undefined;

  // Walk keys (R4): j = next, k = prev; dead inside editable targets and
  // inside an open menu.
  const onWalkKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "j" && event.key !== "k") return;
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
    if (isEditableTarget(event.target) || isInMenu(event.target)) return;
    event.preventDefault();
    step(event.key === "j" ? nextValue : prevValue);
  };

  // The reference supply: derived from the ANSWERING data by the
  // host adapter and latched across walk loads — a same-job walk never
  // flickers the supply, so the close-on-job-change rule fires only when
  // the landed subject's job actually differs.
  const derivedReferenceJobId =
    data === undefined ? undefined : host.referenceJobIdOf(data, candidateJobId);
  const referenceJobIdRef = useRef<string | null>(null);
  if (derivedReferenceJobId !== undefined) referenceJobIdRef.current = derivedReferenceJobId;
  const referenceJobId = referenceJobIdRef.current;

  // Each target starts at the top of the panel's own scroll container.
  // biome-ignore lint/correctness/useExhaustiveDependencies: value identifies the shown target; scroll resets per target
  useEffect(() => {
    if (contentRef.current !== null) contentRef.current.scrollTop = 0;
  }, [value]);

  // R4: auto-advance on confirm to the first surviving observed successor; none
  // left = close. Either move queues the post-ack list refresh, keyed on the
  // selection SHOWN at the ack so the refresh fires once this move lands. A read in
  // flight at this instant holds the move until it returns (above); the
  // ack's own signs — the toast, the undo hand — are the sender's and show
  // now either way.
  const onDecided = () => {
    setAckRefresh({ pathname: location.pathname, search: shownSearch, out: false });
    const successors = successorsRef.current.rows;
    if (readInFlight || routerReadInFlight()) {
      setHeldAdvance({
        pathname: location.pathname,
        search: shownSearch,
        successors,
        fallbackNext: nextValue,
      });
      return;
    }
    advance(successors === null ? nextValue : successors.find((row) => kindRows.includes(row)));
  };
  const env: PanelHostEnv = {
    search: shownSearch,
    candidateJobId,
    candidateAccepted: accept.includes("candidate"),
    advanceVerdicts,
    postFetcher,
    onDecided,
    ...(onProposalSettled !== undefined && { onProposalSettled }),
  };
  // The announcer sits at the SAME child position in both returns, so a
  // close or reopen never remounts it (a remount would re-seed its
  // "already told" mark from whatever answer stands at that instant).
  const announcer = host.renderAnnouncer?.(sentForRef.current, env) ?? null;

  // Every read the router shows in flight is held (`InFlightReadHolder`),
  // read from the router itself: the render that redraws the panel is the
  // one that must already hold what it unmounts. The holders sit at the SAME
  // child position in both returns, so a close never remounts one.
  const inFlightReadHolders = [...(router?.state.fetchers ?? [])]
    .filter(([, fetcher]) => fetcher.state !== "idle" && fetcher.formMethod === undefined)
    .map(([fetcherKey]) => <InFlightReadHolder key={fetcherKey} fetcherKey={fetcherKey} />);

  if (!open || selection === null) {
    return (
      <>
        {inFlightReadHolders}
        {announcer}
        {invalidRecovery ? (
          <Banner variant="error" data-testid="panel-invalid-recovery">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span>{t("panel.invalidRecovery")}</span>
              <Button size="sm" variant="ghost" onClick={() => setRecoveryDismissed(true)}>
                {t("ui.close")}
              </Button>
            </div>
          </Banner>
        ) : null}
      </>
    );
  }

  const counterIndex = isValuePresent ? String(liveIndex + 1) : "—";
  // One seat for the three things the panel says in red. Over content they
  // are pinned with the header band, so they are in view wherever the body
  // is scrolled; with nothing to show yet they stand where the content
  // would be.
  const notices =
    postError !== null || postSendFailed || readFailure !== null ? (
      <>
        {postError !== null ? (
          <Banner variant="error" data-testid="panel-action-error">
            {postError}
          </Banner>
        ) : null}
        {postSendFailed ? (
          <SendFailedBanner failed={postFetcher.data} data-testid="panel-send-failed" />
        ) : null}
        {readFailure !== null ? (
          <ReadFailedBanner
            failure={readFailure}
            retry={retryRead}
            busy={reading}
            data-testid="panel-read-failed"
          />
        ) : null}
      </>
    ) : null;
  const noticesPinned = data !== undefined;
  const heldValues = [
    ...new Set(
      [
        value,
        nextValue,
        prevValue,
        successorsRef.current.rows?.find((row) => kindRows.includes(row)),
      ].filter((held): held is string => held != null),
    ),
  ];

  return (
    <>
      {inFlightReadHolders}
      {announcer}
      <SlideOver open={open} onOpenChange={(next) => (next ? undefined : setPanel(null, true))}>
        {heldValues.map((held) => (
          <PanelTargetHolder key={held} value={held} />
        ))}
        <SlideOverContent
          ref={contentRef}
          aria-describedby={undefined}
          data-testid="list-detail-panel"
          onKeyDown={onWalkKey}
          // The walk keeps the opening focus: Previous while it can be pressed,
          // else Next. With neither, the shared default lands on Close, which
          // comes first in the header's document order.
          openFocusTarget={panelWalkFocusTarget}
          onCloseAutoFocus={(event) => {
            // No Trigger exists (the URL controls `open`), so Radix's default
            // would focus a null trigger and drop focus on body. Return it to
            // the opening door while it still exists; a vanished door keeps
            // the Radix fallback (R3).
            const opener = openerRef.current;
            if (opener?.isConnected) {
              event.preventDefault();
              opener.focus();
            }
          }}
          onEscapeKeyDown={(event) => {
            // One layer per Escape with LATE-mounted content: the panel's body
            // (and any Confirm in it) mounts after the dialog opened, so the
            // Confirm's own mount-time capture listener registered AFTER the
            // dialog layer's and can never win the ordering its doc relies on.
            // The dialog therefore yields here: an armed Confirm inside the
            // panel consumes this Escape through its OWN cancel control (the
            // primitive's declared `data-confirm-cancel` hook — its
            // focus-returning path), and the panel stays open; the next
            // Escape closes it.
            const armed = document.querySelector<HTMLElement>(
              "[data-testid='list-detail-panel'] [data-confirm-armed]",
            );
            if (armed === null) return;
            event.preventDefault();
            armed.querySelector<HTMLButtonElement>("[data-confirm-cancel]")?.click();
          }}
        >
          <SlideOverHeader
            expandHref={panelCanonicalHref(selection, candidateJobId, host.decisionRealm)}
            position={t("panel.position", {
              index: counterIndex,
              total: String(kindRows.length),
            })}
            actions={
              <>
                <Button
                  type="button"
                  size="sm"
                  disabled={prevValue === undefined}
                  keepsFocus={keptStep === "prev"}
                  onClick={(event) => {
                    keepStep("prev", event.currentTarget);
                    step(prevValue);
                  }}
                  onBlur={(event) => releaseStep("prev", event.currentTarget)}
                  data-testid="panel-prev"
                >
                  {t("ui.previous")}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  disabled={nextValue === undefined}
                  keepsFocus={keptStep === "next"}
                  onClick={(event) => {
                    keepStep("next", event.currentTarget);
                    step(nextValue);
                  }}
                  onBlur={(event) => releaseStep("next", event.currentTarget)}
                  data-testid="panel-next"
                >
                  {t("ui.next")}
                </Button>
              </>
            }
            notice={noticesPinned ? notices : null}
          >
            {host.renderHeader(selection, data, env)}
          </SlideOverHeader>
          <JobReferenceHost jobId={referenceJobId} prefetch={neighborsWarm}>
            <div
              className="flex flex-col gap-3 p-6"
              aria-busy={!ready && readFailure === null}
              data-testid="panel-body"
              data-latency-budget-ms={PANEL_LATENCY_BUDGET_MS}
              data-walk-warm={walkWarm}
              data-advance-held={heldAdvance !== null}
            >
              {noticesPinned ? null : notices}
              {data === undefined ? (
                pendingOverdue ? (
                  <p
                    className="m-0 flex items-center gap-2 text-fg-muted text-body"
                    data-testid="panel-pending"
                  >
                    <Spinner />
                  </p>
                ) : null
              ) : (
                // Keyed per target: a warm step renders the next subject in
                // the same commit, so without the remount the previous card's
                // local state (optimistic hide, disclosures) would leak into
                // the new subject.
                <Fragment key={value}>{host.renderBody(selection, data, env)}</Fragment>
              )}
            </div>
          </JobReferenceHost>
        </SlideOverContent>
      </SlideOver>
    </>
  );
}

/** Title, the decision's one-liner, and the comparison band (silent degrade). */
function PanelHeaderContent({
  selection,
  data,
  advanceVerdicts,
}: {
  selection: PanelSelection;
  data: PanelFetcherData | undefined;
  advanceVerdicts?: Record<string, AdvanceVerdict>;
}) {
  const { t: tStaff } = useTranslation("staffDecisions");
  const { t } = useTranslation("candidates");
  if (data === undefined || data.view === null) {
    // Pending, not read or not found: the kind the selection opened names
    // the panel — the words the paused room and a nameless decision wear.
    const kindLabels: Partial<Record<string, string>> = employerDecisionKindLabels(tStaff);
    return (
      <SlideOverTitle data-testid="panel-title">
        {selection.kind === "candidate"
          ? t("candidateDetail.profileHeading")
          : (kindLabels[selection.decisionKind] ?? tStaff("detail.heading"))}
      </SlideOverTitle>
    );
  }
  if (!isDecisionData(data)) {
    const roomView = data.view;
    if (roomView.kind === "paused") {
      // The zero-credit fold: the profile heading names the panel, nothing else.
      return (
        <SlideOverTitle data-testid="panel-title">
          {t("candidateDetail.profileHeading")}
        </SlideOverTitle>
      );
    }
    // A stored fit report adds a separate line above the structured comparison. Keep the
    // two assessments distinct.
    const band =
      roomView.job !== null && roomView.job.assessment !== null && roomView.job.reading !== null
        ? {
            assessment: roomView.job.assessment,
            reading: roomView.job.reading,
            fit: roomView.job.fit,
          }
        : null;
    return (
      <>
        <span className="inline-flex flex-wrap items-center gap-2">
          {/* Identity chip (ADR-0158): decoration beside the title — the
              panel-title text keeps the accessible/testId contract. The
              anonymous arm has no avatar seat (ADR-0200). */}
          {roomView.kind === "identified" ? (
            <CandidateAvatar url={roomView.avatarUrl} name={roomView.name} />
          ) : null}
          <SlideOverTitle className="wrap-anywhere" data-testid="panel-title">
            {roomView.kind === "identified"
              ? roomView.name
              : t("candidateDetail.anonymousName", { handle: roomView.handle })}
          </SlideOverTitle>
        </span>
        {band !== null ? (
          <div className={SLIDE_OVER_HEADER_WIDE_ONLY_CLASSES} data-testid="panel-band">
            <AdvanceVerdictLine verdict={band} />
          </div>
        ) : null}
      </>
    );
  }
  const view = data.view;
  if (view.kind === "fold") {
    // A settled ref mid-walk: the subject still names the panel.
    return (
      <SlideOverTitle data-testid="panel-title">
        {view.fold.title ?? tStaff("detail.heading")}
      </SlideOverTitle>
    );
  }
  const decision = view.decision;
  const kindLabel = employerDecisionKindLabels(tStaff)[decision.kind];
  // The decision's one sentence: the advance selection legs word their move
  // ({from} → {next}); every other kind names itself.
  const sentence =
    decision.kind === "advance" && decision.state !== "offered" && decision.state !== "accepted"
      ? tStaff("card.advanceBrief", {
          from: candidacyStateLabel(tStaff, decision.state),
          next: candidacyStateLabel(tStaff, advanceNextState(decision.state)),
        })
      : kindLabel;
  const band =
    decision.kind === "advance"
      ? (advanceVerdicts?.[decision.ref] ?? view.verdict ?? null)
      : (advanceVerdicts?.[decision.ref] ?? null);
  return (
    <>
      <SlideOverTitle data-testid="panel-title">
        {decision.subject.candidateName ?? decision.subject.jobTitle ?? kindLabel}
      </SlideOverTitle>
      <p className="m-0 text-fg-muted text-sub" data-testid="panel-sentence">
        {sentence}
      </p>
      {band !== null ? (
        <div className={SLIDE_OVER_HEADER_WIDE_ONLY_CLASSES} data-testid="panel-band">
          <AdvanceVerdictLine verdict={band} />
        </div>
      ) : null}
    </>
  );
}

function PanelBody({
  selection,
  data,
  advanceVerdicts,
  candidateJobId,
  candidateAccepted,
  postFetcher,
  onDecided,
  search,
}: {
  selection: PanelSelection;
  data: PanelFetcherData;
  advanceVerdicts?: Record<string, AdvanceVerdict>;
  candidateJobId?: string;
  candidateAccepted: boolean;
  postFetcher: ReturnType<typeof useFetcher<RoomPostData>>;
  onDecided: () => void;
  /** The page's search as the panel is drawn (`PanelHostEnv.search`). */
  search: string;
}) {
  const { t } = useTranslation("candidates");
  const { t: tStaff } = useTranslation("staffDecisions");
  const deviceTimeZone = useDeviceTimeZone();
  const location = useLocation();
  // The card's person door steps THIS panel over to the candidate only
  // where the host accepts candidate selections; elsewhere the card keeps
  // its standalone-room fallback. The door leaves from the search the panel
  // is drawn on — the URL's own is a step behind while a move is pending.
  const personPanelHref =
    candidateAccepted && isDecisionData(data) && data.view !== null && data.view.kind !== "fold"
      ? data.view.decision.subject.personId === null
        ? undefined
        : panelOpenHref(
            location.pathname,
            new URLSearchParams(search),
            data.view.decision.subject.personId,
          )
      : undefined;

  if (isDecisionData(data)) {
    if (data.realm !== "staff" || data.view === null) {
      return (
        <p className="m-0 text-body text-fg-muted" data-testid="panel-not-found">
          {tStaff("detail.notFound")}
        </p>
      );
    }
    const decisionView = data.view;
    if (decisionView.kind === "fold") {
      // The walk's settled face (R4): the same fold as the standalone page.
      return (
        <DecisionFold
          view={decisionView.fold}
          // No history door for the evaluator's read (D-191); the room door stays.
          logHref={data.isEvaluator === true ? null : undefined}
        />
      );
    }
    const decision = decisionView.decision;
    // Preserve links to the full evidence when showing the decision alongside its card.
    const effectiveTimeZone = data.timeZone ?? deviceTimeZone;
    const isNotMine = data.isAddressee === false;
    return (
      <>
        {isNotMine ? <StaffNotMineBanner decision={decision} /> : null}
        <EmployerDecisionCard
          decision={decision}
          advanceVerdict={advanceVerdicts?.[decision.ref] ?? decisionView.verdict ?? undefined}
          disabled={isNotMine}
          timeZone={effectiveTimeZone}
          // The person ref-chip / link to candidate information step this same panel
          // over to the candidate (`?panel=<personId>`, the host's grammar).
          {...(personPanelHref !== undefined && { personPanelHref, personPanelHand: true })}
          onDecided={onDecided}
        />
        {/* The reference stack's door at the head of the context part
            — present only when the decision resolves a job. */}
        <JobReferenceTrigger className="self-start" />
        {decision.kind === "advance" ? (
          <AdvanceContext
            decision={decision}
            transitions={decisionView.transitions ?? []}
            verdict={advanceVerdicts?.[decision.ref] ?? decisionView.verdict ?? null}
            conditions={decisionView.conditions ?? null}
            timeZone={effectiveTimeZone}
          />
        ) : null}
        {decision.kind === "schedule" ? <ScheduleContext decision={decision} /> : null}
        {decision.kind === "evaluate" ? (
          <StaffDecisionDoor decision={decision} disabled={isNotMine} />
        ) : null}
      </>
    );
  }

  if (data.view === null) {
    return (
      <p className="m-0 text-body text-fg-muted" data-testid="panel-not-found">
        {t("candidateDetail.notFound")}
      </p>
    );
  }
  if (data.view.kind === "paused") {
    // The zero-credit fold (D-136 (2)): the same sentence the page wears.
    return <FragmentPoint point={listDetailPanelPausedPoint} testId="panel-matched-paused" />;
  }
  const view = data.view;
  if (selection.kind !== "candidate") return null;
  // The room's rail-first single column (the DecisionFrame narrow order):
  // the hands sit right under the header, the facts follow. Writes post to
  // the canonical room URL through the panel's fetcher (R3).
  return (
    <RoomFormEnvProvider
      value={{
        Form: postFetcher.Form,
        action: panelCanonicalHref(selection, candidateJobId),
        hiddenFields: [{ name: "_panel", value: "1" }],
        answer: postFetcher.data,
        sending: roomSending(postFetcher),
      }}
    >
      <RoomMatchCard job={view.job} preferences={view.preferences} />
      <RoomHandsCard view={view} />
      <RoomProposeCard isSelf={view.isSelf} options={view.proposal} terms={view.proposalTerms} />
      <RoomBodySections view={view} />
    </RoomFormEnvProvider>
  );
}

/**
 * The hands' completion toasts (personal list, pool and proposal), told by the fetcher's owner
 * outside the per-target body: the name and the pool/job rows come
 * from the room the hand was SENT for, never from the subject shown when the
 * answer lands. A decision payload, a missing or paused room carries no
 * hands, so the hooks see no rows there. Renders nothing.
 */
function PanelHandAnnouncer({
  sentFor,
  postFetcher,
}: {
  sentFor: PanelSentFor | null;
  postFetcher: ReturnType<typeof useFetcher<RoomPostData>>;
}) {
  const { t } = useTranslation("candidates");
  const sentData = sentFor === null ? null : (sentFor.data as PanelFetcherData);
  const roomView =
    sentData === null ||
    isDecisionData(sentData) ||
    sentData.view === null ||
    sentData.view.kind === "paused"
      ? null
      : sentData.view;
  const roomPersonName =
    roomView === null
      ? ""
      : roomView.kind === "identified"
        ? roomView.name
        : t("candidateDetail.anonymousName", { handle: roomView.handle });
  useProposalToast(postFetcher.data, roomView?.proposal ?? [], roomPersonName);
  useHandToast(postFetcher.data, roomView?.poolContext.pools ?? [], roomPersonName);
  return null;
}

/**
 * The staff surfaces' adapter — the kernel's default host and the behavior
 * control group: the employer grammar, the existing header (title, one-line
 * sentence, verdict band) and body (EmployerDecisionCard + staff context
 * parts / the candidate room), the reference supply, and the hands'
 * announcer.
 */
export const STAFF_PANEL_HOST: ListDetailPanelHost = {
  grammar: STAFF_PANEL_GRAMMAR,
  renderHeader: (selection, data, env) => (
    <PanelHeaderContent
      selection={selection}
      data={data as PanelFetcherData | undefined}
      advanceVerdicts={env.advanceVerdicts}
    />
  ),
  renderBody: (selection, data, env) => (
    <PanelBody
      selection={selection}
      data={data as PanelFetcherData}
      advanceVerdicts={env.advanceVerdicts}
      candidateJobId={env.candidateJobId}
      candidateAccepted={env.candidateAccepted}
      postFetcher={env.postFetcher}
      onDecided={env.onDecided}
      search={env.search}
    />
  ),
  referenceJobIdOf: (data, candidateJobId) => {
    const answer = data as PanelFetcherData;
    return isDecisionData(answer)
      ? answer.view === null || answer.view.kind === "fold"
        ? null
        : (answer.view.decision.jobId ?? null)
      : (candidateJobId ?? answer.view?.job?.jobId ?? null);
  },
  renderAnnouncer: (sentFor, env) => (
    <PanelHandAnnouncer sentFor={sentFor} postFetcher={env.postFetcher} />
  ),
};
