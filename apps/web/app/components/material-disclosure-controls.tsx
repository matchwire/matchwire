import type { MaterialDisclosurePolicy } from "@matchwire/schema";
import { materialDisclosurePolicySchema } from "@matchwire/schema";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { useFetcher } from "react-router";
import type { ImportTraySourceView } from "../import-tray.server";
import { isTransportFailed } from "../lib/transport-failure";
import { useAnswerInPlace } from "./ui/answer-in-place-focus";
import { Banner } from "./ui/banner";
import { Button } from "./ui/button";
import { Chip } from "./ui/chip";
import { Confirm } from "./ui/confirm";
import { Disclosure, DisclosureContent, DisclosureTrigger } from "./ui/disclosure";
import { FilterPill } from "./ui/filter-pill";
import { cn, FOCUS_RING } from "./ui/cn";
import { useKeptHand } from "./ui/kept-hand";
import { Select } from "./ui/select";

/**
 * Keep the current sharing state distinct from the policy for future openings. An
 * existing grant can outlast a change of policy (ADR-0159). Apply policy edits without
 * confirmation because they neither open nor close access (D-002, D-050, D-051). Warn
 * where a named company actually gains access. Use the error tone for warnings and
 * reserve amber for records of human decisions (design §§4, 9).
 */

/**
 * A count sentence in two parts that each stay on one line (D-325): the lead
 * up to the first digit — any space the sentence holds there included — and
 * the count with its unit, from that digit to the end. A sentence without a
 * digit is one part. Joined, the parts are the sentence.
 */
export function splitBeforeCount(sentence: string): [string] | [string, string] {
  const at = sentence.search(/\p{Nd}/u);
  return at > 0 ? [sentence.slice(0, at), sentence.slice(at)] : [sentence];
}

/**
 * The card row's one current-value entrance: policy plus active-share count.
 * The tag is a wrapping row (D-325): a count sentence that does not fit beside
 * the policy moves whole to the line below it, and only a sentence longer than
 * the tag itself folds — once, before the count, never between the count and
 * its unit.
 */
function MaterialDisclosureSummary({ source }: { source: ImportTraySourceView }) {
  const { t } = useTranslation("profile");
  const grantedCount = source.disclosure.shares.filter((share) => share.state === "granted").length;
  const [lead, count] =
    grantedCount > 0
      ? splitBeforeCount(`· ${t("materials.sharedChip", { shared: grantedCount })}`)
      : [];
  return (
    <FilterPill className="flex-wrap justify-center gap-y-0">
      <span data-testid={`material-disclosure-${source.id}`}>
        {source.disclosure.policy === "private"
          ? t("materials.privateChip")
          : t(`materials.policy.${source.disclosure.policy}`)}
      </span>
      {lead !== undefined ? (
        <span data-testid={`material-shared-${source.id}`}>
          <span className="whitespace-nowrap">{lead}</span>
          {count === undefined ? null : (
            <>
              <wbr />
              <span className="whitespace-nowrap">{count}</span>
            </>
          )}
        </span>
      ) : null}
    </FilterPill>
  );
}

export function MaterialPolicyHelp({ id }: { id: string }) {
  const { t } = useTranslation("profile");
  return (
    <div id={id} className="flex flex-col gap-1 text-fg-muted text-meta">
      <p>{t("materials.policyAutomatic")}</p>
      <p>{t("materials.policyChanges")}</p>
      <p>{t("materials.policyRequests")}</p>
    </div>
  );
}

export function MaterialDisclosureControls({
  source,
  action,
  fetcher,
  secondaryAction,
}: {
  source: ImportTraySourceView;
  /** Where the disclosure verbs post (the candidate profile). */
  action: string;
  /** Shelf-shared fetcher — one in-flight disclosure change at a time. */
  fetcher: ReturnType<typeof useFetcher<{ error?: string }>>;
  /** A same-row non-disclosure action, currently the stored-original download. */
  secondaryAction?: ReactNode;
}) {
  const { t } = useTranslation("profile");
  const disclosure = source.disclosure;
  const [nextPolicy, setNextPolicy] = useState<MaterialDisclosurePolicy>(disclosure.policy);
  const [armedShare, setArmedShare] = useState<string | null>(null);
  // A withdrawn share stays in its row, and its state says the answer where
  // the pressed hand stood: that state takes the focus the hand held (D-436).
  const withdrawn = useAnswerInPlace();

  const busy = fetcher.state !== "idle";
  // All materials share a fetcher. Only the Change button that was pressed
  // spins, and it keeps the focus through its send. Read again at each answer
  // rather than only as the rail idles: a send cut off at once can be answered
  // without `busy` having changed in between, and the hand would spin for the
  // next material's send.
  const [sending, setSending] = useState(false);
  const answer = fetcher.data;
  useEffect(() => {
    void answer;
    if (!busy) setSending(false);
  }, [busy, answer]);
  // Once the send is through, the policy it asked for is the current one and
  // the hand is unavailable for as long as the selection stays: the person who
  // pressed it with the focus on it keeps their place until they move on.
  // Remembered as the policy that press asked for, so the hand is kept only as
  // that press's answer. A send that was cut off or refused left the hand
  // available, and whatever turns it off later is not that press's answer.
  const { kept, keep, release, forget } = useKeptHand<MaterialDisclosurePolicy>();
  const asked = useRef(false);
  useEffect(() => {
    if (!asked.current) return;
    asked.current = false;
    if (answer !== undefined && (isTransportFailed(answer) || answer.error !== undefined)) forget();
  }, [answer, forget]);
  // Scripted submits, like the withdraw verb below: the idle SSR markup
  // carries no write path (materials-shelf.test.tsx pins it), and the closed
  // DisclosureContent is force-mounted, so a standing form would surface there.
  const submitVerb = (payload: Record<string, string>) => {
    fetcher.submit(payload, { method: "post", action });
  };

  return (
    <Disclosure
      className="flex flex-col gap-2"
      data-testid={`material-disclosure-block-${source.id}`}
    >
      <div
        className="flex flex-wrap items-center gap-x-3 gap-y-1"
        data-testid={`material-actions-${source.id}`}
      >
        <DisclosureTrigger data-testid={`material-disclosure-toggle-${source.id}`}>
          <MaterialDisclosureSummary source={source} />
        </DisclosureTrigger>
        {secondaryAction}
      </div>
      <DisclosureContent className="flex flex-col gap-3">
        {fetcher.data !== undefined && fetcher.data.error !== undefined ? (
          <Banner variant="error" data-testid="material-disclosure-error">
            {fetcher.data.error}
          </Banner>
        ) : null}

        {/* Policy: who the material auto-opens for. Applies on the one press.
            Offered only for a row that can be shared at all. */}
        {source.canShare ? (
          <div className="flex flex-col gap-1.5">
            <MaterialPolicyHelp id={`material-policy-help-${source.id}`} />
            <label className="text-fg-muted text-meta" htmlFor={`material-policy-${source.id}`}>
              {t("materials.policyLabel")}
            </label>
            <div className="flex flex-wrap items-center gap-2">
              <Select
                id={`material-policy-${source.id}`}
                aria-describedby={`material-policy-help-${source.id}`}
                variant="compact"
                value={nextPolicy}
                disabled={busy}
                onChange={(event) => {
                  const parsed = materialDisclosurePolicySchema.safeParse(event.target.value);
                  if (parsed.success) setNextPolicy(parsed.data);
                }}
                data-testid={`material-policy-select-${source.id}`}
              >
                <option value="private">{t("materials.policyOption.private")}</option>
                <option value="on_match">{t("materials.policy.on_match")}</option>
                <option value="on_scheduling">{t("materials.policy.on_scheduling")}</option>
                <option value="on_interview_passed">
                  {t("materials.policy.on_interview_passed")}
                </option>
              </Select>
              <Button
                type="button"
                size="control-compact"
                busy={sending && busy}
                disabled={busy || nextPolicy === disclosure.policy}
                keepsFocus={kept === disclosure.policy}
                onBlur={(event) => {
                  if (kept !== null) release(kept, event.currentTarget);
                }}
                onClick={(event) => {
                  setSending(true);
                  asked.current = true;
                  keep(nextPolicy, event.currentTarget);
                  submitVerb({
                    _action: "set-material-policy",
                    sourceId: source.id,
                    policy: nextPolicy,
                  });
                }}
                data-testid={`material-policy-apply-${source.id}`}
              >
                {t("materials.policyApply")}
              </Button>
            </div>
          </div>
        ) : null}

        {/* Share standings: the existing per-company relations + withdraw. */}
        {disclosure.shares.length > 0 ? (
          <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
            {disclosure.shares.map((share) => (
              <li
                key={share.organizationId}
                className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1"
                data-testid={`material-share-${source.id}-${share.organizationId}`}
              >
                <span className="min-w-0 truncate">{share.organizationName}</span>
                <span
                  // An open question takes the chip and itself to a line of
                  // their own, under the name, and wraps below the chip when
                  // the two do not fit: beside the name it would be squeezed,
                  // or wider than the row.
                  className={cn(
                    "flex items-center gap-2",
                    armedShare === `withdraw:${share.organizationId}` && "basis-full flex-wrap",
                  )}
                >
                  {share.state === "granted" ? (
                    <Chip key="granted" tier={1}>
                      {t("materials.shareState.granted")}
                    </Chip>
                  ) : (
                    <Chip
                      key="withdrawn"
                      tier="quiet"
                      ref={withdrawn.sentence}
                      tabIndex={-1}
                      className="outline-none"
                      data-testid={`material-share-state-${source.id}-${share.organizationId}`}
                    >
                      {t("materials.shareState.withdrawn")}
                    </Chip>
                  )}
                  {share.state === "granted" ? (
                    <Confirm
                      armed={armedShare === `withdraw:${share.organizationId}`}
                      onArmedChange={(next) =>
                        setArmedShare(next ? `withdraw:${share.organizationId}` : null)
                      }
                      trigger={
                        <button
                          type="button"
                          disabled={busy}
                          className={cn(
                            "coarse-hit-target text-fg-muted text-meta hover:underline disabled:opacity-60",
                            FOCUS_RING,
                          )}
                          data-testid={`material-share-withdraw-${source.id}-${share.organizationId}`}
                        >
                          {t("materials.shareWithdraw")}
                        </button>
                      }
                      question={
                        <span>
                          <span className="text-error-text">
                            {t("materials.confirm.downloadNote")}
                          </span>{" "}
                          {t("materials.confirm.withdrawQuestion", {
                            organizationName: share.organizationName,
                          })}
                        </span>
                      }
                    >
                      <Button
                        type="button"
                        variant="solid"
                        size="sm"
                        onClick={(event) => {
                          const row = event.currentTarget.closest("li");
                          if (row !== null) withdrawn.pressed(row);
                          setArmedShare(null);
                          submitVerb({
                            _action: "withdraw-material-share",
                            sourceId: source.id,
                            granteeOrganizationId: share.organizationId,
                          });
                        }}
                        data-testid={`material-share-withdraw-confirm-${source.id}-${share.organizationId}`}
                      >
                        {t("materials.shareWithdraw")}
                      </Button>
                    </Confirm>
                  ) : null}
                </span>
              </li>
            ))}
          </ul>
        ) : null}
      </DisclosureContent>
    </Disclosure>
  );
}
