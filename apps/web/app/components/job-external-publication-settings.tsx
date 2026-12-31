import type {
  JobExternalPublicationItemId,
  JobExternalPublicationReadiness,
} from "@matchwire/schema";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useFetcher } from "react-router";
import { formatDate } from "../lib/intl-format";
import { useDeviceTimeZone } from "../lib/use-device-time-zone";
import { useWriteTurn } from "../lib/write-turn";
import { externalPublishItemLabels } from "./job-labels";
import { Banner } from "./ui/banner";
import { Button, ButtonLink } from "./ui/button";
import { cn, FOCUS_RING, STANDALONE_LINK_CLASSES } from "./ui/cn";
import { Confirm } from "./ui/confirm";
import { Field } from "./ui/field";
import { Input } from "./ui/input";
import { toast } from "./ui/toast";
import { useFieldRefusal } from "./ui/use-field-refusal";

/**
 * The internet listing section of the job posting tab (D-075): the
 * employer's one hand over the internet listing, beside — never inside — the
 * market publication card. It sits below the posting editor and outside its
 * version key (the D-067 shape), so a save's remount cannot lose an armed
 * confirmation or an in-flight write.
 *
 * Three faces, derived by ONE pure function ({@link externalPublicationFace})
 * from the stored permission, the content's readiness and the market
 * publication: unpublished (with its blocked variant naming the missing items),
 * published, and paused (permitted, but the content fell short, the market
 * publication stopped, or the deadline passed). Both writes ride fetchers
 * (§1-6): the result is a Toast and focus back on the heading, a refusal is
 * the section's Banner, and a stale version is the same 409 wording the
 * editor uses. The grant carries the posting version the editor's own save
 * and publish move, so a grant pressed while one of those is in flight waits
 * for its answer and the page's re-read, then leaves with the version of
 * that moment (D-424, D-431). Withdrawing is the inline two-step `Confirm` (§8): focus
 * lands on cancel, Escape and cancel return it to the trigger, and the
 * question says in one sentence that copies held outside are not removed at
 * once — the reason there is no undo.
 */

type ExternalPublicationFace = "unlisted" | "listed" | "paused";

export interface ExternalPublicationFaceView {
  face: ExternalPublicationFace;
  /** The content meets every readiness item AND the posting is market-published. */
  eligible: boolean;
  /** Permitted, but the stated deadline has passed. */
  expired: boolean;
  marketUnpublished: boolean;
  /** Unmet readiness items, in render order. */
  missing: JobExternalPublicationItemId[];
}

export interface ExternalPublicationFaceInput {
  permissionStatus: "not-permitted" | "permitted" | "expired";
  readiness: JobExternalPublicationReadiness;
  publishedAt: string | null;
}

/** The section's state from its three independent switches — pure, so the route test pins every face. */
export function externalPublicationFace(
  input: ExternalPublicationFaceInput,
): ExternalPublicationFaceView {
  const missing = input.readiness.items.filter((item) => !item.met).map((item) => item.id);
  const marketUnpublished = input.publishedAt === null;
  const eligible = missing.length === 0 && !marketUnpublished;
  const expired = input.permissionStatus === "expired";
  const permitted = input.permissionStatus !== "not-permitted";
  const face: ExternalPublicationFace = !permitted
    ? "unlisted"
    : eligible && !expired
      ? "listed"
      : "paused";
  return { face, eligible, expired, marketUnpublished, missing };
}

/** What the loader hands the section — the record fields the faces read, already JSON-safe. */
export interface JobExternalPublicationSettingsView {
  permission: {
    version: number;
    permissionStatus: "not-permitted" | "permitted" | "expired";
    originalPublishedAt: string | null;
    validThrough: string | null;
  };
  readiness: JobExternalPublicationReadiness;
  postingVersion: number;
  publishedAt: string | null;
  publicUrl: string;
}

export interface JobExternalPublicationSettingsProps {
  jobId: string;
  view: JobExternalPublicationSettingsView;
  /**
   * The posting editor's own writes on this page (its save and publish
   * rails, and a form navigation): in flight until their answer's re-read is
   * on the page. `isBusy` reads them at the moment it is called.
   */
  postingWrites: { busy: boolean; isBusy: () => boolean };
}

/** The grant form's two dates an empty submit is refused on, by name. */
type ExternalGrantField = "validThrough" | "originalPublishedAt";

type MutationData =
  | {
      error: string;
      /** Present when the refusal belongs to one date field: it renders at that field, not in the Banner (D-227). */
      field?: ExternalGrantField;
    }
  | { ok: true; saved: string; changed?: boolean };

/** The grant's hand, as the write turn names it. */
const GRANT_HAND = "grant";

/** The heading every result returns focus to — the mock's `#publication-status`. */
const PUBLICATION_STATUS_ID = "publication-status";

/** The editor's address input — the target of the enter employer address link. */
const HIRING_ORGANIZATION_ADDRESS_INPUT_ID = "posting-hiring-organization-address";

function CopyUrlButton({ value }: { value: string }) {
  const { t } = useTranslation("jobs");
  const [copied, setCopied] = useState(false);
  return (
    <Button
      type="button"
      size="sm"
      variant="outline"
      data-testid="external-publication-copy"
      onClick={() => {
        void navigator.clipboard?.writeText(value).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 2000);
        });
      }}
    >
      {copied ? t("externalPublication.copied") : t("externalPublication.copy")}
    </Button>
  );
}

export function JobExternalPublicationSettings({
  jobId,
  view,
  postingWrites,
}: JobExternalPublicationSettingsProps) {
  const { t, i18n } = useTranslation(["jobs", "common"]);
  const timeZone = useDeviceTimeZone();
  const grantFetcher = useFetcher<MutationData>();
  const withdrawFetcher = useFetcher<MutationData>();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const consumedGrant = useRef<MutationData | null>(null);
  const consumedWithdraw = useRef<MutationData | null>(null);
  /** The Banner's text — the LATEST completed write decides it, so a success clears an older refusal. */
  const [errorText, setErrorText] = useState<string | null>(null);
  // The two empty checks before the send (D-216 (h), D-227): the browser's
  // bubble never speaks (`noValidate`); the catalog's sentence goes under
  // the FIRST empty date and focus moves there — a compact one-line form
  // takes no summary. The action's own `field`-bound refusal arrives through
  // the grant fetcher's answer and lands on the same field.
  const grantRefusal =
    grantFetcher.data !== undefined && "error" in grantFetcher.data && "field" in grantFetcher.data
      ? grantFetcher.data
      : null;
  const [validThroughError, setValidThroughError] = useFieldRefusal(
    grantRefusal?.field === "validThrough" ? grantRefusal.error : null,
    grantFetcher.data,
  );
  const [originalError, setOriginalError] = useFieldRefusal(
    grantRefusal?.field === "originalPublishedAt" ? grantRefusal.error : null,
    grantFetcher.data,
  );
  const validThroughRef = useRef<HTMLInputElement>(null);
  const originalRef = useRef<HTMLInputElement>(null);

  const state = externalPublicationFace({
    permissionStatus: view.permission.permissionStatus,
    readiness: view.readiness,
    publishedAt: view.publishedAt,
  });
  // A grant pressed while the editor's save or publish is in flight waits
  // for it (D-431); the waiting grant wears its in-flight face.
  const turns = useWriteTurn(!postingWrites.busy, postingWrites.isBusy);
  const grantWaits = turns.waitingHand === GRANT_HAND;
  const grantSending = grantFetcher.state !== "idle";
  // A grant the turn sends lands in a later render than the turn's release
  // (the router moves a fetcher in a transition): the hand stays in flight
  // across that gap. Moving to in flight, or an answer, ends it.
  const [launched, setLaunched] = useState(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new answer is a trigger of its own, even when `grantSending` reads the same.
  useEffect(() => {
    setLaunched(false);
  }, [grantSending, grantFetcher.data]);
  const grantBusy = grantSending || launched || grantWaits;
  const busy = grantBusy || withdrawFetcher.state !== "idle";
  const itemLabels = externalPublishItemLabels(t);

  // One completion toast per response object, then focus returns to the
  // heading (the mock's fallback when the pressed button left the DOM).
  useEffect(() => {
    if (
      grantFetcher.state !== "idle" ||
      grantFetcher.data === undefined ||
      consumedGrant.current === grantFetcher.data
    )
      return;
    consumedGrant.current = grantFetcher.data;
    // A refusal that names a field is the field's, never the Banner's.
    setErrorText(
      "error" in grantFetcher.data && !("field" in grantFetcher.data)
        ? grantFetcher.data.error
        : null,
    );
    if ("ok" in grantFetcher.data) {
      toast({
        title: t("jobs:externalPublication.toast.granted"),
        dedupeKey: "job-external-publication",
      });
      headingRef.current?.focus();
    }
  }, [grantFetcher.state, grantFetcher.data, t]);

  useEffect(() => {
    if (
      withdrawFetcher.state !== "idle" ||
      withdrawFetcher.data === undefined ||
      consumedWithdraw.current === withdrawFetcher.data
    )
      return;
    consumedWithdraw.current = withdrawFetcher.data;
    setErrorText("error" in withdrawFetcher.data ? withdrawFetcher.data.error : null);
    if ("ok" in withdrawFetcher.data) {
      toast({
        title: t("jobs:externalPublication.toast.withdrawn"),
        dedupeKey: "job-external-publication",
      });
      headingRef.current?.focus();
    }
  }, [withdrawFetcher.state, withdrawFetcher.data, t]);

  const statusText =
    state.face === "listed"
      ? t("jobs:externalPublication.status.listed")
      : state.face === "paused"
        ? t("jobs:externalPublication.status.paused")
        : t("jobs:externalPublication.status.unlisted");

  const dateText = (iso: string) => formatDate(new Date(iso), timeZone, i18n.language);
  const storedOriginal = view.permission.originalPublishedAt;

  const focusAddress = (event: React.MouseEvent<HTMLAnchorElement>) => {
    const target = document.getElementById(HIRING_ORGANIZATION_ADDRESS_INPUT_ID);
    if (target === null) return;
    event.preventDefault();
    target.scrollIntoView({ block: "center" });
    target.focus();
  };

  /** The blockers under the status line — what still stands between this posting and the internet. */
  const blockers =
    state.missing.length > 0 || state.marketUnpublished ? (
      <div className="flex flex-col gap-1" data-testid="external-publication-blockers">
        {state.missing.length > 0 ? (
          <>
            <p className="m-0 text-fg-muted text-sub">
              {t("jobs:externalPublication.missingIntro")}
            </p>
            <ul className="m-0 list-disc pl-5 text-fg text-sub">
              {state.missing.map((id) => (
                <li key={id} data-testid={`external-publication-missing-${id}`}>
                  {id === "employer_address" ? (
                    <a
                      href={`#${HIRING_ORGANIZATION_ADDRESS_INPUT_ID}`}
                      className={STANDALONE_LINK_CLASSES}
                      onClick={focusAddress}
                      data-testid="external-publication-address-link"
                    >
                      {t("jobs:externalPublication.addressLink")}
                    </a>
                  ) : (
                    itemLabels[id]
                  )}
                </li>
              ))}
            </ul>
          </>
        ) : null}
        {state.marketUnpublished ? (
          <p className="m-0 text-fg-muted text-sub" data-testid="external-publication-market-note">
            {t("jobs:externalPublication.marketUnpublished")}
          </p>
        ) : null}
      </div>
    ) : null;

  const submitGrant = (event: React.FormEvent<HTMLFormElement>) => {
    const checks: [{ current: HTMLInputElement | null }, (error: string | null) => void, string][] =
      [[validThroughRef, setValidThroughError, t("jobs:externalPublication.validThroughRequired")]];
    if (storedOriginal === null) {
      checks.push([
        originalRef,
        setOriginalError,
        t("jobs:externalPublication.originalPublishedAtRequired"),
      ]);
    }
    for (const [ref, setError, message] of checks) {
      if ((ref.current?.value ?? "").trim() !== "") continue;
      event.preventDefault();
      setError(message);
      ref.current?.focus();
      return;
    }
    // The grant leaves now, or waits its turn and is this same form sent
    // again then — with the dates as they are and the posting version the
    // page holds after the editor's answer.
    const form = event.currentTarget;
    const turn = turns.take(GRANT_HAND, () => {
      if (form.isConnected) form.requestSubmit();
    });
    if (turn === "now") setLaunched(true);
    else event.preventDefault();
  };

  /** The grant form — the dates the choke requires, the stored original date kept as it is. */
  const grantForm = (
    <grantFetcher.Form
      method="post"
      className="flex flex-col gap-3"
      noValidate
      onSubmit={submitGrant}
      data-testid="external-grant-form"
    >
      <input type="hidden" name="intent" value="external-grant" />
      <input type="hidden" name="expectedPermissionVersion" value={view.permission.version} />
      <input type="hidden" name="expectedPostingVersion" value={view.postingVersion} />
      <input type="hidden" name="timeZone" value={timeZone} />
      <div className="flex flex-wrap gap-3">
        <Field
          label={t("jobs:externalPublication.validThrough")}
          required
          error={validThroughError}
          errorTestId="external-valid-through-error"
        >
          <Input
            ref={validThroughRef}
            type="date"
            name="validThrough"
            className="w-auto"
            data-testid="external-valid-through"
            onChange={() => setValidThroughError(null)}
          />
        </Field>
        {storedOriginal === null ? (
          <Field
            label={t("jobs:externalPublication.originalPublishedAt")}
            required
            error={originalError}
            errorTestId="external-original-published-at-error"
          >
            <Input
              ref={originalRef}
              type="date"
              name="originalPublishedAt"
              className="w-auto"
              data-testid="external-original-published-at"
              onChange={() => setOriginalError(null)}
            />
          </Field>
        ) : (
          <>
            <input type="hidden" name="originalPublishedAt" value={storedOriginal} />
            <p
              className="m-0 self-end text-fg-muted text-sub"
              data-testid="external-original-published-at-stored"
            >
              {t("jobs:externalPublication.originalPublishedAtStored", {
                date: dateText(storedOriginal),
              })}
            </p>
          </>
        )}
      </div>
      <div>
        <Button
          type="submit"
          variant="solid"
          disabled={busy || !state.eligible}
          busy={grantBusy}
          data-testid="external-publish"
        >
          {t("jobs:externalPublication.publish")}
        </Button>
      </div>
    </grantFetcher.Form>
  );

  const withdrawConfirm = (
    <Confirm
      variant="danger"
      trigger={
        <Button variant="outline" disabled={busy} data-testid="external-withdraw-start">
          {t("jobs:externalPublication.withdraw")}
        </Button>
      }
      question={t("jobs:externalPublication.withdrawQuestion")}
    >
      <withdrawFetcher.Form method="post" className="inline-flex">
        <input type="hidden" name="intent" value="external-withdraw" />
        <input type="hidden" name="expectedPermissionVersion" value={view.permission.version} />
        <Button
          type="submit"
          variant="danger"
          busy={withdrawFetcher.state !== "idle"}
          data-testid="external-withdraw-submit"
        >
          {t("jobs:externalPublication.withdraw")}
        </Button>
      </withdrawFetcher.Form>
    </Confirm>
  );

  return (
    <section
      className="rounded-card border border-border-soft bg-surface p-5 shadow-card"
      data-testid="job-external-publication-section"
      data-face={state.face}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2
          ref={headingRef}
          id={PUBLICATION_STATUS_ID}
          tabIndex={-1}
          className={cn("m-0 font-bold text-fg text-title", FOCUS_RING, "rounded-input")}
        >
          {t("jobs:externalPublication.heading")}
        </h2>
        <p className="m-0 text-fg-muted text-sub" data-testid="external-publication-status">
          {statusText}
        </p>
      </div>
      <p className="m-0 mt-2.5 text-fg-muted text-sub">
        {t("jobs:externalPublication.description")}
      </p>
      {errorText !== null ? (
        <Banner variant="error" className="mt-2.5" data-testid="external-publication-error">
          {errorText}
        </Banner>
      ) : null}
      <div className="mt-4 flex flex-col gap-4">
        {state.face === "listed" ? (
          <>
            <div className="flex flex-col gap-1" data-testid="external-publication-live">
              <p className="m-0 text-fg-muted text-sub">
                {t("jobs:externalPublication.publicUrl")}
              </p>
              <p
                className="m-0 break-all font-mono text-body text-fg"
                data-testid="external-public-url"
              >
                {view.publicUrl}
              </p>
              {view.permission.validThrough !== null ? (
                <p
                  className="m-0 text-fg-muted text-sub"
                  data-testid="external-valid-through-stored"
                >
                  {t("jobs:externalPublication.validThroughStored", {
                    date: dateText(view.permission.validThrough),
                  })}
                </p>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <ButtonLink
                to={view.publicUrl}
                target="_blank"
                rel="noreferrer"
                reloadDocument
                variant="outline"
                data-testid="external-open-public"
              >
                {t("jobs:externalPublication.openPublic")}
              </ButtonLink>
              <CopyUrlButton value={view.publicUrl} />
            </div>
            <div>{withdrawConfirm}</div>
          </>
        ) : (
          <>
            {state.expired ? (
              <p className="m-0 text-fg text-sub" data-testid="external-publication-expired">
                {t("jobs:externalPublication.expired")}
              </p>
            ) : null}
            {blockers}
            <div>
              <ButtonLink
                to={`/jobs/${jobId}/public-preview`}
                variant="outline"
                data-testid="external-preview-link"
              >
                {t("jobs:externalPublication.preview")}
              </ButtonLink>
            </div>
            {grantForm}
            {state.face === "paused" ? <div>{withdrawConfirm}</div> : null}
          </>
        )}
      </div>
    </section>
  );
}
