import {
  DRAFTING_INSTRUCTION_MAX_LENGTH,
  DRAFTING_MOMENTS,
  type DraftingMoment,
} from "@matchwire/schema";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useFetcher } from "react-router";
import { isTransportFailed } from "../../lib/transport-failure";
import { Banner } from "../ui/banner";
import { Button } from "../ui/button";
import { SendFailedBanner } from "../ui/send-failed-banner";
import { Textarea } from "../ui/input";
import { toast } from "../ui/toast";

/**
 * Each drafting context has its own instruction. Load the candidate's override if present
 * and keep the default available for restoration.
 */

export interface DraftingSettingsData {
  instructions: Record<DraftingMoment, { instruction: string; isDefault: boolean }>;
  defaults: Record<DraftingMoment, string>;
}

export function DraftingSettings({ data, action }: { data: DraftingSettingsData; action: string }) {
  const { t } = useTranslation("settings");
  return (
    <div className="space-y-7" data-testid="drafting-settings">
      <h2 className="font-semibold text-fg text-section">{t("drafting.title")}</h2>
      {DRAFTING_MOMENTS.map((moment) => (
        <MomentSection
          key={moment}
          moment={moment}
          initial={data.instructions[moment].instruction}
          fallback={data.defaults[moment]}
          action={action}
        />
      ))}
    </div>
  );
}

function MomentSection({
  moment,
  initial,
  fallback,
  action,
}: {
  moment: DraftingMoment;
  /** The instruction in force when the tab was read. */
  initial: string;
  /** Restore default replaces the current instruction with this text. */
  fallback: string;
  action: string;
}) {
  const { t } = useTranslation("settings");
  const [instruction, setInstruction] = useState(initial);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  // Completion raises the page-save toast (§1-6); a refusal lands in the
  // section's Banner. The box keeps what the person typed either way.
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
    if ("ok" in saveFetcher.data) toast({ title: t("drafting.savedToast") });
  }, [saveFetcher.state, saveFetcher.data, t]);
  // A refusal belongs to the text that was refused: Restore default replaces that
  // text, so it takes the refusal's Banner down with it; the next save
  // raises its own verdict again.
  const [errorDismissed, setErrorDismissed] = useState(false);
  const saveErrored =
    !errorDismissed && saveFetcher.data !== undefined && "error" in saveFetcher.data;
  const busy = saveFetcher.state !== "idle";
  // Literal keys so the i18n extractor can discover them.
  const heading = moment === "match" ? t("drafting.match.heading") : t("drafting.outreach.heading");
  const fieldLabel = moment === "match" ? t("drafting.match.field") : t("drafting.outreach.field");

  return (
    <section className="space-y-2" aria-label={heading} data-testid={`drafting-section-${moment}`}>
      <h3 className="font-semibold text-body text-fg">{heading}</h3>
      {saveErrored ? (
        <Banner variant="error" data-testid={`drafting-error-${moment}`}>
          {(saveFetcher.data as { error: string }).error}
        </Banner>
      ) : null}
      {/* A save cut off before the verdict: the box keeps the text and
          Save is its own retry (D-248); no toast, since nothing was saved.
          Restore default takes it down like the refusal above — it was about the
          replaced text. */}
      {!errorDismissed && isTransportFailed(saveFetcher.data) ? (
        <SendFailedBanner failed={saveFetcher.data} />
      ) : null}
      <Textarea
        ref={textareaRef}
        aria-label={fieldLabel}
        name="instruction"
        value={instruction}
        maxLength={DRAFTING_INSTRUCTION_MAX_LENGTH}
        rows={5}
        onChange={(event) => setInstruction(event.currentTarget.value)}
        data-testid={`drafting-${moment}`}
      />
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="solid"
          busy={busy}
          disabled={busy}
          onClick={() => {
            setErrorDismissed(false);
            savePendingRef.current = true;
            saveFetcher.submit(
              { _action: "save", moment, instruction: instruction },
              { method: "post", action },
            );
          }}
          data-testid={`drafting-save-${moment}`}
        >
          {t("drafting.save")}
        </Button>
        <Button
          type="button"
          variant="outline"
          onClick={() => {
            setInstruction(fallback);
            setErrorDismissed(true);
            textareaRef.current?.focus();
          }}
          data-testid={`drafting-reset-${moment}`}
        >
          {t("drafting.reset")}
        </Button>
      </div>
    </section>
  );
}
