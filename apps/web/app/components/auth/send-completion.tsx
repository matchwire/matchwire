import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { FetcherWithComponents } from "react-router";
import { afterBeat, afterScrimLeaves, focusIsUnclaimed } from "../landing-focus";
import { Banner } from "../ui/banner";
import { Button } from "../ui/button";
import { cn, FOCUS_RING } from "../ui/cn";
import { useKeptHand } from "../ui/kept-hand";

/**
 * Shared completion surface for every auth-mail send (the send-completion
 * grammar): echo the exact address the person typed, offer resend, guide
 * non-delivery, and link back to the form for a typo fix. The echo derives
 * ONLY from the typed input — never from account existence — so the
 * rendering stays identical for registered and unregistered addresses.
 * The magic-link surface applies it first; the reset/verification send
 * surfaces converge on it as they are reworked.
 */

/** The slice of the owning surface's fetcher this component drives. */
type SendCompletionFetcher = Pick<FetcherWithComponents<unknown>, "Form" | "state">;

export type SendCompletionProps = {
  /** The address exactly as the person typed it — the only admissible source. */
  sentTo: string;
  /** Surface-specific supplement rendered under the echo line. */
  note: string;
  /**
   * The owning surface's shared fetcher: the resend posts through it so its
   * latest-wins data keeps driving the surface's sent/error state; without
   * JavaScript the form degrades to a plain document POST.
   */
  fetcher: SendCompletionFetcher;
  /** Hidden fields the resend re-POST carries (intent/email/returnTo …). */
  resendFields: Readonly<Record<string, string>>;
  /** GET link back to the form state — the no-JS path for fixing a typo. */
  changeAddressHref: string;
  /** JS enhancement: return to the form state in place, without a navigation. */
  onChangeAddress?: () => void;
  /** Page-wide mutual exclusion from the owning surface. */
  disabled?: boolean;
  className?: string;
};

// The magic-link plugin declares a 60-second rate-limit window on its send
// endpoint; the client cooldown keeps resends structurally inside it.
const RESEND_COOLDOWN_SECONDS = 60;

// The box looks once a beat while the scrim holds focus: as long as the
// landing's third arm waits for it (thirty rounds of two beats).
const BOX_SCRIM_WAIT_BEATS = 60;

export function SendCompletion({
  sentTo,
  note,
  fetcher,
  resendFields,
  changeAddressHref,
  onChangeAddress,
  disabled,
  className,
}: SendCompletionProps) {
  const { t } = useTranslation("auth");
  // The cooldown is a client-side enhancement: SSR renders the button
  // enabled so the no-JS degradation is a plain submit, and hydration arms
  // the first window.
  const [remainingSeconds, setRemainingSeconds] = useState(0);
  useEffect(() => {
    setRemainingSeconds(RESEND_COOLDOWN_SECONDS);
  }, []);
  // The face that replaced the pressed hand takes the focus that hand
  // dropped: one opening beat after it appears, a focus nobody holds goes to
  // this box, whose name is the sent line. The page's heading would put the
  // next Tab back into a form still standing above it (the magic link's).
  // A send that rode a navigation (the register's) may answer under the
  // scrim, which holds focus while it fades: the box waits beat by beat for
  // it to leave the page and takes focus one beat later, the order a screen
  // reader follows on the fetcher sends.
  const boxRef = useRef<HTMLElement>(null);
  useEffect(
    () =>
      afterScrimLeaves({ step: afterBeat, rounds: BOX_SCRIM_WAIT_BEATS, settle: afterBeat }, () => {
        if (focusIsUnclaimed(document)) boxRef.current?.focus({ preventScroll: true });
      }),
    [],
  );
  // Re-arm the window when a resend round-trip completes; a refused resend
  // unmounts this component (the surface falls back to form + error banner),
  // so only successful resends restart it.
  const inFlight = useRef(false);
  const submitting = fetcher.state !== "idle";
  useEffect(() => {
    if (submitting) {
      inFlight.current = true;
      return;
    }
    if (inFlight.current) {
      inFlight.current = false;
      setRemainingSeconds(RESEND_COOLDOWN_SECONDS);
    }
  }, [submitting]);
  const counting = remainingSeconds > 0;
  // A resend's own answer starts the next window, which turns the hand off:
  // the person who pressed it with the focus on it keeps their place through
  // the window, and the hand is theirs to press again when it ends. Never
  // forgotten on an answer — a send cut off starts the window too, so no
  // answer leaves this hand available.
  const { kept, keep, release } = useKeptHand<"resend">();
  useEffect(() => {
    if (!counting) return;
    const timer = setInterval(() => {
      setRemainingSeconds((seconds) => Math.max(0, seconds - 1));
    }, 1000);
    return () => clearInterval(timer);
  }, [counting]);

  const sentLine = t("sendCompletion.sentTo", { email: sentTo });
  return (
    <section
      ref={boxRef}
      aria-label={sentLine}
      tabIndex={-1}
      className={cn("flex flex-col gap-3 outline-none", className)}
      data-testid="send-completion"
    >
      <Banner variant="success" data-testid="send-completion-address">
        {sentLine}
      </Banner>
      <p className="m-0 text-fg-muted text-sub">{note}</p>
      <fetcher.Form method="post" onSubmit={(event) => keep("resend", event.currentTarget)}>
        {Object.entries(resendFields).map(([name, value]) => (
          <input key={name} type="hidden" name={name} value={value} />
        ))}
        <Button
          type="submit"
          variant="outline"
          busy={submitting}
          disabled={disabled === true || submitting || counting}
          keepsFocus={kept === "resend"}
          onBlur={(event) => release("resend", event.currentTarget)}
          data-testid="send-completion-resend"
        >
          {counting
            ? t("sendCompletion.resendCooldown", { seconds: remainingSeconds })
            : t("sendCompletion.resend")}
        </Button>
      </fetcher.Form>
      <div data-testid="send-completion-guide">
        <p className="m-0 font-medium text-fg text-sub">{t("sendCompletion.guideTitle")}</p>
        <ul className="m-0 mt-1 flex list-disc flex-col gap-1 p-0 ps-5 text-fg-muted text-sub">
          <li>{t("sendCompletion.guideSpam")}</li>
          <li>
            {t("sendCompletion.guideAddress")}{" "}
            <a
              href={changeAddressHref}
              data-testid="send-completion-change-address"
              className={cn("text-wire-text underline underline-offset-2", FOCUS_RING)}
              onClick={
                onChangeAddress === undefined
                  ? undefined
                  : (event) => {
                      event.preventDefault();
                      onChangeAddress();
                    }
              }
            >
              {t("sendCompletion.changeAddress")}
            </a>
          </li>
        </ul>
      </div>
    </section>
  );
}
