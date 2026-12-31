import {
  CONTACT_REQUEST_STAGES,
  type NameRequestStage,
  NAME_REQUEST_STAGES,
} from "@matchwire/schema";
import { type FormEvent, useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { data, Form } from "react-router";
import { orgActionErrorLabel } from "../components/org-action-labels";
import { OrgForbidden } from "../components/org-labels";
import { OrgNameField } from "../components/org-name-field";
import { OrgPageFrame } from "../components/org-page-frame";
import { Banner } from "../components/ui/banner";
import { Button } from "../components/ui/button";
import { cn, FOCUS_RING } from "../components/ui/cn";
import { Select } from "../components/ui/select";
import { SendFailedBanner } from "../components/ui/send-failed-banner";
import { SECTION_HEADING_CLASSES } from "../components/ui/section-heading";
import { getInstance } from "../i18n/i18next.server";
import { type TransportFailed, guardTransport } from "../lib/transport-failure";
import { useInPageSave } from "../lib/use-in-page-save";
import { useSendFailed } from "../lib/use-send-failed";
import { useSendingSelect } from "../lib/use-sending-select";
import {
  loadOrgProfile,
  loadSharingRequestStages,
  renameOrg,
  requireOrgAdmin,
  saveSharingRequestStage,
} from "../org.server";
import type { Route } from "./+types/org-profile";

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: loaderData?.metaTitle ?? "matchwire" }];
}

/**
 * The org tab holds two settings, each in its own section. The organization
 * name is ONE setting: the heading Organization name above a single row with
 * the input and Save (D-164) — no separate display line, no rename heading.
 * Under it, the stages at which matchwire asks a candidate for the name and
 * for contact details (ADR-0163, D-485): one row per item, a select that
 * saves on change. The raw id has no standing display (its only use is the
 * no-admin bootstrap guidance) and the 2FA policy lives on the
 * authentication tab. Admin-gated server-side by `requireOrgAdmin`.
 */
export async function loader({ request, context }: Route.LoaderArgs) {
  const { t } = getInstance(context);
  const metaTitle = t("org:profile.metaTitle");
  const gate = await requireOrgAdmin(request);
  if (!gate.ok) {
    // A non-admin opening the tab directly gets the tab's own 403 — never a
    // silent move elsewhere. The menu's door already leads a non-admin with
    // a module tab straight to that tab (the shell's context menu).
    return data(
      {
        metaTitle: t("common:forbidden.metaTitle"),
        forbidden: gate.reason,
        organizationId: gate.organizationId,
        org: null,
      } as const,
      { status: 403 },
    );
  }
  const [org, requestStages] = await Promise.all([
    loadOrgProfile(gate.context),
    loadSharingRequestStages(gate.context),
  ]);
  // Name only: the raw id has no display seat on this tab (bootstrap
  // guidance owns it), so it never enters the loader payload.
  return { metaTitle, forbidden: null, org: { name: org.name }, requestStages } as const;
}

export async function action({ request, context }: Route.ActionArgs) {
  const { t } = getInstance(context);
  const gate = await requireOrgAdmin(request);
  if (!gate.ok) {
    return data({ error: t("org:errors.adminOnly") }, { status: 403 });
  }
  const form = await request.formData();
  if (form.get("intent") === "set-request-stage") {
    const result = await saveSharingRequestStage(
      gate.context,
      { item: String(form.get("item") ?? ""), stage: String(form.get("stage") ?? "") },
      gate.session.personId,
    );
    if ("error" in result) {
      return result.error === "admin_only"
        ? data({ error: t("org:errors.adminOnly"), saved: "stages" as const }, { status: 403 })
        : data(
            { error: t("org:errors.invalidRequestStage"), saved: "stages" as const },
            { status: 400 },
          );
    }
    return { ok: true as const, saved: "stages" as const };
  }
  const result = await renameOrg(gate.context, { name: String(form.get("name") ?? "") });
  if ("error" in result) {
    return data(
      { error: orgActionErrorLabel(t, result.error), saved: "name" as const },
      { status: 400 },
    );
  }
  return { ok: true as const, saved: "name" as const };
}

/** Which of the page's two sections a send came from; a refusal before the gate names none. */
type SavedSection = "name" | "stages";
type SaveData = { error: string; saved?: SavedSection } | { ok: true; saved: SavedSection };

/** The no-JS Change button beside a select (SSR only). */
const NOSCRIPT_APPLY_CLASSES = cn(
  "inline-flex cursor-pointer items-center rounded-full border border-border bg-surface px-3 py-1 text-body text-fg-muted",
  FOCUS_RING,
);

/**
 * One row of the sharing requests section (D-485, on D-170's row): the item
 * on the left and, on the right, a select of the stages that the item
 * accepts, with "no stage" first. A change shows at once and submits on the
 * page's one rail; once the rail idles the select shows the stored stage,
 * so a refused save never leaves a stage showing that was not stored.
 */
function RequestStageRow({
  item,
  label,
  unsetLabel,
  stages,
  stage,
  busy,
  describedBy,
  submitSave,
}: {
  item: "name" | "contact";
  label: string;
  unsetLabel: string;
  stages: readonly NameRequestStage[];
  stage: NameRequestStage | null;
  busy: boolean;
  describedBy: string;
  submitSave: (event: FormEvent<HTMLFormElement>) => boolean;
}) {
  const { t } = useTranslation(["org", "materialRequests", "profile"]);
  const labelId = useId();
  const [selected, setSelected] = useState(stage ?? "");
  // The stored stage takes the select back whenever the rail idles: after a
  // save it is the saved one, and after a refusal, which revalidates nothing,
  // it is the one that still stands.
  useEffect(() => {
    if (!busy) setSelected(stage ?? "");
  }, [stage, busy]);
  const { select, onSubmit } = useSendingSelect(busy, submitSave);
  return (
    <Form
      method="post"
      onSubmit={onSubmit}
      className="mt-4 flex flex-wrap items-center justify-between gap-3"
      data-testid={`org-request-stage-${item}-row`}
    >
      <input type="hidden" name="intent" value="set-request-stage" />
      <input type="hidden" name="item" value={item} />
      <span id={labelId} className="text-body text-fg">
        {label}
      </span>
      <div className="flex min-w-0 items-center gap-2">
        <Select
          ref={select}
          name="stage"
          variant="compact"
          value={selected}
          disabled={busy}
          aria-labelledby={labelId}
          aria-describedby={describedBy}
          onChange={(event) => {
            setSelected(event.currentTarget.value);
            event.currentTarget.form?.requestSubmit();
          }}
          data-testid={`org-request-stage-${item}`}
        >
          <option value="">{unsetLabel}</option>
          {stages.map((value) => (
            <option key={value} value={value}>
              {t(`materialRequests:stage.${value}`)}
            </option>
          ))}
        </Select>
        <noscript>
          <button type="submit" className={NOSCRIPT_APPLY_CLASSES}>
            {t("profile:materials.policyApply")}
          </button>
        </noscript>
      </div>
    </Form>
  );
}

export default function OrgPage({ loaderData, actionData }: Route.ComponentProps) {
  const { t } = useTranslation("org");
  // With JS the rename form submits on the page's one fetcher rail (§1-6):
  // the completion toast confirms, the router's default revalidation
  // refreshes the profile, and the plain form post stays as the no-JS leg
  // (whose errors arrive through actionData below). While the save runs the
  // row wears the in-flight face (§8): the button busy and disabled, the
  // input disabled — the rail's in-flight ignore stays as the second net.
  const {
    data: saveData,
    busy,
    submitSave,
    retry,
  } = useInPageSave<SaveData | TransportFailed>((saved) =>
    "ok" in saved
      ? saved.saved === "stages"
        ? { title: t("profile.requestStagesSaved"), dedupeKey: "org-request-stages-saved" }
        : { title: t("profile.renamed"), dedupeKey: "org-rename-saved" }
      : null,
  );
  // The section whose form was sent last: a verdict and a cut-off send are
  // shown in that section, beside the control the person just used.
  const [sentFrom, setSentFrom] = useState<SavedSection>("name");
  const requestStagesNoteId = useId();
  // A send cut off before the verdict keeps the typed name in the field
  // (D-248) — read before the forbidden face's early return (hook order).
  const sendFailed = useSendFailed(saveData ?? actionData);
  if (loaderData.forbidden !== null) {
    return (
      <OrgForbidden
        reason={loaderData.forbidden}
        surface="profile"
        organizationId={loaderData.organizationId}
      />
    );
  }
  // The fetcher response outranks actionData in BOTH directions: a later
  // rail save must clear a banner left by an earlier no-JS post. Both faces
  // keep reporting into the one existing Banner below.
  const verdict = saveData ?? actionData;
  const error = verdict !== undefined && "error" in verdict ? verdict.error : null;
  // A verdict names its own section, so an earlier one stays where it is
  // while the other section sends. A cut-off send names none: it belongs to
  // the section that sent it. A refusal before the gate stays with the name.
  const section: SavedSection =
    verdict !== undefined && "saved" in verdict && verdict.saved !== undefined
      ? verdict.saved
      : saveData !== undefined
        ? sentFrom
        : "name";
  const verdictFaces = (
    <>
      {error !== null ? (
        <Banner variant="error" className="mt-3" data-testid="org-error">
          {error}
        </Banner>
      ) : null}
      {sendFailed !== null ? (
        <SendFailedBanner
          className="mt-3"
          retry={sendFailed === "own" ? { send: retry, busy } : undefined}
        />
      ) : null}
    </>
  );
  // A stage's select goes back to the stored stage when its send ends, so
  // the retry of a cut-off send sends the stage as it was sent, not the one
  // the form shows by then.
  const submitFrom = (from: SavedSection) => (event: FormEvent<HTMLFormElement>) => {
    const accepted = submitSave(event, from === "stages" ? { resend: "as-sent" } : undefined);
    if (accepted) setSentFrom(from);
    return accepted;
  };
  return (
    <OrgPageFrame tab={t("profile.title")}>
      <section className="rounded-card border border-border-soft bg-surface p-5 shadow-card">
        <h2 className={SECTION_HEADING_CLASSES}>{t("profile.nameHeading")}</h2>
        {section === "name" ? verdictFaces : null}
        {/* One row at every width: the field shrinks and the button, at the
            shared control height (§8), stays beside it. The typeahead list
            opens under the row at the row's width, never over the button. */}
        <Form method="post" className="mt-4" onSubmit={submitFrom("name")}>
          <input type="hidden" name="intent" value="rename" />
          <OrgNameField
            label={t("profile.nameHeading")}
            labelHidden
            defaultValue={loaderData.org.name}
            disabled={busy}
            data-testid="org-rename"
            action={
              <Button
                type="submit"
                variant="solid"
                size="control"
                busy={busy}
                disabled={busy}
                data-testid="org-rename-submit"
              >
                {t("profile.renameSubmit")}
              </Button>
            }
          />
        </Form>
      </section>
      <section
        className="rounded-card border border-border-soft bg-surface p-5 shadow-card"
        data-testid="org-request-stages"
      >
        <h2 className={SECTION_HEADING_CLASSES}>{t("profile.requestStagesHeading")}</h2>
        {section === "stages" ? verdictFaces : null}
        <RequestStageRow
          item="name"
          label={t("profile.requestStageName")}
          unsetLabel={t("profile.requestStageNameUnset")}
          stages={NAME_REQUEST_STAGES}
          stage={loaderData.requestStages.nameStage}
          busy={busy}
          describedBy={requestStagesNoteId}
          submitSave={submitFrom("stages")}
        />
        <RequestStageRow
          item="contact"
          label={t("profile.requestStageContact")}
          unsetLabel={t("profile.requestStageContactUnset")}
          stages={CONTACT_REQUEST_STAGES}
          stage={loaderData.requestStages.contactStage}
          busy={busy}
          describedBy={requestStagesNoteId}
          submitSave={submitFrom("stages")}
        />
        <p id={requestStagesNoteId} className="mt-2 text-fg-muted text-sub">
          {t("profile.requestStagesNote")}
        </p>
      </section>
    </OrgPageFrame>
  );
}

// The staff settings modal opens over this route: a `?settings=`-only URL
// move (open/close/tab switch) re-runs no loader here.
export { shouldRevalidateIgnoringSettings as shouldRevalidate } from "../lib/settings-revalidate";

/** A send cut off before the server's verdict stays in the face (D-248). */
export async function clientAction({ serverAction }: Route.ClientActionArgs) {
  return guardTransport(serverAction);
}
