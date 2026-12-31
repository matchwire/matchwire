import { useEffect, useId, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useFetcher } from "react-router";
import { Banner } from "../ui/banner";
import { Switch } from "../ui/switch";
import { toast } from "../ui/toast";
import { SendFailedBanner } from "../ui/send-failed-banner";
import { isTransportFailed } from "../../lib/transport-failure";

/**
 * The delegation LEDGER: the one thing a person can leave to matchwire
 * (`docs/product-canon.md` §5 on delegation) — answering proposed interview
 * slots inside the availability they registered — as an on/off switch with
 * its state in words. On, the coordinator answers slots that fit; off, they
 * arrive on Decisions for the person to answer. No description sits under the
 * label and no per-slot history behind a disclosure: the name, the state word
 * and `role="switch"` say who answers (D-143). The switch never hides while
 * the intent is resting: the dormancy sentence says the grant sleeps instead
 * (the interlock itself lives in the coordinator's consume step, ADR-0165).
 * State is the SERVER's: `aria-checked` renders the revalidated loader state,
 * never an optimistic flip; refusals land in the section's Banner.
 */

export interface DelegationLedgerData {
  /** True while the saved intent derives no outward disclosure — the grant sleeps at the gate. */
  dormant: boolean;
  /** True = matchwire answers proposed slots inside the registered availability. */
  enabled: boolean;
}

export function DelegationLedger({
  ledger,
  action,
}: {
  ledger: DelegationLedgerData;
  action: string;
}) {
  const { t } = useTranslation("connections");
  const labelId = useId();
  // Completion raises the page-save toast (§1-6); a refusal lands in the
  // section's Banner. The switch reads the revalidated loader state.
  const saveFetcher = useFetcher<{ ok?: true; error?: string }>();
  // The flag goes up in the hand that sends, never on a render of the
  // in-flight state: the router updates inside a transition, and a fast answer
  // on a busy screen drops the `submitting` render altogether.
  const savePendingRef = useRef(false);
  useEffect(() => {
    if (
      saveFetcher.state === "submitting" ||
      !savePendingRef.current ||
      saveFetcher.data === undefined
    )
      return;
    savePendingRef.current = false;
    if ("ok" in saveFetcher.data) toast({ title: t("ledger.savedToast") });
  }, [saveFetcher.state, saveFetcher.data, t]);
  const saveErrored = saveFetcher.data !== undefined && "error" in saveFetcher.data;

  return (
    <section className="space-y-3" aria-label={t("ledger.heading")} data-testid="delegation-ledger">
      <h2 className="font-semibold text-fg text-section">{t("ledger.heading")}</h2>

      {saveErrored ? (
        <Banner variant="error" data-testid="ledger-save-error">
          {(saveFetcher.data as { error: string }).error}
        </Banner>
      ) : null}
      {isTransportFailed(saveFetcher.data) ? <SendFailedBanner failed={saveFetcher.data} /> : null}

      {ledger.dormant ? (
        <p className="text-fg-muted text-sub" data-testid="ledger-dormant-note">
          {t("ledger.dormantNote")}
        </p>
      ) : null}

      <article className="py-3" data-testid="ledger-item-slots">
        {/*
          The name's column never shrinks under its longest word: where that
          word and the state word with the switch do not fit one line, the
          row wraps and the pair moves under the name (D-299).
        */}
        <div className="flex flex-wrap items-center justify-between gap-3.5 max-[560px]:flex-col max-[560px]:items-start max-[560px]:gap-2">
          <div className="flex-1" data-testid="ledger-name-slots">
            <strong id={labelId} className="font-semibold text-body text-fg">
              {t("intent:delegation.verbs.slots.label")}
            </strong>
          </div>
          <div className="flex shrink-0 items-center gap-2.5">
            {/* The state in words beside the thumb (§5: never color or position alone). */}
            <span className="text-fg-muted text-meta" data-testid="ledger-state-slots">
              {ledger.enabled ? t("intent:delegation.auto.on") : t("intent:delegation.auto.off")}
            </span>
            {/*
              The coarse-pointer finger target is the Switch's own wordless
              label (D-064): 44×44 on a coarse pointer, the track's box on a
              fine one, reachable as `ledger-toggle-slots-target`. The accessible
              name comes from `aria-labelledby`, and focus stays on the button
              — through its own send too.
            */}
            <Switch
              checked={ledger.enabled}
              busy={saveFetcher.state !== "idle"}
              disabled={saveFetcher.state !== "idle"}
              aria-labelledby={labelId}
              onClick={() => {
                savePendingRef.current = true;
                saveFetcher.submit(
                  { _action: "save-delegation", enabled: ledger.enabled ? "0" : "1" },
                  { method: "post", action },
                );
              }}
              data-testid="ledger-toggle-slots"
            />
          </div>
        </div>
      </article>
    </section>
  );
}
