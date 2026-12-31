import type { EmployerReplyDecision } from "@matchwire/schema";
import { createContext, type ReactNode, useCallback, useContext, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useFetcher } from "react-router";
import type { ReadFailed } from "../lib/transport-failure";
import { useDeviceTimeZone } from "../lib/use-device-time-zone";
import { useKeptRead } from "../lib/use-kept-read";
import { formatZonedDateTime } from "../lib/zoned-time";
import type { WindowSupply } from "../routes/message-thread-window";
import { ReplyComposer, useEmployerDecideSubmission } from "./employer-decision-card";
import { MessageBubble } from "./message-bubbles";
import { messageActorLabel } from "./message-labels";
import { usePendingGrace } from "./panel-latency";
import { Spinner } from "./ui/icons";
import { resolveOverlayOpenFocusTarget } from "./ui/overlay-open-focus";
import { ReadFailedBanner } from "./ui/read-failed-banner";
import { SlideOver, SlideOverContent, SlideOverHeader, SlideOverTitle } from "./ui/slide-over";

/**
 * Opening chat from the reply card adds a second SlideOver
 * over whatever is judging — the list, or the decision panel — the
 * `DecisionCalendarHost` posture. The title names the candidate.
 * Expand opens `/messages/:ref`. Body: the thread's latest three messages as
 * the thread page's own bubbles, then the card's SAME reply form (the SAME
 * `/org/decisions` `kind=reply` post) — or, out of turn, the card's one
 * sentence instead of the form. Data rides the `/messages/:threadId/window`
 * wire; a not-found answer renders inside the panel and never reaches the
 * host's error boundary.
 *
 * A read that never reached the server's answer arrives as `ReadFailed`
 * (the wire's `clientLoader`) and is said where the messages go, with the one
 * hand that reads again (D-295): the panel stays open under its title, and
 * neither the progress mark nor the not-found sentence stands in for it.
 * Messages already shown stay, with the reply form and what was typed into
 * it, and the Banner is then said in the header's notice seat, pinned with
 * Close wherever the body is scrolled (`useKeptRead`, D-334).
 */

/**
 * What the card hands the host besides the decision: the card's own
 * out-of-turn state rides along, so the stacked panel hides the same reply
 * form the card does. Looking is free; replying is the addressee's — the
 * host never re-derives whose turn it is.
 */
interface DecisionChatOpenOptions {
  disabled: boolean;
  /** The card's own completion echo, so a reply sent from the stacked chat counts as the card's. */
  onDecided?: () => void;
}

export type DecisionChatOpener = (
  decision: EmployerReplyDecision,
  options: DecisionChatOpenOptions,
) => void;

const DecisionChatContext = createContext<DecisionChatOpener | null>(null);

/** The surface's chat opener, or null (the card falls back to the thread page link). */
export function useDecisionChat(): DecisionChatOpener | null {
  return useContext(DecisionChatContext);
}

/**
 * The read's key carries the latest arrival: a new message re-supplies the
 * same ref with a later instant, and a ref-only key would keep showing the
 * three messages read before it.
 */
function chatReadKey(decision: EmployerReplyDecision): string {
  return `decision-chat:${decision.ref}:${new Date(decision.latestMessageAt).toISOString()}`;
}

/** The host side: owns the open decision and mounts the panel next to its body. */
export function DecisionChatHost({ children }: { children: ReactNode }) {
  const [target, setTarget] = useState<{
    decision: EmployerReplyDecision;
    disabled: boolean;
    onDecided: (() => void) | undefined;
  } | null>(null);
  const [open, setOpen] = useState(false);
  const openerRef = useRef<HTMLElement | null>(null);
  const openChat = useCallback<DecisionChatOpener>((next, { disabled, onDecided }) => {
    // The opener is captured at call time: Radix has no Trigger here, so
    // the close returns focus through onCloseAutoFocus (the list panel's
    // own pattern).
    openerRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setTarget({ decision: next, disabled, onDecided });
    setOpen(true);
  }, []);
  return (
    <DecisionChatContext.Provider value={openChat}>
      {children}
      {target !== null ? (
        <DecisionChatPanel
          decision={target.decision}
          disabled={target.disabled}
          onDecided={target.onDecided}
          open={open}
          onOpenChange={setOpen}
          openerRef={openerRef}
        />
      ) : null}
    </DecisionChatContext.Provider>
  );
}

function DecisionChatPanel({
  decision,
  disabled,
  onDecided,
  open,
  onOpenChange,
  openerRef,
}: {
  decision: EmployerReplyDecision;
  disabled: boolean;
  onDecided: (() => void) | undefined;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  openerRef: { current: HTMLElement | null };
}) {
  const { t, i18n } = useTranslation("staffDecisions");
  const deviceTimeZone = useDeviceTimeZone();
  const readKey = chatReadKey(decision);
  const fetcher = useFetcher<WindowSupply | ReadFailed>({ key: readKey });
  const contentRef = useRef<HTMLDivElement | null>(null);
  const read = useKeptRead<WindowSupply>(fetcher, {
    readKey,
    open,
    read: () => void fetcher.load(`/messages/${decision.ref}/window`),
    // Return focus to Close unless the user moved it (D-245).
    onReadAgain: () => {
      const panel = contentRef.current;
      if (panel === null) return;
      const focused = document.activeElement;
      if (focused !== null && focused !== document.body && focused !== panel) return;
      resolveOverlayOpenFocusTarget(panel).focus({ preventScroll: true });
    },
  });
  const pendingOverdue = usePendingGrace(open && read.pending, decision.ref);
  const decide = useEmployerDecideSubmission({
    onOk: () => {
      onOpenChange(false);
      onDecided?.();
    },
  });
  const data = read.data;
  const threadWindow = data?.window ?? null;
  const timeZone = threadWindow?.timeZone ?? deviceTimeZone;
  const name = decision.subject.candidateName;
  const readFailed =
    read.failure === null ? null : (
      <ReadFailedBanner
        failure={read.failure}
        retry={read.retry}
        busy={read.reading}
        data-testid="decision-chat-read-failed"
      />
    );
  return (
    <SlideOver open={open} onOpenChange={onOpenChange}>
      <SlideOverContent
        ref={contentRef}
        className="md:max-w-xl"
        aria-describedby={undefined}
        data-testid="decision-chat-panel"
        onCloseAutoFocus={(event) => {
          const opener = openerRef.current;
          if (opener?.isConnected && opener !== document.body) {
            event.preventDefault();
            opener.focus();
          }
        }}
      >
        <SlideOverHeader
          expandHref={`/messages/${decision.ref}`}
          notice={data === undefined ? null : readFailed}
        >
          <SlideOverTitle data-testid="decision-chat-title">
            {name === null ? t("chat.titleNoName") : t("chat.title", { name })}
          </SlideOverTitle>
        </SlideOverHeader>
        <div
          className="flex flex-col gap-4 p-6"
          aria-busy={read.pending}
          data-testid="decision-chat-body"
        >
          {data === undefined ? readFailed : null}
          {data === undefined ? (
            pendingOverdue ? (
              <p
                className="m-0 flex items-center gap-2 text-body text-fg-muted"
                data-testid="panel-pending"
              >
                <Spinner />
              </p>
            ) : null
          ) : threadWindow === null ? (
            <p className="m-0 text-body text-fg-muted" data-testid="decision-chat-not-found">
              {t("messages:thread.notFound")}
            </p>
          ) : (
            <>
              {threadWindow.messages.length === 0 ? (
                <p
                  className="m-0 text-fg-faint text-sub"
                  data-testid="decision-chat-messages-empty"
                >
                  {t("messages:thread.messagesEmpty")}
                </p>
              ) : (
                <ol
                  className="m-0 flex list-none flex-col gap-2.5 p-0"
                  data-testid="decision-chat-messages"
                >
                  {threadWindow.messages.map((message) => (
                    <MessageBubble
                      key={message.id}
                      message={message}
                      viewerRole="employer"
                      senderLabel={messageActorLabel(t, message)}
                      meta={t("messages:thread.messageMeta", {
                        dateTime: formatZonedDateTime(
                          new Date(message.createdAt),
                          timeZone,
                          i18n.language,
                        ),
                      })}
                    />
                  ))}
                </ol>
              )}
              {disabled ? (
                <p className="m-0 text-fg-faint text-sub" data-testid="decision-chat-not-mine">
                  {t("card.notMine")}
                </p>
              ) : (
                <ReplyComposer
                  decision={decision}
                  decide={decide}
                  idPrefix="decision-chat-reply-body"
                />
              )}
            </>
          )}
        </div>
      </SlideOverContent>
    </SlideOver>
  );
}
