import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Banner } from "./banner";
import { Button } from "./button";

/**
 * The face of a read that never reached the server's answer, in a vessel
 * that has nothing to show without it — an opened dialog's list, a settings
 * tab, a panel's body (design README §8, D-295). The route that was read
 * answered `ReadFailed` (`guardRead`) instead of letting the failure take the
 * page, so the vessel is still open and says so here, where the content
 * would have been, with the one hand that reads again. Same shape as
 * `SendFailedBanner`: one sentence and one small button that wrap inside
 * their own box.
 *
 * `failure` is the answer this Banner speaks for. A read that fails again
 * arrives as a new answer, and once nothing is on its way (`busy` is over)
 * the Banner is drawn anew for it, so the same sentence is announced again
 * (`role="alert"` speaks when it enters the page) — once per press. The
 * press that started that read keeps the keyboard where it was: the new
 * button takes the focus unless the person has moved it elsewhere. When the
 * read arrives, the vessel unmounts this Banner and decides where the focus
 * goes.
 *
 * Copy is the `common` keys, with `defaultValue` for an empty catalog
 * (ADR-0099).
 */
export function ReadFailedBanner({
  failure,
  retry,
  busy = false,
  className,
  "data-testid": testId = "read-failed",
}: {
  /** The failed answer spoken for; a new identity is a new failure. */
  failure: unknown;
  retry: () => void;
  /** The read `retry` started is on its way. */
  busy?: boolean;
  className?: string;
  "data-testid"?: string;
}) {
  const { t } = useTranslation("common");
  const [drawn, setDrawn] = useState({ failure, round: 0 });
  // Not while a read is still on its way: a vessel that reads two wires hears
  // their answers one at a time, and a Banner drawn anew on the first would
  // speak twice for one press and hand the focus to a button still spinning.
  if (!busy && drawn.failure !== failure) setDrawn({ failure, round: drawn.round + 1 });
  const button = useRef<HTMLButtonElement>(null);
  const pressed = useRef(false);

  useEffect(() => {
    if (drawn.round === 0 || !pressed.current) return;
    pressed.current = false;
    // The pressed button kept the focus while it spun (`Button`) and was then
    // replaced: the focus fell back to the page or to the vessel around it.
    // A focus the person moved to another control is left alone.
    const focused = document.activeElement;
    if (focused === null || focused.contains(button.current)) button.current?.focus();
  }, [drawn.round]);

  return (
    <Banner key={drawn.round} variant="error" className={className} data-testid={testId}>
      <span className="flex flex-wrap items-center gap-3">
        <span>
          {t("error.readFailed", {
            defaultValue: "Could not load. Check your connection and try again.",
          })}
        </span>
        <Button
          ref={button}
          type="button"
          size="sm"
          busy={busy}
          disabled={busy}
          data-testid={`${testId}-retry`}
          onClick={() => {
            pressed.current = true;
            retry();
          }}
        >
          {t("error.reload", { defaultValue: "Reload" })}
        </Button>
      </span>
    </Banner>
  );
}
