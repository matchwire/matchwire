import { useEffect, useRef, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import {
  isSendTooLarge,
  readLastSend,
  readNoLastSend,
  sendFailedText,
  subscribeLastSend,
} from "../../lib/transport-failure";
import { useOwnSend } from "../../lib/use-in-page-save";
import { Banner } from "./banner";
import { Button } from "./button";

/**
 * Handle transport failures in the mounted page so drafts survive. Offer a retry here
 * only when the original submit control cannot already retry the same request (D-248).
 */
export function SendFailedBanner({
  failed,
  retry,
  className,
  "data-testid": testId = "send-failed",
}: {
  failed?: unknown;
  /** Sends the cut-off send again on its rail, and whether that rail carries a send now. */
  retry?: { send: () => boolean; busy: boolean };
  className?: string;
  "data-testid"?: string;
}) {
  const { t } = useTranslation("common");
  const last = useSyncExternalStore(subscribeLastSend, readLastSend, readNoLastSend);
  const spoken = failed ?? last?.failed;
  const busy = retry?.busy ?? false;
  const given = retry !== undefined;
  const offered = given && !isSendTooLarge(spoken);
  const { sending, markSent } = useOwnSend(busy);
  const button = useRef<HTMLButtonElement>(null);
  // An accepted press, then its resend seen on the way: the focus is settled
  // once the rail is idle and this Banner holds its hand again. In between,
  // the page's last cut-off send can be the new failure a render before the
  // rail's own answer is, and the Banner speaks for another hand without one.
  const press = useRef<"none" | "pressed" | "out">("none");

  useEffect(() => {
    if (sending) {
      if (press.current === "pressed") press.current = "out";
      return;
    }
    if (press.current !== "out" || !given || busy) return;
    press.current = "none";
    if (!offered) return;
    // The resend was cut off again and this Banner stayed. The pressed button
    // keeps the focus while it spins (`Button`); in a browser that never
    // moved the focus onto it, or dropped it, the focus is on the page and
    // comes back here. A focus the person moved to another control is left
    // alone.
    const focused = document.activeElement;
    if (focused === null || focused.contains(button.current)) button.current?.focus();
  }, [sending, given, busy, offered]);

  return (
    <Banner variant="error" className={className} data-testid={testId}>
      <span className="flex flex-wrap items-center gap-3">
        <span>{sendFailedText(t, spoken)}</span>
        {!offered ? null : (
          <Button
            ref={button}
            type="button"
            size="sm"
            busy={sending}
            disabled={busy}
            data-testid={`${testId}-retry`}
            onClick={() => {
              if (retry?.send() !== true) return;
              markSent();
              press.current = "pressed";
            }}
          >
            {t("action.retry", { defaultValue: "Try again" })}
          </Button>
        )}
      </span>
    </Banner>
  );
}
