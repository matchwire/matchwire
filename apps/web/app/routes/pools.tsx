import { type CSSProperties, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { data, Link, redirect, useFetcher } from "react-router";
import { poolKindLabel, poolRefusalLabel } from "../components/talent-pool-labels";
import { Banner } from "../components/ui/banner";
import { Button } from "../components/ui/button";
import { Chip } from "../components/ui/chip";
import { cn, STANDALONE_LINK_CLASSES } from "../components/ui/cn";
import { Confirm } from "../components/ui/confirm";
import { EmptyState } from "../components/ui/empty-state";
import { Field } from "../components/ui/field";
import { Input } from "../components/ui/input";
import { PageHeader } from "../components/ui/page-header";
import { Select } from "../components/ui/select";
import { toast } from "../components/ui/toast";
import { useFieldRefusal } from "../components/ui/use-field-refusal";
import { getInstance } from "../i18n/i18next.server";
import { pageRailHeight } from "../lib/page-rail-height";
import { requireFullStaff } from "../org.server";
import { createPool, loadPoolLensPage, removePool } from "../pools.server";
import { useSendFailed } from "../lib/use-send-failed";
import { guardTransport } from "../lib/transport-failure";
import type { Route } from "./+types/pools";
import { SendFailedBanner } from "../components/ui/send-failed-banner";

/**
 * The standalone pool list (ADR-0134): pools are one of the three
 * employer-facing candidate lists — the human's own shelf. The watchlist row
 * appears first as the people kept on hand. Other pools follow
 * with a kind chip, aggregates and source counts. Member names
 * never render here (ADR-0072 — the place to see people is the pool's own
 * page), so this page writes no impression. Create and delete are the
 * page's hands.
 */

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: loaderData?.metaTitle ?? "matchwire" }];
}

export async function loader({ request, context }: Route.LoaderArgs) {
  const session = await requireFullStaff(request, context);
  const { t } = getInstance(context);
  const lens = await loadPoolLensPage({ organizationId: session.organizationId }, session.personId);
  return {
    metaTitle: t("candidates:pools.metaTitle"),
    pools: lens.pools,
    poolJobs: lens.jobs,
  };
}

/**
 * Pool hands. Typed refusals become form errors; success returns to the
 * list. Pool working state is private and writes no interest, notification,
 * or impression.
 */
export async function action({ request, context }: Route.ActionArgs) {
  const session = await requireFullStaff(request, context);
  const { t } = getInstance(context);
  const orgContext = { organizationId: session.organizationId };
  const form = await request.formData();
  const intent = form.get("_action");
  // A `_panel`-marked fetcher post answers JSON — no redirect, so the list's
  // URL and scroll stay untouched and revalidation alone makes the row appear
  // or vanish. Marker-less posts keep the self-redirect round trip.
  // Typed refusals below never fork on the marker.
  const panelMode = form.get("_panel") === "1";

  if (intent === "create-pool") {
    const rawName = form.get("name");
    const name = typeof rawName === "string" ? rawName.trim() : "";
    if (name === "") {
      // The empty name is this field's refusal (D-216 (g), D-227): the
      // screen puts the sentence under the field, not in the banner.
      return data(
        { error: t("candidates:pools.nameRequired"), field: "name" as const },
        { status: 400 },
      );
    }
    const jobId = form.get("jobId");
    const result = await createPool(orgContext, session.personId, {
      name,
      ...(typeof jobId === "string" && jobId !== "" && { jobId }),
    });
    if ("refused" in result) {
      return data({ error: poolRefusalLabel(t, result.refused) }, { status: 400 });
    }
    if (panelMode) return { ok: true as const };
    throw redirect("/pools");
  }

  if (intent === "delete-pool") {
    const poolId = form.get("poolId");
    // Never the watchlist — the choke point refuses typed.
    const result = await removePool(orgContext, typeof poolId === "string" ? poolId : "");
    if ("refused" in result) {
      return data({ error: poolRefusalLabel(t, result.refused) }, { status: 400 });
    }
    if (panelMode) return { ok: true as const };
    throw redirect("/pools");
  }

  return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
}

const LINK_CLASSES = STANDALONE_LINK_CLASSES;
const LIST_CLASSES = "flex list-none flex-col gap-3 p-0";
const ENTRY_CLASSES = "rounded-row border border-border-soft bg-surface px-4 py-3.5 shadow-card";

export default function PoolsPage({ loaderData, actionData }: Route.ComponentProps) {
  const { t } = useTranslation("candidates");
  const { pools, poolJobs } = loaderData;
  // Use a shared fetcher for creation and deletion so the latest response wins. Send
  // `_panel` to refresh the rows without resetting the URL, scroll or unrelated controls.
  const poolFetcher = useFetcher<typeof action>();
  const createFormRef = useRef<HTMLFormElement>(null);
  const createArmed = useRef<{ name: string } | null>(null);
  const [creating, setCreating] = useState(false);
  useEffect(() => {
    if (
      poolFetcher.state === "submitting" ||
      poolFetcher.data === undefined ||
      createArmed.current === null
    )
      return;
    const { name } = createArmed.current;
    createArmed.current = null;
    setCreating(false);
    // Success clears the form — the same blank state the redirect remount
    // used to produce — and says what happened in one sentence (§1-6). A
    // refusal keeps the typed-in name for correction, the Banner its voice.
    if ("ok" in poolFetcher.data) {
      createFormRef.current?.reset();
      toast({
        title: t("pools.createdToast", { name }),
        variant: "success",
        dedupeKey: "pool-create",
      });
    }
  }, [poolFetcher.state, poolFetcher.data, t]);
  // Delete asks once in place before it sends (D-198, the D-196/D-197 armed
  // shape): one armed row at a time, and the confirm step is the only
  // submitter. The row is a hard delete whose memberships cascade, so there
  // is no faithful inverse to offer — the confirmation is the prevention
  // and the completion toast only says what happened (ADR-0138, terminal).
  // The armed ref carries the deleted pool's name to that toast across the
  // shared fetcher's revalidation, the way `createArmed` guards the reset.
  const [armedPoolId, setArmedPoolId] = useState<string | null>(null);
  const deleteArmed = useRef<{ name: string } | null>(null);
  useEffect(() => {
    if (
      poolFetcher.state === "submitting" ||
      poolFetcher.data === undefined ||
      deleteArmed.current === null
    )
      return;
    const { name } = deleteArmed.current;
    deleteArmed.current = null;
    // A refusal keeps the `pool-error` Banner below as its only voice.
    if ("ok" in poolFetcher.data) {
      toast({
        title: t("pools.deletedToast", { name }),
        variant: "success",
        dedupeKey: "pool-delete",
      });
    }
  }, [poolFetcher.state, poolFetcher.data, t]);
  // Fetcher refusals join the existing Banner; `?? actionData` keeps the
  // marker-less leg's display (the candidate-detail merge shape). A refusal
  // that names the field goes under the field instead (D-216 (g), D-227):
  // the answer's identity is the arrival, so a later delete's `{ ok }` on
  // the shared fetcher clears it the way it clears the banner.
  const answer = poolFetcher.data ?? actionData;
  // A send cut off before the verdict keeps the typed name; the pressed hand is the retry (D-248).
  const sendFailed = useSendFailed(answer);
  const errorText =
    answer !== undefined && "error" in answer && !("field" in answer) ? answer.error : null;
  const [nameError, setNameError] = useFieldRefusal(
    answer !== undefined && "error" in answer && "field" in answer ? answer.error : null,
    answer,
  );
  const nameRef = useRef<HTMLInputElement>(null);
  const createHeadingId = useId();
  const watchlist = pools.find((pool) => pool.kind === "watchlist");
  const others = pools.filter((pool) => pool.kind !== "watchlist");

  const aggregatesLine = (pool: (typeof pools)[number]) =>
    t("pools.aggregates", {
      members: String(pool.aggregates.members),
      unevaluated: String(pool.aggregates.unevaluated),
      evaluated: String(pool.aggregates.evaluated),
    });

  return (
    <main className="mx-auto w-full max-w-shell p-6">
      <div className="mx-auto w-full max-w-shell">
        <PageHeader className="mb-3" title={t("pools.title")} description={t("pools.sub")} />

        {errorText !== null ? (
          <Banner variant="error" data-testid="pool-error">
            {errorText}
          </Banner>
        ) : null}
        {sendFailed !== null ? <SendFailedBanner /> : null}

        <div
          className="grid grid-cols-1 items-start gap-5 min-[981px]:grid-cols-(--pools-cols)"
          style={{ "--pools-cols": "minmax(0,1fr) 360px" } as CSSProperties}
        >
          <section className="min-w-0 space-y-3 min-[981px]:col-start-1 min-[981px]:row-start-1">
            {pools.length === 0 ? (
              <EmptyState
                title={t("pools.empty")}
                // empty-action-none: The form on this page already offers Create.
                action={null}
                data-testid="pools-empty"
              />
            ) : (
              <ul className={LIST_CLASSES} data-testid="pools-list">
                {/* The watchlist row is pinned first. Without one (nobody kept on
                  hand yet — lazy creation belongs to the ★ toggle, never a
                  loader write), an unlinked placeholder row holds the slot: a
                  pool page for a nonexistent id would be a lying door. */}
                {watchlist !== undefined ? (
                  <li className={ENTRY_CLASSES} data-testid="pool-watchlist-row">
                    <div className="flex flex-wrap items-center gap-2">
                      <Link
                        to={`/pools/${watchlist.id}`}
                        data-testid={`pool-link-${watchlist.id}`}
                        className={cn(LINK_CLASSES, "font-medium")}
                      >
                        {t("pools.watchlistRow")}
                      </Link>
                    </div>
                    <span
                      className="mt-1 block text-fg-faint text-sub"
                      data-testid={`pool-aggregates-${watchlist.id}`}
                    >
                      {aggregatesLine(watchlist)}
                    </span>
                  </li>
                ) : (
                  <li className={ENTRY_CLASSES} data-testid="pool-watchlist-row">
                    <span className="font-medium text-fg">{t("pools.watchlistRow")}</span>
                    <span
                      className="mt-1 block text-fg-faint text-sub"
                      data-testid="pool-watchlist-empty"
                    >
                      {t("pools.watchlistEmpty")}
                    </span>
                  </li>
                )}
                {others.map((pool) => {
                  const armed = armedPoolId === pool.id;
                  // The question names the pool, how many people leave it,
                  // and that it cannot be undone; evaluations are per person
                  // and survive, so the count line says so.
                  const question =
                    pool.aggregates.members === 0
                      ? t("pools.deleteQuestionEmpty", { name: pool.name })
                      : t("pools.deleteQuestion", {
                          name: pool.name,
                          members: String(pool.aggregates.members),
                        });
                  return (
                    <li key={pool.id} className={ENTRY_CLASSES} data-testid={`pool-${pool.id}`}>
                      <div className="flex flex-wrap items-center gap-2">
                        <Link
                          to={`/pools/${pool.id}`}
                          data-testid={`pool-link-${pool.id}`}
                          className={cn(LINK_CLASSES, "wrap-anywhere font-medium")}
                        >
                          {pool.name}
                        </Link>{" "}
                        {/* The label can carry a job's title, so the chip
                          folds inside the row instead of holding one line
                          (D-317). */}
                        <Chip
                          tier={2}
                          wrap
                          className="wrap-anywhere"
                          data-testid={`pool-kind-${pool.id}`}
                        >
                          {poolKindLabel(t, pool.kind, pool.jobTitle)}
                        </Chip>{" "}
                        {/* The armed face takes the wrapping row's next line
                          at full width (§8 `Confirm` row), so the name and
                          chip keep their width while the question is open. */}
                        <poolFetcher.Form
                          method="post"
                          className={cn("inline-flex", armed && "basis-full")}
                          onSubmit={(event) => {
                            if (!armed) {
                              event.preventDefault();
                              return;
                            }
                            setArmedPoolId(null);
                            deleteArmed.current = { name: pool.name };
                            // A delete supersedes an in-flight create on the
                            // shared fetcher — its success must not blank the form.
                            createArmed.current = null;
                            setCreating(false);
                          }}
                        >
                          <input type="hidden" name="_action" value="delete-pool" />
                          <input type="hidden" name="poolId" value={pool.id} />
                          <input type="hidden" name="_panel" value="1" />
                          <Confirm
                            armed={armed}
                            onArmedChange={(next) => setArmedPoolId(next ? pool.id : null)}
                            variant="danger"
                            className="w-full"
                            question={
                              <span data-testid={`pool-delete-question-${pool.id}`}>
                                {question}
                              </span>
                            }
                            trigger={
                              <Button
                                size="sm"
                                variant="danger"
                                data-testid={`pool-delete-${pool.id}`}
                              >
                                {t("common:action.delete")}
                              </Button>
                            }
                          >
                            <Button
                              type="submit"
                              size="sm"
                              variant="danger"
                              data-testid={`pool-delete-confirm-${pool.id}`}
                            >
                              {t("common:action.delete")}
                            </Button>
                          </Confirm>
                        </poolFetcher.Form>
                      </div>
                      <span
                        className="mt-1 block text-fg-faint text-sub"
                        data-testid={`pool-aggregates-${pool.id}`}
                      >
                        {aggregatesLine(pool)}
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          <aside
            ref={pageRailHeight}
            className="min-w-0 min-[981px]:page-rail min-[981px]:col-start-2 min-[981px]:row-start-1"
          >
            <section aria-labelledby={createHeadingId} className="space-y-3">
              <h2 id={createHeadingId} className="mb-2.5 font-bold text-fg text-title">
                {t("pools.createHeading")}
              </h2>
              <poolFetcher.Form
                method="post"
                ref={createFormRef}
                noValidate
                onSubmit={(event) => {
                  const name = new FormData(event.currentTarget).get("name");
                  const trimmed = typeof name === "string" ? name.trim() : "";
                  // The client's own empty check before the send (D-216 (g),
                  // D-227): the sentence goes under the field, focus moves
                  // to it, and nothing is armed — the send never leaves.
                  if (trimmed === "") {
                    event.preventDefault();
                    setNameError(t("pools.nameRequired"));
                    nameRef.current?.focus();
                    return;
                  }
                  createArmed.current = { name: trimmed };
                  setCreating(true);
                }}
                className="flex flex-col gap-4 rounded-card border border-border bg-surface p-5"
                data-testid="pool-create-form"
              >
                <input type="hidden" name="_action" value="create-pool" />
                <input type="hidden" name="_panel" value="1" />
                <Field
                  label={t("pools.nameLabel")}
                  required
                  error={nameError}
                  errorTestId="pool-create-name-error"
                >
                  <Input
                    ref={nameRef}
                    type="text"
                    name="name"
                    disabled={creating}
                    data-testid="pool-create-name"
                    onChange={() => setNameError(null)}
                  />
                </Field>
                <Field label={t("pools.jobAnchorLabel")}>
                  <Select
                    name="jobId"
                    defaultValue=""
                    disabled={creating}
                    data-testid="pool-create-job"
                  >
                    <option value="">{t("pools.jobAnchorNone")}</option>
                    {poolJobs.map((job) => (
                      <option key={job.jobId} value={job.jobId}>
                        {job.title}
                      </option>
                    ))}
                  </Select>
                </Field>
                <div>
                  <Button
                    type="submit"
                    variant="solid"
                    busy={creating}
                    disabled={creating}
                    data-testid="pool-create-submit"
                  >
                    {t("common:action.create")}
                  </Button>
                </div>
              </poolFetcher.Form>
            </section>
          </aside>
        </div>
      </div>
    </main>
  );
}

// The staff settings modal opens over this route: a `?settings=`-only URL
// move (open/close/tab switch) re-runs no loader here.
export { shouldRevalidateIgnoringSettings as shouldRevalidate } from "../lib/settings-revalidate";

/** A send cut off before the server's verdict stays in the face (D-248). */
export async function clientAction({ serverAction }: Route.ClientActionArgs) {
  return guardTransport(serverAction);
}
