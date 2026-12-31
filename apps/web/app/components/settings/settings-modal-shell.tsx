import {
  Fragment,
  type ReactNode,
  type RefObject,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { staffSettingsTabSeat } from "@matchwire/edition";
import { useTranslation } from "react-i18next";
import { useFetcher, useLocation, useNavigate, useSearchParams } from "react-router";
import { editionWebTabComponents } from "../../edition-web-tab-components";
import { editionWebTabKey } from "../../edition-web-tab-key";
import { editionWebTabs } from "../../edition-web-tab-table";
import { useHeardReadFailure } from "../../lib/timed-read-failure";
import { isReadFailed, type ReadFailed } from "../../lib/transport-failure";
import {
  parseSettingsTab,
  SETTINGS_PARAM,
  SETTINGS_TAB_SETS,
  type SettingsRealm,
  type SettingsTab,
  type SettingsTabId,
  settingsHref,
} from "../settings-params";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "../ui/dialog";
import { Banner } from "../ui/banner";
import { Button } from "../ui/button";
import { ReadFailedBanner } from "../ui/read-failed-banner";
import { Skeleton } from "../ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../ui/tabs";

/**
 * Keep focus and navigation consistent across realms while each supplies its own tabs
 * and content. Escape dismisses one confirmation at a time. Disarm it when changing
 * tabs and restore focus to the opener on close. Keep a failed read and its retry in
 * the affected tab. Retain any existing content during retry so a failure cannot blank
 * a loaded panel (D-295).
 */

/** The tabs an EE module added to this realm's rail, in the module's order; none on the candidate realm. */
function moduleTabsOf(realm: SettingsRealm) {
  return realm === "staff"
    ? editionWebTabs.filter((tab) => tab.seat === staffSettingsTabSeat.id)
    : [];
}

export const PANEL_CLASSES =
  "settings-tab-area m-0 min-h-0 flex-1 overflow-y-auto px-4 py-5 sm:px-6 sm:py-6";

/**
 * The Banner's seat over a drawn tab body: pinned at the top edge of the
 * tab's scrolling area, on the area's own face (D-334). Whether it pins, and
 * the box that undoes {@link PANEL_CLASSES}'s padding to reach that edge and
 * both sides, are CSS alone (`settings-tab-notice` in `app.css`: only on a
 * screen at least 30rem high).
 */
const PINNED_NOTICE_CLASSES = "settings-tab-notice sticky z-10 bg-surface";

const SM_QUERY = "(min-width: 640px)";

export const SETTINGS_READ_KEY_PREFIX = "settings:";

function subscribeToSm(callback: () => void): () => void {
  if (typeof matchMedia !== "function") return () => {};
  const list = matchMedia(SM_QUERY);
  list.addEventListener("change", callback);
  return () => list.removeEventListener("change", callback);
}

function getSmSnapshot(): boolean {
  return typeof matchMedia !== "function" ? true : matchMedia(SM_QUERY).matches;
}

/** Desktop face (`sm`+, left rail, vertical tablist) vs mobile (top strip). */
function useDesktopFace(): boolean {
  return useSyncExternalStore(subscribeToSm, getSmSnapshot, () => true);
}

/** The page can override the browser language. Its guide must keep that choice on reads and retries. */
export function useAiSettingsReadHref(realm: SettingsRealm): string {
  const { i18n } = useTranslation("settings");
  const path = realm === "staff" ? "/api/org-settings-ai" : "/api/settings-ai";
  return `${path}?locale=${encodeURIComponent(i18n.language)}`;
}

type SettingsReadFetcher = ReturnType<typeof useFetcher>;

/** The one place a settings wire is read — on open, and again from the Banner's hand. */
function readWire(fetcher: SettingsReadFetcher, href: string): void {
  void fetcher.load(href);
}

/**
 * One account-tab read: a keyed fetcher that loads on mount — mounting
 * happens once per modal open, so the realm's reads start together (parallel
 * prefetch), survive tab switches without refetching, and are released on
 * close (reopen reads fresh).
 *
 * What it returns is the content that last ARRIVED. The router replaces a
 * fetcher's data with each later read's answer — after every save in the
 * modal, and after a card's own re-read — and a read that never reached the
 * server answers `ReadFailed`: that answer is not content, so the tab body
 * keeps what it was drawn from (and with it what was typed into it), and
 * {@link SettingsTabRead} says the failure. `undefined` until a first
 * content arrives.
 */
export function useSettingsRead<Data>(href: string): Data | undefined {
  const fetcher = useFetcher({ key: `${SETTINGS_READ_KEY_PREFIX}${href}` });
  useEffect(() => {
    if (fetcher.data !== undefined || fetcher.state !== "idle") return;
    readWire(fetcher, href);
  }, [fetcher, href]);
  const answer: unknown = fetcher.data;
  const [arrived, setArrived] = useState<unknown>(undefined);
  const content = answer === undefined || isReadFailed(answer) ? arrived : answer;
  if (content !== arrived) setArrived(content);
  // The tab data shapes are declared post-serialization (ISO strings), so the
  // single-fetch SerializeFrom wrapper is an identity here.
  return content as Data | undefined;
}

/**
 * One wire as its tab's seat sees it: the failed answer the seat speaks for,
 * if the wire's latest answer is one. A re-read the page's clock started is
 * nobody's press (`heardReadFailure`): over content that arrived it is not
 * spoken for, and over a failure already spoken it is the same failure
 * still — in a hidden tab as in the one on show.
 */
function useSettingsWire(href: string): {
  href: string;
  fetcher: SettingsReadFetcher;
  failure: ReadFailed | null;
  /** The Banner's hand read this wire again: the next answer is that press's. */
  press: () => void;
} {
  const fetcher = useFetcher({ key: `${SETTINGS_READ_KEY_PREFIX}${href}` });
  const answer: unknown = fetcher.data;
  const hasArrived = useRef(false);
  if (answer !== undefined && !isReadFailed(answer)) hasArrived.current = true;
  const { failure, press } = useHeardReadFailure(answer, {
    scope: href,
    hasContent: hasArrived.current,
    settled: fetcher.state === "idle",
  });
  return { href, fetcher, failure, press };
}

/**
 * A tab's seat for what its wires read (D-295), around the tab body the
 * realm draws from {@link useSettingsRead}'s answers. `wires` are the wires
 * that body reads — one, or the coordinator tab's two; `children` is the
 * body, or `undefined` while any of them has no content yet.
 *
 * - Nothing arrived and nothing failed: the skeleton, as before.
 * - A wire failed before the body could be drawn: the Banner in the
 *   skeleton's place — bars would say "on its way" for a read that is over.
 * - A wire's later read failed under a drawn body (after a save, after a
 *   card's own re-read): the body stays as it is — the same component
 *   instance, so typed input, an open stage and an armed Confirm survive —
 *   and the Banner sits above it, read before it, and stays at the top edge
 *   of the tab's scrolling area while the body is scrolled: a save pressed
 *   at the foot of a tab is followed by its Banner on the same screen. On a
 *   screen lower than 30rem the Banner scrolls with the body instead — the
 *   area is then too low to give up the Banner's height.
 * - The page's clock re-read a wire and that read failed: nothing changes —
 *   a drawn body gets no Banner, and a Banner already there is not drawn
 *   anew.
 *
 * One Banner per tab, whichever wire failed; its hand re-reads only the
 * wires the Banner speaks for (a wire whose clock re-read failed quietly
 * over its content is not one of them: the next beat reads it). When that
 * read arrives the pressed button is gone with the Banner, so the focus
 * moves to the tab's panel. A hidden tab's Banner is inside its `hidden` panel and is not
 * announced. Exported for an EE module's tab to seat its own wire the same
 * way.
 */
export function SettingsTabRead({
  tab,
  wires,
  children,
}: {
  tab: SettingsTabId;
  wires: readonly [string] | readonly [string, string];
  children: ReactNode | undefined;
}) {
  const first = useSettingsWire(wires[0]);
  const second = useSettingsWire(wires[1] ?? wires[0]);
  const read = wires.length === 1 ? [first] : [first, second];
  const failedWires = read.filter((wire) => wire.failure !== null);
  // The answer the Banner speaks for stays the same one while it is still a
  // wire's latest: a second wire failing beside it is not a new failure to
  // announce.
  const [spoken, setSpoken] = useState<ReadFailed | null>(null);
  const failure =
    spoken !== null && failedWires.some((wire) => wire.failure === spoken)
      ? spoken
      : (failedWires[0]?.failure ?? null);
  if (failure !== spoken) setSpoken(failure);
  const failed = failure !== null;
  const bannerSeat = useRef<HTMLDivElement>(null);
  /** The panel whose Banner's hand started the reads that are on their way. */
  const rereadFrom = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (failed || rereadFrom.current === null) return;
    const panel = rereadFrom.current;
    rereadFrom.current = null;
    // The pressed button went with the Banner, and the focus fell back to
    // the page or the dialog around the panel. A focus the person moved to
    // another control meanwhile is left alone.
    const focused = document.activeElement;
    if (focused === null || focused.contains(panel)) panel.focus();
  }, [failed]);

  // The pinned seat's height, handed to the tab's scrolling area: what the
  // keyboard or the caret brings into view stops under the seat, not behind
  // it (`settings-tab-area`). Whether the seat pins stays CSS alone.
  const pinned = failed && children !== undefined;
  useEffect(() => {
    const seat = bannerSeat.current;
    const area = seat?.closest<HTMLElement>("[role='tabpanel']");
    if (!pinned || seat === null || area == null || typeof ResizeObserver === "undefined") return;
    const tell = () =>
      area.style.setProperty("--settings-tab-notice-height", `${seat.offsetHeight}px`);
    tell();
    const observer = new ResizeObserver(tell);
    observer.observe(seat);
    return () => {
      observer.disconnect();
      area.style.removeProperty("--settings-tab-notice-height");
    };
  }, [pinned]);

  return (
    <>
      {failure === null ? null : (
        <div ref={bannerSeat} className={pinned ? PINNED_NOTICE_CLASSES : undefined}>
          <ReadFailedBanner
            failure={failure}
            busy={failedWires.some((wire) => wire.fetcher.state !== "idle")}
            retry={() => {
              rereadFrom.current =
                bannerSeat.current?.closest<HTMLElement>("[role='tabpanel']") ?? null;
              for (const wire of failedWires) {
                wire.press();
                readWire(wire.fetcher, wire.href);
              }
            }}
            data-testid={`settings-read-failed-${tab}`}
          />
        </div>
      )}
      {children === undefined ? failed ? null : <TabSkeleton tab={tab} /> : children}
    </>
  );
}

/** The not-yet-arrived face: neutral ink-tint bars, no blank frame (R4). */
export function TabSkeleton({ tab }: { tab: SettingsTabId }) {
  return (
    <div className="space-y-4" data-testid={`settings-skeleton-${tab}`}>
      <Skeleton className="h-5 w-1/3" />
      <Skeleton className="h-24" />
      <Skeleton className="h-4 w-1/2" />
      <Skeleton className="h-4 w-2/3" />
    </div>
  );
}

/**
 * Hosts the realm's panels INSIDE the dialog content, so closing the modal
 * unmounts them — and with them the keyed read fetchers.
 */
function PanelsHost({ active, children }: { active: SettingsTabId; children: ReactNode }) {
  // biome-ignore lint/correctness/useExhaustiveDependencies: `active` is the trigger — leaving a tab is exactly what must disarm what it left behind.
  useEffect(() => {
    // Keep-mounted panels never unmount an armed Confirm: switching away
    // would leave it armed but invisible, where it swallows the next Escape
    // (and two tabs could even be armed at once). Leaving a tab therefore
    // DISARMS whatever it left behind — same cancel path as the Escape peel.
    const abandoned = document.querySelectorAll<HTMLButtonElement>(
      "[data-testid='settings-modal'] [role='tabpanel'][hidden] [data-confirm-armed] [data-confirm-cancel]",
    );
    for (const cancel of abandoned) cancel.click();
  }, [active]);
  return <>{children}</>;
}

// Attach only to the selected mobile trigger so panel updates leave manual scrolling alone.
function revealSelectedTab(trigger: HTMLButtonElement | null) {
  if (!trigger) return;
  const list = trigger.closest<HTMLElement>('[role="tablist"]');
  if (!list) return;
  const left = list.getBoundingClientRect().left + list.clientLeft;
  const right = left + list.clientWidth;
  const tab = trigger.getBoundingClientRect();
  if (tab.left < left) list.scrollLeft -= Math.ceil(left - tab.left);
  else if (tab.right > right) list.scrollLeft += Math.ceil(tab.right - right);
}

export function SettingsModalShell({
  realm,
  returnFocusRef,
  renderPanels,
}: {
  /** Which realm's tab set (and rail furniture) this mount draws. */
  realm: SettingsRealm;
  /** The user-menu trigger; Esc/× hand focus back to it (deep links included). */
  returnFocusRef: RefObject<HTMLButtonElement | null>;
  /** The realm's tab panels, rendered inside the vessel's `Tabs`. */
  renderPanels: (active: SettingsTabId) => ReactNode;
}) {
  const { t } = useTranslation("settings");
  const navigate = useNavigate();
  const location = useLocation();
  const { pathname } = location;
  const [searchParams] = useSearchParams();
  const tabs = SETTINGS_TAB_SETS[realm];
  const moduleTabs = moduleTabsOf(realm);
  const rawTab = searchParams.get(SETTINGS_PARAM);
  const tab = parseSettingsTab(
    rawTab,
    realm,
    moduleTabs.map((item) => item.tab),
  );
  const desktop = useDesktopFace();
  const [recoveryDismissed, setRecoveryDismissed] = useState(false);
  const invalidRecovery =
    !recoveryDismissed &&
    ((rawTab !== null && tab === null) ||
      (typeof location.state === "object" &&
        location.state !== null &&
        "mwSettingsInvalid" in location.state &&
        location.state.mwSettingsInvalid === true));

  useEffect(() => {
    if (rawTab === null || tab !== null) return;
    navigate(settingsHref(pathname, searchParams, null), {
      replace: true,
      preventScrollReset: true,
      state: {
        ...(typeof location.state === "object" && location.state !== null ? location.state : {}),
        mwSettingsInvalid: true,
      },
    });
  }, [location.state, navigate, pathname, rawTab, searchParams, tab]);

  const navigateWith = (next: SettingsTabId | null) => {
    navigate(settingsHref(pathname, searchParams, next), {
      replace: true,
      preventScrollReset: true,
    });
  };

  // Literal keys so the i18n extractor can discover them.
  const tabLabels: Record<SettingsTab, string> = {
    account: t("tabs.account"),
    notifications: t("tabs.notifications"),
    connections: t("tabs.connections"),
    ai: t("tabs.ai"),
    coordinator: t("tabs.coordinator"),
    security: t("tabs.security"),
    data: t("tabs.data"),
  };

  const active = tab ?? tabs[0] ?? "account";
  const moduleTab = moduleTabs.find((item) => item.tab === tab);
  const openTitle =
    tab === null
      ? null
      : t("modal.metaTitle", {
          // A parsed tab is the realm's own key or a module tab, never free text.
          tab: moduleTab !== undefined ? t(moduleTab.label) : tabLabels[tab as SettingsTab],
        });
  // The tab names the open modal (Settings — Account — matchwire). `?settings=`
  // is overlay state, so the page's `<Meta>` keeps rendering the page title;
  // the effect swaps the document title after hydration and hands it back on
  // close — unless a navigation already wrote the next page's title over it.
  useEffect(() => {
    if (openTitle === null) return;
    const previous = document.title;
    document.title = openTitle;
    return () => {
      if (document.title === openTitle) document.title = previous;
    };
  }, [openTitle]);
  // The staff rail's divider separates the module's tabs
  // — the developer tab among them — from the everyday tabs: drawn
  // before the first of them, and not at all when there are none. Decoration
  // only — never a focus stop.
  const dividerBefore = realm === "staff" ? (moduleTabs[0]?.tab ?? null) : null;
  const divider = (
    <div
      aria-hidden="true"
      data-testid="settings-tab-divider"
      className="mx-0.5 my-1.5 shrink-0 self-stretch border-border-soft border-l sm:mx-1 sm:mt-auto sm:mb-0 sm:self-auto sm:border-t sm:border-l-0 sm:pt-0.5"
    />
  );

  return (
    <>
      {invalidRecovery ? (
        <Banner variant="error" data-testid="settings-invalid-recovery">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>{t("modal.invalidRecovery")}</span>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setRecoveryDismissed(true);
                navigateWith(tabs[0] ?? "account");
              }}
            >
              {t("modal.openDefault")}
            </Button>
          </div>
        </Banner>
      ) : null}
      <Dialog
        open={tab !== null}
        onOpenChange={(open) => {
          if (!open) navigateWith(null);
        }}
      >
        <DialogContent
          variant="wide"
          data-testid="settings-modal"
          aria-describedby={undefined}
          onEscapeKeyDown={(event) => {
            // An armed inline Confirm mounted after this overlay (a tab body
            // mounted mid-open) registered its capture listener too late to
            // win; peel it here instead of dismissing (one layer per Escape).
            // Scoped to the VISIBLE panel: hidden panels are disarmed on tab
            // switch, and an invisible confirm must never eat the close.
            const armed = document.querySelector(
              "[data-testid='settings-modal'] [role='tabpanel']:not([hidden]) [data-confirm-armed]",
            );
            if (armed === null) return;
            event.preventDefault();
            armed.querySelector<HTMLButtonElement>("[data-confirm-cancel]")?.click();
          }}
          onCloseAutoFocus={(event) => {
            // The modal opens from a URL, not a mounted Radix trigger, so
            // Radix cannot find the focus origin itself (deep links have none).
            event.preventDefault();
            returnFocusRef.current?.focus();
          }}
        >
          <DialogHeader className="m-0 shrink-0 gap-0 border-border-soft border-b py-3.5 pl-5 sm:pl-6">
            <DialogTitle>{t("modal.title")}</DialogTitle>
          </DialogHeader>
          <Tabs
            value={active}
            onValueChange={(next) => navigateWith(next)}
            orientation={desktop ? "vertical" : "horizontal"}
            className="flex min-h-0 flex-1 flex-col sm:flex-row"
          >
            <TabsList variant="rail" className="shrink-0" data-testid="settings-tablist">
              {tabs.map((name) => (
                <Fragment key={name}>
                  {name === dividerBefore ? divider : null}
                  <TabsTrigger
                    ref={!desktop && active === name ? revealSelectedTab : undefined}
                    value={name}
                    variant="rail"
                    data-testid={`settings-tab-${name}`}
                  >
                    {tabLabels[name]}
                  </TabsTrigger>
                </Fragment>
              ))}
              {moduleTabs.map((item) => (
                <Fragment key={item.tab}>
                  {item.tab === dividerBefore ? divider : null}
                  <TabsTrigger
                    ref={!desktop && active === item.tab ? revealSelectedTab : undefined}
                    value={item.tab}
                    variant="rail"
                    data-testid={item.testId}
                  >
                    {t(item.label)}
                  </TabsTrigger>
                </Fragment>
              ))}
            </TabsList>
            <PanelsHost active={active}>
              {renderPanels(active)}
              {moduleTabs.map((item) => {
                const Panel = editionWebTabComponents[editionWebTabKey(item.seat, item.tab)];
                return (
                  <TabsContent
                    key={item.tab}
                    value={item.tab}
                    forceMount
                    hidden={active !== item.tab}
                    className={PANEL_CLASSES}
                  >
                    <div data-testid={`settings-tab-panel-${item.tab}`}>
                      {Panel === undefined ? null : <Panel />}
                    </div>
                  </TabsContent>
                );
              })}
            </PanelsHost>
          </Tabs>
        </DialogContent>
      </Dialog>
    </>
  );
}
