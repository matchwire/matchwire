import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { useFetcher, useLocation, useNavigate } from "react-router";
import { isTransportFailed, sendFailedText, type TransportFailed } from "../lib/transport-failure";
import { useSendFailedInPlace } from "../lib/use-send-failed";
import { toast } from "./ui/toast";

/**
 * The duplicate's undo channel (docs/decisions/0138 rule 3): the brief
 * that announced the new draft may be gone when the user selects Undo inside
 * the window, and a fetcher owned by an unmounted page never reports. So the
 * brief PUBLISHES the request here (module-level, like `toast()` itself) and
 * the one resident sender beside the root `Toaster` posts `discard-draft` to
 * that job's brief action, says what happened, and lands on the draft list
 * when the person sent it from that job's pages and is still there or on the
 * plain list (where the deleted brief's own redirect takes them).
 */
export type DraftDiscardRequest = {
  jobId: string;
  expectedVersion: number;
  /**
   * The completion toast, translated by the brief that raised the undo: the
   * sender lives in the root, whose graph decides the entrance catalog, so it
   * speaks no product namespace of its own (a refusal's sentence is the
   * server's).
   */
  doneTitle: string;
};

type DiscardAnswer = { ok: true; discarded: true } | { error: string } | TransportFailed;

const EMPTY: readonly DraftDiscardRequest[] = [];
let queue: readonly DraftDiscardRequest[] = EMPTY;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

/** Publish one discard from anywhere; the resident sender delivers it. */
export function requestDraftDiscard(request: DraftDiscardRequest): void {
  queue = [...queue, request];
  emit();
}

function takeDraftDiscard(): DraftDiscardRequest | undefined {
  const [next, ...rest] = queue;
  if (next === undefined) return undefined;
  queue = rest.length === 0 ? EMPTY : rest;
  emit();
  return next;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Mounted once beside the root `Toaster`. */
export function DraftDiscardSender() {
  const { t } = useTranslation("common");
  const fetcher = useFetcher<DiscardAnswer>();
  // The cut-off discard is this sender's own error toast, so the page's
  // Banner leaves it out (D-248).
  useSendFailedInPlace(fetcher.data);
  const pending = useSyncExternalStore(
    subscribe,
    () => queue,
    () => EMPTY,
  );
  const inFlight = useRef<DraftDiscardRequest | null>(null);
  // What `fetcher.data` held when the in-flight request left, and whether its
  // submit has settled: a request is finished by its OWN settled submit (a
  // fast round trip can batch submitting, loading and idle into one render,
  // so no observed state is evidence), and only data that changed since it
  // left is its answer — a thrown action leaves `data` as the previous
  // request's, which must never be reported again nor wedge the drain.
  const dataBefore = useRef<DiscardAnswer | undefined>(undefined);
  const settled = useRef(false);
  const [settledCount, setSettledCount] = useState(0);
  /** Whether the person was on that job's pages when the request left. */
  const onJobAtSubmit = useRef(false);
  const location = useLocation();
  const pathname = useRef(location.pathname);
  pathname.current = location.pathname;
  const navigate = useNavigate();

  // Finish on idle. The deleted brief's own revalidation redirects to the
  // plain list, so "still there" reads from where the person was when the
  // request left: on that job's pages then, and on those pages or the plain
  // list now (the redirect's own target), lands on the draft list.
  useEffect(() => {
    const done = inFlight.current;
    if (done === null || settledCount === 0 || !settled.current || fetcher.state !== "idle") return;
    inFlight.current = null;
    settled.current = false;
    const answer = fetcher.data === dataBefore.current ? undefined : fetcher.data;
    if (answer === undefined) return;
    // Cut off before the verdict: the draft still stands, so the discard says
    // so as its refusal would (no page of its own carries a Banner here).
    if (isTransportFailed(answer)) {
      toast({
        title: sendFailedText(t, answer),
        variant: "error",
        dedupeKey: "job-duplicate-discarded",
      });
      return;
    }
    if ("error" in answer) {
      toast({ title: answer.error, variant: "error", dedupeKey: "job-duplicate-discarded" });
      return;
    }
    toast({ title: done.doneTitle, dedupeKey: "job-duplicate-discarded" });
    const here = pathname.current;
    if (onJobAtSubmit.current && (here === "/jobs" || here.startsWith(`/jobs/${done.jobId}`))) {
      // Replace: the deleted brief and its redirect are not places to go Back to.
      void navigate("/jobs?tab=draft", { replace: true });
    }
  }, [settledCount, fetcher.state, fetcher.data, navigate, t]);

  // Serial drain: the next request submits only once the previous finished.
  useEffect(() => {
    if (inFlight.current !== null || fetcher.state !== "idle" || pending.length === 0) return;
    const next = takeDraftDiscard();
    if (next === undefined) return;
    inFlight.current = next;
    dataBefore.current = fetcher.data;
    settled.current = false;
    onJobAtSubmit.current = pathname.current.startsWith(`/jobs/${next.jobId}`);
    const form = new FormData();
    form.set("intent", "discard-draft");
    form.set("expectedVersion", String(next.expectedVersion));
    form.set("_panel", "1");
    void fetcher
      .submit(form, { method: "post", action: `/jobs/${next.jobId}/brief` })
      .finally(() => {
        settled.current = true;
        setSettledCount((count) => count + 1);
      });
  }, [pending, fetcher]);

  return null;
}
