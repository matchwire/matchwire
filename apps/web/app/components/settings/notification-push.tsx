import type { NotificationExternalChannel } from "@matchwire/schema";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { type FetcherWithComponents, useFetcher } from "react-router";
import { watchHandPressedInSection } from "../ui/answer-leave-focus";
import { Button } from "../ui/button";
import { toast } from "../ui/toast";
import { isTransportFailed } from "../../lib/transport-failure";

/**
 * Share browser subscription handling across both notification panels so a change in one
 * realm cannot leave the other with a different view of the subscription.
 */

/**
 * A switch says On or Off on one line at every width: Japanese breaks
 * after any character, so a column squeezed under the word would otherwise
 * stand it up one character a line (the canon mock's `.toggle-btn`, D-314).
 */
export const NOTIFICATION_SWITCH_CLASSES = "whitespace-nowrap";

/** The heading of a column whose cells hold switches stays on one line too. */
export const NOTIFICATION_SWITCH_HEADING_CLASSES = "whitespace-nowrap";

/** The classes one notification table wears, by part. */
export interface NotificationTableShape {
  /** The box the table reads its width from; `undefined` where the table never stacks. */
  readonly box: string | undefined;
  readonly table: string | undefined;
  readonly head: string | undefined;
  readonly body: string | undefined;
  readonly row: string | undefined;
  /** The cell that names the notification. */
  readonly kindCell: string | undefined;
  /** A channel's cell: in the stacked form, the channel's word and its switch or note. */
  readonly channelCell: string | undefined;
  /** A cell that only keeps a column aligned (the dash): not drawn in the stacked form. */
  readonly blankCell: string | undefined;
  /** The channel's word in front of its switch, drawn only in the stacked form. */
  readonly channelWord: string;
}

const NEVER_STACKED: NotificationTableShape = {
  box: undefined,
  table: undefined,
  head: undefined,
  body: undefined,
  row: undefined,
  kindCell: undefined,
  channelCell: undefined,
  blankCell: undefined,
  channelWord: "hidden",
};

// The two lists below are one shape at two widths, spelled out because the
// stylesheet is built from the class names it can read in the source.
const STACKED_UNDER_24REM: NotificationTableShape = {
  box: "@container",
  table: "@max-sm:block",
  head: "@max-sm:hidden",
  body: "@max-sm:block",
  row: "@max-sm:flex @max-sm:flex-wrap @max-sm:items-center @max-sm:gap-x-4 @max-sm:gap-y-2 @max-sm:py-3",
  kindCell: "@max-sm:block @max-sm:w-full @max-sm:p-0",
  channelCell: "@max-sm:flex @max-sm:items-center @max-sm:gap-2 @max-sm:p-0",
  blankCell: "@max-sm:hidden",
  channelWord: "hidden font-medium text-fg-muted text-meta @max-sm:inline",
};

const STACKED_UNDER_20REM: NotificationTableShape = {
  box: "@container",
  table: "@max-xs:block",
  head: "@max-xs:hidden",
  body: "@max-xs:block",
  row: "@max-xs:flex @max-xs:flex-wrap @max-xs:items-center @max-xs:gap-x-4 @max-xs:gap-y-2 @max-xs:py-3",
  kindCell: "@max-xs:block @max-xs:w-full @max-xs:p-0",
  channelCell: "@max-xs:flex @max-xs:items-center @max-xs:gap-2 @max-xs:p-0",
  blankCell: "@max-xs:hidden",
  channelWord: "hidden font-medium text-fg-muted text-meta @max-xs:inline",
};

/**
 * The kind×channel table's shape, decided by the width of the box it is
 * placed in — never the viewport's: beside the settings' tab column the box
 * is 295px on a 640px screen — and by how many channel columns it draws.
 * Three columns need 384px to keep every switch and switch heading on one
 * line, two need 320px; under that the table drops its columns and each
 * notification stacks in two tiers — its name across the box, then each
 * channel's word with its switch, a pair moving whole to the next line when
 * the line is full. One column never stacks. One DOM at every width: the same
 * `<table>`, test ids and forms (D-188, D-190, D-314).
 */
export function notificationTableShape(channelColumns: number): NotificationTableShape {
  if (channelColumns >= 3) return STACKED_UNDER_24REM;
  if (channelColumns === 2) return STACKED_UNDER_20REM;
  return NEVER_STACKED;
}

/**
 * A channel's word in front of its switch or note where the table has no
 * heading row. The switch's own name already says the kind and the channel,
 * so the word stays out of the accessibility tree.
 */
export function NotificationChannelWord({
  shape,
  children,
}: {
  shape: NotificationTableShape;
  children: string;
}) {
  // A table that never stacks never draws the word.
  if (shape.box === undefined) return null;
  return (
    <span aria-hidden="true" className={shape.channelWord}>
      {children}
    </span>
  );
}

/**
 * The box a notification table reads its width from. A table that never
 * stacks reads no width, and is drawn with nothing around it.
 */
export function NotificationTableBox({
  shape,
  children,
}: {
  shape: NotificationTableShape;
  children: ReactNode;
}) {
  if (shape.box === undefined) return children;
  return <div className={shape.box}>{children}</div>;
}

/**
 * One kind×channel toggle: a fetcher form whose submit flips the cell. While
 * ITS OWN send is in flight on the shared fetcher (the formData's
 * `set`/kind/channel match) the cell wears busy and cannot be pressed again
 * (README §8 inline progress, D-170); the other cells stay pressable, and
 * `aria-checked` keeps reflecting the saved value until revalidation.
 */
export function PreferenceToggle({
  fetcher,
  action,
  kind,
  channel,
  enabled,
  label,
}: {
  fetcher: FetcherWithComponents<unknown>;
  action: string;
  /** A core kind, or the key of a line a loaded EE module added. */
  kind: string;
  channel: NotificationExternalChannel;
  enabled: boolean;
  label: string;
}) {
  const { t } = useTranslation("notifications");
  const sending =
    fetcher.state !== "idle" &&
    fetcher.formData?.get("_action") === "set" &&
    fetcher.formData.get("kind") === kind &&
    fetcher.formData.get("channel") === channel;
  return (
    <fetcher.Form method="post" action={action} className="inline-flex">
      <input type="hidden" name="_action" value="set" />
      <input type="hidden" name="kind" value={kind} />
      <input type="hidden" name="channel" value={channel} />
      <input type="hidden" name="enabled" value={enabled ? "false" : "true"} />
      <Button
        type="submit"
        size="sm"
        variant={enabled ? "solid" : "outline"}
        role="switch"
        aria-checked={enabled}
        aria-label={label}
        busy={sending}
        disabled={sending}
        className={NOTIFICATION_SWITCH_CLASSES}
        data-testid={`notification-toggle-${kind}-${channel}`}
      >
        {enabled ? t("state.on") : t("state.off")}
      </Button>
    </fetcher.Form>
  );
}

/**
 * The saved-preference toast (D-152, D-170's completion line), fired ONCE per
 * `set` answer by the host that owns the shared toggle fetcher — keyed on the
 * echoed `set`'s identity, so revalidation never repeats it and the fourteen
 * cells reading the same fetcher never each announce it. `subscribe` and
 * `unsubscribe` answers carry no `set`: their result shows where the press
 * happened, and they stay silent (README §8).
 */
export function useNotificationSavedToast(data: unknown): void {
  const { t } = useTranslation("notifications");
  const announcedRef = useRef<unknown>(null);
  const set =
    typeof data === "object" && data !== null && "ok" in data && "set" in data ? data.set : null;
  useEffect(() => {
    if (set === null || announcedRef.current === set) return;
    announcedRef.current = set;
    toast({ title: t("savedToast"), variant: "success", dedupeKey: "notification-preference" });
  }, [set, t]);
}

/** RFC 7515 base64url → the BufferSource `pushManager.subscribe` wants. */
function urlBase64ToUint8Array(base64: string): Uint8Array {
  const paddingLength = (4 - (base64.length % 4)) % 4;
  const padding = "=".repeat(paddingLength);
  const normalized = (base64 + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = window.atob(normalized);
  return Uint8Array.from(raw, (char) => char.charCodeAt(0));
}

export type BrowserPushState =
  | "checking"
  | "ios_home_screen_required"
  | "unsupported"
  | "subscribed"
  | "not_subscribed"
  | "denied"
  | "error";

export interface BrowserPushMachine {
  state: BrowserPushState;
  /** True while a subscribe flow is in flight — a second launch must wait. */
  pending: boolean;
  /** True once the browser subscription exists and its registration fired. */
  subscribe: () => Promise<boolean>;
  unsubscribe: () => Promise<void>;
}

/** iPhone/iPad browser tabs cannot subscribe; a Home Screen web app can. */
function requiresIosHomeScreen(): boolean {
  const browser = navigator as Navigator & { standalone?: boolean };
  const iosDevice =
    /iPad|iPhone|iPod/.test(browser.userAgent) ||
    (browser.platform === "MacIntel" && browser.maxTouchPoints > 1);
  if (!iosDevice) return false;
  const standalone =
    browser.standalone === true ||
    window.matchMedia?.("(display-mode: standalone)").matches === true;
  return !standalone;
}

/**
 * The ONE browser-push state machine: detection, the subscribe/unsubscribe
 * verbs, and the server-refusal demotion live here so the matrix cells and
 * the push section read the same judgment — one probe, one interpretation.
 * Detection reads existing state and performs no writes; the service worker
 * registers and the permission prompt fires only inside subscribe(), on an
 * explicit click.
 */
export function useBrowserPush({
  action,
  vapidKey,
  subscriptions,
  active,
}: {
  action: string;
  vapidKey: string | null;
  subscriptions: ReadonlyArray<{ endpoint: string; disabledAt: string | null }>;
  /** Push is configured AND the hosting tab is the ACTIVE one — detection never runs otherwise. */
  active: boolean;
}): BrowserPushMachine {
  const fetcher = useFetcher();
  const [state, setState] = useState<BrowserPushState>("checking");
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);

  // Honest state: a server refusal of the registration (400) demotes the
  // optimistic "subscribed" — the browser-side subscription exists but the
  // server never accepted it.
  useEffect(() => {
    const isRegistrationRefused =
      fetcher.data !== undefined &&
      typeof fetcher.data === "object" &&
      // A registration cut off before the verdict was never accepted either (D-248).
      ("error" in fetcher.data || isTransportFailed(fetcher.data));
    if (isRegistrationRefused) {
      setState("error");
    }
  }, [fetcher.data]);

  useEffect(() => {
    // Keep-mounted tabs: the probe waits for activation.
    if (!active) return;
    let cancelled = false;
    async function detect() {
      if (requiresIosHomeScreen()) {
        if (!cancelled) setState("ios_home_screen_required");
        return;
      }
      if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
        if (!cancelled) setState("unsupported");
        return;
      }
      try {
        const registration = await navigator.serviceWorker.getRegistration("/");
        const subscription = await registration?.pushManager.getSubscription();
        if (cancelled) return;
        if (
          subscription !== null &&
          subscription !== undefined &&
          subscriptions.some(
            (row) => row.endpoint === subscription.endpoint && row.disabledAt === null,
          )
        ) {
          setState("subscribed");
        } else {
          setState("not_subscribed");
        }
      } catch {
        if (!cancelled) setState("not_subscribed");
      }
    }
    void detect();
    return () => {
      cancelled = true;
    };
  }, [active, subscriptions]);

  async function subscribe(): Promise<boolean> {
    // One flow at a time: a launch from another cell or the section button
    // must not stack a second prompt on an in-flight one.
    if (pendingRef.current || vapidKey === null) return false;
    pendingRef.current = true;
    setPending(true);
    try {
      // Register and request permission only after this explicit press.
      const registration = await navigator.serviceWorker.register("/sw.js", { scope: "/" });
      const permission = await Notification.requestPermission();
      if (permission !== "granted") {
        setState("denied");
        return false;
      }
      // register() resolves before the worker ACTIVATES, and subscribing on a
      // not-yet-active worker AbortErrors — a race the prompt's human latency
      // usually hides but a pre-granted permission hits deterministically.
      await navigator.serviceWorker.ready;
      const subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(vapidKey) as BufferSource,
      });
      const json = subscription.toJSON();
      if (json.keys?.p256dh === undefined || json.keys.auth === undefined) {
        setState("error");
        return false;
      }
      fetcher.submit(
        {
          _action: "subscribe",
          endpoint: subscription.endpoint,
          p256dh: json.keys.p256dh,
          auth: json.keys.auth,
        },
        { method: "post", action },
      );
      setState("subscribed");
      return true;
    } catch {
      setState("error");
      return false;
    } finally {
      pendingRef.current = false;
      setPending(false);
    }
  }

  async function unsubscribe(): Promise<void> {
    try {
      const registration = await navigator.serviceWorker.getRegistration("/");
      const subscription = await registration?.pushManager.getSubscription();
      if (subscription !== null && subscription !== undefined) {
        const endpoint = subscription.endpoint;
        await subscription.unsubscribe();
        fetcher.submit({ _action: "unsubscribe", endpoint }, { method: "post", action });
      }
      setState("not_subscribed");
    } catch {
      setState("error");
    }
  }

  return { state, pending, subscribe, unsubscribe };
}

/**
 * The browser opt-in section renders only information that changes the next
 * action. The subscribe/unsubscribe verb already communicates the ordinary
 * state, so a status line is reserved for checking, blocking, and failure.
 */
export function BrowserPushControl({ machine }: { machine: BrowserPushMachine }) {
  const { t } = useTranslation("notifications");
  const { state, pending, subscribe, unsubscribe } = machine;
  // The flow this hand started — through the browser's permission question and
  // the registration — is the one it spins for; a flow a table cell started
  // only puts it out of reach (§8).
  const [launched, setLaunched] = useState(false);

  const stateLabel =
    state === "checking"
      ? t("push.state.checking")
      : state === "ios_home_screen_required"
        ? t("push.state.iosHomeScreenRequired")
        : state === "unsupported"
          ? t("push.state.unsupported")
          : state === "denied"
            ? t("push.state.denied")
            : state === "error"
              ? t("push.state.error")
              : null;

  return (
    <div className="space-y-4 pt-4" data-testid="browser-push-control">
      {stateLabel === null ? null : (
        <p
          id="browser-push-state"
          className="text-fg-muted text-meta"
          data-testid="browser-push-state"
        >
          {stateLabel}
        </p>
      )}
      {state === "not_subscribed" || state === "error" ? (
        <Button
          size="sm"
          variant="solid"
          busy={launched}
          disabled={pending}
          onClick={() => {
            watchHandPressedInSection();
            setLaunched(true);
            void subscribe().finally(() => setLaunched(false));
          }}
          data-testid="push-subscribe"
        >
          {t("push.subscribe")}
        </Button>
      ) : null}
      {state === "subscribed" ? (
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            watchHandPressedInSection();
            void unsubscribe();
          }}
          data-testid="push-unsubscribe"
        >
          {t("push.unsubscribe")}
        </Button>
      ) : null}
    </div>
  );
}

/**
 * A push cell while this browser is not subscribed. checking keeps the SAVED
 * face disabled — SSR and hydration render the same markup and a subscribed
 * person sees no flicker on resolution; unsupported and denied are truly
 * inert; not_subscribed/error stay operable with an honest OFF whose one
 * operation is "switch on" = launch the subscribe flow.
 */
export function GatedPushToggle<Kind extends string>({
  kind,
  enabled,
  label,
  state,
  pending,
  launchingKind,
  onLaunch,
}: {
  kind: Kind;
  enabled: boolean;
  label: string;
  state: Exclude<BrowserPushState, "subscribed">;
  pending: boolean;
  launchingKind: Kind | null;
  onLaunch: (kind: Kind) => void;
}) {
  const { t } = useTranslation("notifications");
  const on = state === "checking" && enabled;
  const operable = state === "not_subscribed" || state === "error";
  // While any subscribe flow is in flight, only the launching cell stays
  // interactive (busy); the rest must not stack a second prompt.
  const blocked = launchingKind !== null ? launchingKind !== kind : pending;
  return (
    <Button
      size="sm"
      variant={on ? "solid" : "outline"}
      role="switch"
      aria-checked={on}
      aria-label={label}
      aria-describedby={
        state === "checking" || state === "unsupported" || state === "denied"
          ? "browser-push-state"
          : undefined
      }
      disabled={!operable || blocked}
      busy={launchingKind === kind}
      onClick={() => onLaunch(kind)}
      className={NOTIFICATION_SWITCH_CLASSES}
      data-testid={`notification-toggle-${kind}-push`}
    >
      {on ? t("state.on") : t("state.off")}
    </Button>
  );
}
