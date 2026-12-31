import { useEffect, useRef, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { useFetcher } from "react-router";
import type { CandidateDecisionRefusalReason } from "../decisions.server";
import { CANDIDATE_DECISIONS_HREF } from "../lib/candidate-home";
import { STAFF_DECISIONS_HREF } from "../lib/staff-home";
import { inFlightPollReadSerial, replaceStalePollRead } from "../lib/vanishing";
import type { DecideActionData } from "./decision-card";
import { decideRefusalText, employerDecideRefusalText } from "./decision-refusal-text";
import { decisionUndoneCopy } from "./decision-toast-copy";
import {
  type DecisionUndoRequest,
  getDecisionUndoQueue,
  getServerDecisionUndoQueue,
  subscribeDecisionUndo,
  takeDecisionUndo,
} from "./decision-undo";
import type { EmployerDecideActionData } from "./employer-decision-card";
import { toast } from "./ui/toast";
import { isTransportFailed, sendFailedText } from "../lib/transport-failure";
import { useSendFailedInPlace } from "../lib/use-send-failed";

/**
 * The resident half of the decision-undo channel: mounted once beside the
 * root `Toaster`, it owns the ONE fetcher that posts compensating
 * `_action=decide` fields to the realm's decide path (`/org/decisions` for
 * staff, `/decisions` for the candidate), so pressing undo works after the
 * issuing surface unmounted (docs/decisions/0138 rule 3). Requests drain
 * serially — the next submits only when the previous answered. The refused
 * report picks its vocabulary by the request's realm; the undone report picks
 * its copy by what was undone (`decisionUndoneCopy`).
 */

function undoFormData(request: DecisionUndoRequest): FormData {
  const form = new FormData();
  form.set("_action", "decide");
  for (const [key, value] of Object.entries(request.fields)) {
    if (typeof value === "string") form.set(key, value);
    else for (const entry of value) form.append(key, entry);
  }
  return form;
}

export function DecisionUndoSender() {
  const { t: tCandidate } = useTranslation("decisions");
  const { t: tStaff } = useTranslation("staffDecisions");
  const fetcher = useFetcher<DecideActionData | EmployerDecideActionData>();
  // A cut-off undo is this sender's own error toast, so the page's Banner
  // leaves it out (D-248).
  useSendFailedInPlace(fetcher.data);
  const pending = useSyncExternalStore(
    subscribeDecisionUndo,
    getDecisionUndoQueue,
    getServerDecisionUndoQueue,
  );
  const inFlightRef = useRef<DecisionUndoRequest | null>(null);
  // The poll read in flight when the undo's answer showed: it started before
  // the undo's write, and if it is still out when the fetcher is back to idle
  // it would land the list without the row the undo brought back.
  const staleReadRef = useRef<number | null>(null);

  // Consume the in-flight result as soon as the action answers (during
  // loading — the sender never unmounts, but reporting early keeps the toast
  // ahead of the revalidation the answer triggers).
  useEffect(() => {
    if (fetcher.state === "submitting" || fetcher.data === undefined) return;
    const inFlight = inFlightRef.current;
    if (inFlight === null) return;
    inFlightRef.current = null;
    // An interrupted request leaves undo unconfirmed. Report the failure without
    // claiming success (D-248).
    if (isTransportFailed(fetcher.data)) {
      toast({ title: sendFailedText(tStaff, fetcher.data), variant: "error" });
      return;
    }
    if ("refused" in fetcher.data) {
      toast({
        title:
          inFlight.realm === "staff"
            ? employerDecideRefusalText(
                tStaff,
                fetcher.data.refused as Extract<
                  EmployerDecideActionData,
                  { refused: unknown }
                >["refused"],
              )
            : decideRefusalText(
                tCandidate,
                fetcher.data.refused as CandidateDecisionRefusalReason | "invalid_submission",
              ),
        variant: "error",
      });
      return;
    }
    staleReadRef.current = inFlightPollReadSerial();
    // The report says what happened to the thing undone — literal keys per
    // arm keep extraction complete.
    const copy = decisionUndoneCopy(inFlight);
    if (copy === "staffScheduleCancelled") {
      toast({
        title: tStaff("toast.scheduleUndone"),
        description: tStaff("toast.scheduleUndoneNote"),
      });
    } else if (copy === "staffInterviewCancelled") {
      toast({ title: tStaff("toast.interviewCancelled") });
    } else if (copy === "candidateInterviewCancelled") {
      toast({ title: tCandidate("toast.interviewCancelled") });
    } else if (copy === "staffReturned") {
      toast({ title: tStaff("toast.undone"), description: tStaff("toast.undoneNote") });
    } else if (copy === "candidateTitleOnly") {
      toast({ title: tCandidate("toast.undone") });
    } else {
      toast({ title: tCandidate("toast.undone"), description: tCandidate("toast.undoneNote") });
    }
  }, [fetcher.state, fetcher.data, tCandidate, tStaff]);

  // The undo settled (answer and its re-read landed): a poll read seen in
  // flight at the answer and still out now would land last — replace it.
  useEffect(() => {
    if (fetcher.state !== "idle" || staleReadRef.current === null) return;
    const serial = staleReadRef.current;
    staleReadRef.current = null;
    replaceStalePollRead(serial);
  }, [fetcher.state]);

  // Serial drain: one request in flight at a time, next only on idle.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the fetcher handle is render-stable state; the drain keys on the queue and the fetcher cycle
  useEffect(() => {
    const cannotSubmitNext =
      fetcher.state !== "idle" || inFlightRef.current !== null || pending.length === 0;
    if (cannotSubmitNext) return;
    const next = takeDecisionUndo();
    if (next === undefined) return;
    inFlightRef.current = next;
    const action = next.realm === "staff" ? STAFF_DECISIONS_HREF : CANDIDATE_DECISIONS_HREF;
    fetcher.submit(undoFormData(next), { method: "post", action });
  }, [pending, fetcher.state]);

  return null;
}
