import { useOnboardingRefusals, useOnboardingStep } from "../components/onboarding-steps";
import { countPublishedJobsInFrame, getDb } from "@matchwire/db";
import {
  conditionsFieldsSchema,
  type CurrentSalary,
  type DesiredOccupation,
  type DesiredOfficeFrequency,
  type DesiredSalaryRow,
  type EmploymentType,
  frameFromProfile,
  FULL_OFFICE_FREQUENCY,
  intentFieldsSchema,
  JOB_FRAME_AXES,
  type JobFrameAxis,
  type JobFrameCount,
  type MobilityLevel,
  resolveDesiredSalaryRows,
  salaryRowsAfterLocationChange,
  type SideJobDesire,
  suggestOnDemandCurrencies,
} from "@matchwire/schema";
import { type CSSProperties, useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  data,
  redirect,
  type ShouldRevalidateFunctionArgs,
  useFetcher,
  useRevalidator,
  useRouteLoaderData,
  useSearchParams,
} from "react-router";
import { OnboardingConditionsFooter } from "../components/onboarding-conditions-footer";

export { OnboardingConditionsFooter };
import { ConditionsModule } from "../components/conditions/conditions-module";
import type { OccupationSelection } from "../components/ui/occupation-combobox";
import { ConditionsRail } from "../components/conditions/conditions-rail";
import { PrivateConditionsSettings } from "../components/private-conditions-settings";
import { Banner } from "../components/ui/banner";
import { PageHeader } from "../components/ui/page-header";
import { SendFailedBanner } from "../components/ui/send-failed-banner";
import { toast } from "../components/ui/toast";
import { pageRailHeight } from "../lib/page-rail-height";
import { isSettingsOnlyChange } from "../lib/settings-revalidate";
import {
  guardTransport,
  isReadFailed,
  isTransportFailed,
  type ReadFailed,
  type TransportFailed,
} from "../lib/transport-failure";
import { useSendFailed } from "../lib/use-send-failed";
import {
  addConditionsForPerson,
  deleteConditionForPerson,
  loadPrivateConditionRows,
  restoreConditionForPerson,
  toggleConditionForPerson,
} from "../private-conditions.server";
import { getInstance, getLocale } from "../i18n/i18next.server";
import { displayOccupations } from "../occupation-names.server";
import type { loader as candidateShellLoader } from "../layouts/candidate-shell";
import { saveIntentForPerson } from "../intent.server";
import { parseJsonObject } from "../profile-entries.server";
import { translateProfileIssues } from "../profile-issue-messages.server";
import { beginProfileOperation, loadProfile, saveProfileSections } from "../profile.server";
import { requireCandidateSession, signOutCandidateHeaders } from "../session.server";
import { loadOwnClaimBadges } from "../verification.server";
import type { Route } from "./+types/conditions";

/**
 * Sole candidate editor for mobility and job preferences (ADR-0084). Five
 * independently saved sections cover mobility, occupations, locations,
 * salary, and work style. A consequence rail shows derived disclosure and
 * matching published-job counts. Delegations live in the settings modal's
 * coordinator tab, reached from the shell's Settings entry; this page carries
 * no note on them and no link.
 *
 * Mobility merges through `saveIntentForPerson` and profile fields through
 * the section-merge choke in `saveProfileSections`. One page version
 * coordinates writes; conflicts return 409 and require reload rather than
 * automatic retry. The settings shell owns the sole main landmark.
 */

/** Debounce for live frame-count requests feeding on-demand currency suggestions. */
const FRAME_COUNT_DEBOUNCE_MS = 300;

/**
 * Accepts a count response only when its dispatched frame still matches the
 * currently edited frame. Kept pure for browser-free tests.
 */
export function shouldReflectFrameCount(input: {
  fetcherState: "idle" | "loading" | "submitting";
  hasData: boolean;
  dispatchedFrameKey: string | null;
  editedFrameKey: string;
}): boolean {
  return (
    input.fetcherState === "idle" &&
    input.hasData &&
    input.dispatchedFrameKey !== null &&
    input.dispatchedFrameKey === input.editedFrameKey
  );
}

/**
 * Prunes salary rows after a location change. Removing every country associated
 * with a currency removes that row entirely so hidden preferences cannot persist.
 */
export function locationChangeUpdate(
  previousLocations: readonly string[],
  nextLocations: string[],
  rows: readonly DesiredSalaryRow[],
): { locations: string[]; salaryRows: DesiredSalaryRow[] } {
  return {
    locations: nextLocations,
    salaryRows: salaryRowsAfterLocationChange(rows, previousLocations, nextLocations),
  };
}

/**
 * The location-change submission: a location change prunes salary rows by
 * currency and saves BOTH keys. The conditions are the person's own — no
 * employer setting shapes this surface. Pure for browser-free tests.
 */
export function locationChangeSubmission(
  previousLocations: readonly string[],
  nextLocations: string[],
  rows: readonly DesiredSalaryRow[],
): { fields: Record<string, unknown>; locations: string[]; salaryRows: DesiredSalaryRow[] } {
  const updated = locationChangeUpdate(previousLocations, nextLocations, rows);
  return {
    fields: { desiredLocations: updated.locations, desiredSalaries: updated.salaryRows },
    locations: updated.locations,
    salaryRows: updated.salaryRows,
  };
}

// `conditionsFieldsSchema` is the shared boundary contract. The DB choke owns
// section merging for both this route and the MCP conditions tool.

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: loaderData?.metaTitle ?? "matchwire" }];
}

/**
 * Live count requests are read-only and must not revalidate the full profile
 * and initial-count loader. Saves retain normal revalidation. A `?settings=`-only
 * URL move (the settings modal opening over this page) re-runs no
 * loader either — but an IDENTICAL-URL consult keeps the default: that shape
 * is this route's own conflict `revalidator.revalidate()` resync, never a
 * settings move.
 */
export function shouldRevalidate({
  formAction,
  formMethod,
  currentUrl,
  nextUrl,
  defaultShouldRevalidate,
}: ShouldRevalidateFunctionArgs): boolean {
  if (formAction === "/api/job-frame-count") return false;
  const isSettingsOnlyMove =
    formMethod === undefined &&
    currentUrl.href !== nextUrl.href &&
    isSettingsOnlyChange(currentUrl, nextUrl);
  if (isSettingsOnlyMove) {
    return false;
  }
  return defaultShouldRevalidate;
}

export async function loader({ request, context: routerContext }: Route.LoaderArgs) {
  const session = await requireCandidateSession(request);
  const { t } = getInstance(routerContext);
  const record = await loadProfile(session.personId);
  if (record === null) {
    throw redirect("/signin", { headers: await signOutCandidateHeaders(request) });
  }
  // Unset renders as unset: no display-only default chip — screen,
  // store, and the matching predicates all say the same "not yet set". The
  // picker's country select and the current-salary currency start unselected
  // too: the candidate picks them, nothing is derived from residence or
  // locale.
  const desiredLocations = record.resume.desiredLocations ?? [];
  const desiredSalaryRows = resolveDesiredSalaryRows(record.resume).map(
    ({ max: _max, ...row }) => row,
  );
  const desiredOfficeFrequency = record.resume.desiredOfficeFrequency ?? FULL_OFFICE_FREQUENCY;
  return {
    metaTitle: t("conditions:meta.title"),
    version: record.version,
    profile: {
      mobility: record.resume.mobility ?? null,
      sideJobDesire: record.resume.sideJobDesire ?? null,
      desiredOccupations: await displayOccupations(
        getLocale(routerContext),
        record.resume.desiredOccupations ?? [],
      ),
      desiredLocations,
      // Read legacy singular salary only as a fallback; the first edit writes
      // canonical salary rows.
      desiredSalaryRows,
      desiredOfficeFrequency,
      desiredEmploymentTypes: record.resume.desiredEmploymentTypes ?? [],
      currentSalary: record.resume.currentSalary ?? null,
    },
    // Reuse the profile surface's verification projection for current salary.
    verification: await loadOwnClaimBadges(session.personId, record.resume),
    privateConditionRows: await loadPrivateConditionRows(session.personId),
    // Seed the on-demand currency suggestions through the same server count
    // choke used by live updates.
    initialCount: await countPublishedJobsInFrame(
      getDb(),
      frameFromProfile({
        ...record.resume,
        desiredLocations,
        desiredSalaries: desiredSalaryRows,
        desiredOfficeFrequency,
      }),
    ),
  };
}

function parseIntentForm(form: FormData) {
  const mobility = form.get("mobility");
  const sideJobDesire = form.get("sideJobDesire");
  // Send only present fields. The merge preserves omitted intent state, and
  // the choke canonically derives open-to-work from mobility (ADR-0084).
  const parsed = intentFieldsSchema.safeParse({
    ...(typeof mobility === "string" && mobility !== "" ? { mobility } : {}),
    ...(typeof sideJobDesire === "string" && sideJobDesire !== "" ? { sideJobDesire } : {}),
  });
  return parsed;
}

export async function action({ request, context: routerContext }: Route.ActionArgs) {
  const session = await requireCandidateSession(request);
  const operation = beginProfileOperation(request, session.personId);
  const { t } = getInstance(routerContext);
  const form = await request.formData();

  if (form.get("_action") === "save-intent") {
    const expectedVersion = Number(form.get("expectedVersion"));
    if (!Number.isInteger(expectedVersion)) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    const parsed = parseIntentForm(form);
    if (!parsed.success) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    const result = await saveIntentForPerson({
      personId: session.personId,
      intent: parsed.data,
      expectedVersion,
      operation,
    });
    if ("conflict" in result) {
      // `conflict: true` is the machine-readable cue for the client to
      // revalidate the loader (React Router skips revalidation on 4xx).
      return data({ error: t("profile:save.conflict"), conflict: true }, { status: 409 });
    }
    return { ok: true as const, saved: "intent" as const, version: result.version };
  }

  // The private-conditions row verbs: identity always comes from the session; every refusal is
  // a typed 400 on the section's own Banner rail. The add arm runs the compile lane synchronously.
  const privateConditionErrorText = (reason: string): string => {
    switch (reason) {
      case "rows_limit":
        return t("conditions:private.error.rowsLimit");
      case "text_too_long":
        return t("conditions:private.error.textTooLong");
      case "classification_failed":
        return t("conditions:private.error.classificationFailed");
      default:
        return t("common:error.invalidSubmission");
    }
  };
  if (form.get("_action") === "add-private-condition") {
    const input = form.get("input");
    if (typeof input !== "string") {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    const result = await addConditionsForPerson(session.personId, input);
    if ("refused" in result) {
      return data({ error: privateConditionErrorText(result.refused) }, { status: 400 });
    }
    return { ok: true as const, saved: "privateConditionAdded" as const };
  }

  if (form.get("_action") === "delete-private-condition") {
    const rowId = form.get("rowId");
    if (typeof rowId !== "string") {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    const result = await deleteConditionForPerson(session.personId, rowId);
    if ("refused" in result) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    return {
      ok: true as const,
      saved: "privateConditionDeleted" as const,
      snapshot: result.snapshot,
    };
  }

  if (form.get("_action") === "restore-private-condition") {
    const snapshot = form.get("snapshot");
    if (typeof snapshot !== "string") {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    const result = await restoreConditionForPerson(session.personId, snapshot);
    if ("refused" in result) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    return { ok: true as const, saved: "privateConditionRestored" as const };
  }

  if (form.get("_action") === "toggle-private-condition") {
    const rowId = form.get("rowId");
    const enabled = form.get("enabled");
    if (typeof rowId !== "string" || (enabled !== "0" && enabled !== "1")) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    const result = await toggleConditionForPerson(session.personId, rowId, enabled === "1");
    if ("refused" in result) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    return { ok: true as const, saved: "privateConditionToggled" as const };
  }

  if (form.get("_action") === "save-conditions") {
    const expectedVersion = Number(form.get("expectedVersion"));
    const parsedFields = conditionsFieldsSchema.safeParse(parseJsonObject(form.get("fields")));
    if (
      !Number.isInteger(expectedVersion) ||
      !parsedFields.success ||
      parsedFields.data.desiredSalaries?.some((salary) => salary.max !== undefined)
    ) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    // The choke performs read, version check, merge, canonical parse, and save in
    // one transaction. The route only maps errors and records new terms.
    const result = await saveProfileSections({
      personId: session.personId,
      sections: parsedFields.data,
      expectedVersion,
      operation,
    });
    if ("notFound" in result) {
      throw redirect("/signin", { headers: await signOutCandidateHeaders(request) });
    }
    if ("conflict" in result) {
      return data({ error: t("profile:save.conflict"), conflict: true }, { status: 409 });
    }
    if ("invalid" in result) {
      // A merged document that fails canonical refinement is invalid input.
      // The refusal can come from a field this surface does not edit (a stored
      // self-introduction over its ceiling), so name the reason instead of
      // leaving the generic copy as a dead end.
      const [issue] = translateProfileIssues(t, result.issues);
      return data(
        { error: issue?.message ?? t("common:error.invalidSubmission") },
        { status: 400 },
      );
    }
    return { ok: true as const, saved: "conditions" as const, version: result.version };
  }

  return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
}

export type SaveData =
  | { error: string; conflict?: boolean }
  | {
      ok: true;
      saved:
        | "intent"
        | "conditions"
        | "privateConditionAdded"
        | "privateConditionDeleted"
        | "privateConditionRestored"
        | "privateConditionToggled";
      version?: number;
      /** The delete arm's undo payload — round-trip plumbing, never rendered. */
      snapshot?: unknown;
    };

/**
 * Pure guard for save-completion toasts. Only successful responses qualify, and
 * each response object can notify once. Existing banners own error feedback.
 */
export function shouldToastSaved(input: {
  fetcherState: "idle" | "loading" | "submitting";
  data: SaveData | undefined;
  lastToasted: SaveData | undefined;
}): boolean {
  return (
    input.fetcherState === "idle" &&
    input.data !== undefined &&
    "ok" in input.data &&
    input.data !== input.lastToasted
  );
}

export async function clientAction({ serverAction }: Route.ClientActionArgs) {
  return guardTransport(serverAction);
}

export default function ConditionsPanel({ loaderData, actionData }: Route.ComponentProps) {
  const { t } = useTranslation("conditions");
  // During onboarding (step 2) the page keeps the chrome-less editor and its
  // progression footer; outside the shell loader context, preserve the
  // ordinary layout as a defensive default.
  const shellData = useRouteLoaderData<typeof candidateShellLoader>("layouts/candidate-shell");
  const onboarded = shellData?.shell.onboarded ?? true;
  useOnboardingStep(onboarded ? null : "conditions");
  const { profile } = loaderData;

  // A frame-consultation deep link: `?focus=<axis>` emphasizes the
  // section owning the blocking axis and scrolls it into view once, then the
  // param is consumed (the `/profile?focus=` pattern) — no other behavior
  // changes on this surface.
  const [searchParams, setSearchParams] = useSearchParams();
  const focusRef = useRef<JobFrameAxis | null | undefined>(undefined);
  if (focusRef.current === undefined) {
    const raw = searchParams.get("focus");
    focusRef.current = JOB_FRAME_AXES.find((axis) => axis === raw) ?? null;
  }
  const focusAxis = focusRef.current;
  const focusConsumedRef = useRef(false);
  useEffect(() => {
    if (focusAxis === null || focusConsumedRef.current) return;
    focusConsumedRef.current = true;
    const testId =
      focusAxis === "occupation"
        ? "conditions-section-occupations"
        : focusAxis === "workstyle"
          ? "conditions-section-workstyle"
          : "conditions-section-location-salary";
    document.querySelector(`[data-testid="${testId}"]`)?.scrollIntoView({ block: "start" });
    setSearchParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        next.delete("focus");
        return next;
      },
      { replace: true, preventScrollReset: true },
    );
  }, [focusAxis, setSearchParams]);

  // One page-level version coordinates every section save. Revalidation (the
  // conflict recovery path below) re-syncs it; the monotonic max guards
  // against a stale loader read racing a fresher save response.
  const [version, setVersion] = useState(loaderData.version);
  const loaderVersion = loaderData.version;
  useEffect(() => {
    setVersion((current) => Math.max(current, loaderVersion));
  }, [loaderVersion]);
  const [mobility, setMobility] = useState(profile.mobility ?? "");
  // An omitted preference means `not_open` for matching. Use the same default in the
  // editor.
  const [sideJob, setSideJob] = useState<SideJobDesire>(profile.sideJobDesire ?? "not_open");
  // The editable entries are the loader's filled references: each carries the
  // viewer's-language name (D-119); a save writes the number back and the
  // choke keeps only that.
  const [occupations, setOccupations] = useState<OccupationSelection[]>(profile.desiredOccupations);
  const [locations, setLocations] = useState<string[]>(profile.desiredLocations);
  const [salaryRows, setSalaryRows] = useState<DesiredSalaryRow[]>(profile.desiredSalaryRows);
  const [officeFrequency, setOfficeFrequency] = useState<DesiredOfficeFrequency>(
    profile.desiredOfficeFrequency,
  );
  // Start with full-time selected when the profile omits employment types. Any submitted
  // list must be nonempty.
  const [employmentTypes, setEmploymentTypes] = useState<EmploymentType[]>(
    profile.desiredEmploymentTypes.length === 0 ? ["FULL_TIME"] : profile.desiredEmploymentTypes,
  );
  // The frame's employment arm reads the SAVED types only: the full-time option the
  // editor pre-selects on an unset profile is a display default, not a saved
  // condition, so the count here answers the same number the loader, /reports
  // and the agent read (no saved value = no condition) until the person saves.
  const [savedEmploymentTypes, setSavedEmploymentTypes] = useState<EmploymentType[]>(
    profile.desiredEmploymentTypes,
  );
  const [currentSalary, setCurrentSalary] = useState<CurrentSalary | null>(profile.currentSalary);

  const saveFetcher = useFetcher<SaveData | TransportFailed>();
  const revalidator = useRevalidator();
  const { revalidate } = revalidator;
  // Serialize every in-page save on one fetcher rail. Changes made in flight
  // coalesce to their latest values and dispatch on completion; direct reuse
  // of the fetcher would abort the active POST.
  const refused = useOnboardingRefusals();
  const pendingFields = useRef<Record<string, unknown> | null>(null);
  // Pending intent contains only explicitly changed fields.
  const pendingIntent = useRef<Record<string, string> | null>(null);
  // Track in-flight state synchronously because fetcher state remains idle until
  // the render after submit. Relying on state alone can abort the active POST and
  // silently lose a rapid edit.
  const saveInFlight = useRef(false);
  // Response identity prevents effect reruns from duplicating completion toasts.
  const lastToasted = useRef<SaveData | undefined>(undefined);
  // The last body the rail sent, held for the Banner's retry after a send
  // was cut off before the verdict (D-248): overwritten by every dispatch,
  // never cleared — the Banner is drawn only while the answer is a cut-off.
  const lastDispatched = useRef<Record<string, string> | null>(null);
  // What a cut-off send carried, until it is sent again: by the Banner's
  // retry (the body as sent), or folded under the next direct send of the
  // same kind, or flushed into the queue behind the next ok answer — so an
  // edit made instead of pressing retry never drops it (D-248).
  const unsent = useRef<{
    fields: Record<string, unknown> | null;
    intent: Record<string, string> | null;
  }>({ fields: null, intent: null });

  const dispatchSave = useCallback(
    (body: Record<string, string>) => {
      saveInFlight.current = true;
      lastDispatched.current = body;
      saveFetcher.submit(body, { method: "post" });
    },
    [saveFetcher],
  );
  // Sends the last body again, as sent (`expectedVersion` included: the
  // server reached no verdict, so its version did not move). What was edited
  // meanwhile waits in the queue and drains behind the resend's ok answer.
  // Returns whether the resend left, so only an accepted press spins the
  // Banner's hand (D-360).
  const retrySave = useCallback((): boolean => {
    const body = lastDispatched.current;
    if (body === null || saveInFlight.current || saveFetcher.state !== "idle") return false;
    if (body._action === "save-intent") unsent.current.intent = null;
    else unsent.current.fields = null;
    dispatchSave(body);
    return true;
  }, [dispatchSave, saveFetcher.state]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: currentVersion is an imperative read of already-rendered state; the drain keys on the fetcher cycle
  useEffect(() => {
    if (saveFetcher.state !== "idle" || saveFetcher.data === undefined) return;
    const saved = saveFetcher.data;
    saveInFlight.current = false;
    if (isTransportFailed(saved)) {
      // Cut off before the verdict (D-248): no toast, no version move, and
      // the queue is kept as it is — the Banner's retry resends the last
      // body, and the ok answer to THAT drains what was edited meanwhile.
      // The body itself is kept as unsent for the paths that never press
      // retry: an edit of the same kind folds it under its own fields, and
      // any other ok answer flushes it into the queue.
      const body = lastDispatched.current;
      if (body !== null) {
        if (body._action === "save-intent") {
          const { _action, expectedVersion, ...intentFields } = body;
          unsent.current.intent = { ...(unsent.current.intent ?? {}), ...intentFields };
        } else if (typeof body.fields === "string") {
          unsent.current.fields = { ...(unsent.current.fields ?? {}), ...JSON.parse(body.fields) };
        }
      }
      return;
    }
    // All autosave kinds share the profile completion language. A dedupe key
    // replaces rapid queued notifications instead of stacking them.
    if (
      shouldToastSaved({
        fetcherState: saveFetcher.state,
        data: saved,
        lastToasted: lastToasted.current,
      })
    ) {
      lastToasted.current = saved;
      toast({
        title: t("save.toastTitle"),
        dedupeKey: "conditions-saved",
      });
    }
    // A refusal drops the queue, but the editor keeps its values. Only
    // a success carrying those same fields can confirm them again.
    const sent = lastDispatched.current;
    if (refused && sent && ("error" in saved || refused.size > 0)) {
      const { _action, expectedVersion, ...intent } = sent;
      const keys = Object.keys(
        _action === "save-intent" ? intent : JSON.parse(sent.fields ?? "{}"),
      );
      if ("error" in saved) {
        for (const key of [
          ...keys,
          ...Object.keys(pendingFields.current ?? {}),
          ...Object.keys(pendingIntent.current ?? {}),
          ...Object.keys(unsent.current.fields ?? {}),
          ...Object.keys(unsent.current.intent ?? {}),
        ])
          refused.add(key);
      } else {
        for (const key of keys) refused.delete(key);
      }
    }
    if ("error" in saved) {
      // Never replay queued values after an error — reviving stale changes
      // could overwrite newer data. On a conflict, refresh the loader data
      // (React Router skips revalidation on 4xx) so the version re-syncs and
      // the next edit saves without a manual reload.
      pendingFields.current = null;
      pendingIntent.current = null;
      unsent.current = { fields: null, intent: null };
      if (saved.conflict === true) revalidate();
      return;
    }
    if ("version" in saved && typeof saved.version === "number") {
      setVersion(saved.version);
    }
    // Every ok response drains the queue. The drain order is fixed only for
    // determinism; version-carrying dispatches use the response's version and
    // fall back to the tracked one otherwise.
    const expectedVersion =
      "version" in saved && typeof saved.version === "number" ? saved.version : currentVersion();
    // A cut-off send of the other kind that nothing resent yet rides the
    // queue now, under whatever was edited since.
    if (unsent.current.intent !== null) {
      pendingIntent.current = { ...unsent.current.intent, ...(pendingIntent.current ?? {}) };
      unsent.current.intent = null;
    }
    if (unsent.current.fields !== null) {
      pendingFields.current = { ...unsent.current.fields, ...(pendingFields.current ?? {}) };
      unsent.current.fields = null;
    }
    if (pendingIntent.current !== null) {
      const intentFields = pendingIntent.current;
      pendingIntent.current = null;
      dispatchSave({
        _action: "save-intent",
        expectedVersion: String(expectedVersion),
        ...intentFields,
      });
    } else if (pendingFields.current !== null) {
      const fields = pendingFields.current;
      pendingFields.current = null;
      dispatchSave({
        _action: "save-conditions",
        expectedVersion: String(expectedVersion),
        fields: JSON.stringify(fields),
      });
    }
  }, [saveFetcher.state, saveFetcher.data, dispatchSave, t, revalidate, refused]);

  // A completed response exposes its version before the state effect runs. Read
  // it directly to prevent a rapid next save from using a stale expected version
  // and discarding the queue on conflict.
  function currentVersion(): number {
    const responded = saveFetcher.data;
    if (
      responded !== undefined &&
      "version" in responded &&
      typeof responded.version === "number" &&
      responded.version > version
    ) {
      return responded.version;
    }
    return version;
  }

  function submitConditions(fields: Record<string, unknown>) {
    if (saveInFlight.current || saveFetcher.state !== "idle") {
      pendingFields.current = { ...(pendingFields.current ?? {}), ...fields };
      return;
    }
    // Idle with a queue or an unsent body means a send was cut off and no
    // retry pressed: this send carries them under its own fields, oldest
    // first, so nothing queued behind the cut-off can overwrite it later.
    const merged = {
      ...(unsent.current.fields ?? {}),
      ...(pendingFields.current ?? {}),
      ...fields,
    };
    unsent.current.fields = null;
    pendingFields.current = null;
    dispatchSave({
      _action: "save-conditions",
      expectedVersion: String(currentVersion()),
      fields: JSON.stringify(merged),
    });
  }

  // Build frames from edited values and debounce count requests; `byCurrency`
  // feeds the on-demand currency suggestions. The loader seeds the initial
  // value through the same count choke.
  const countFetcher = useFetcher<JobFrameCount | ReadFailed>();
  const [count, setCount] = useState<JobFrameCount | null>(loaderData.initialCount);
  const [editedFrameKey, setEditedFrameKey] = useState(() =>
    JSON.stringify(
      frameFromProfile({
        desiredOccupations: profile.desiredOccupations,
        desiredLocations: profile.desiredLocations,
        desiredSalaries: profile.desiredSalaryRows,
        ...(profile.desiredOfficeFrequency === null
          ? {}
          : { desiredOfficeFrequency: profile.desiredOfficeFrequency }),
        desiredEmploymentTypes: savedEmploymentTypes,
      }),
    ),
  );
  const dispatchedFrameKey = useRef<string | null>(null);
  const countTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (countTimer.current !== null) clearTimeout(countTimer.current);
    },
    [],
  );

  function scheduleCount(next: {
    occupations: DesiredOccupation[];
    locations: string[];
    salaryRows: DesiredSalaryRow[];
    officeFrequency: DesiredOfficeFrequency | undefined;
    employmentTypes: EmploymentType[];
  }) {
    const frame = frameFromProfile({
      desiredOccupations: next.occupations,
      desiredLocations: next.locations,
      desiredSalaries: next.salaryRows,
      ...(next.officeFrequency === undefined
        ? {}
        : { desiredOfficeFrequency: next.officeFrequency }),
      desiredEmploymentTypes: next.employmentTypes,
    });
    const key = JSON.stringify(frame);
    setEditedFrameKey(key);
    if (countTimer.current !== null) clearTimeout(countTimer.current);
    countTimer.current = setTimeout(() => {
      dispatchedFrameKey.current = key;
      countFetcher.submit(frame, {
        method: "post",
        action: "/api/job-frame-count",
        encType: "application/json",
      });
    }, FRAME_COUNT_DEBOUNCE_MS);
  }

  // A recount that never reached its answer is not an answer (D-295): the
  // last count that arrived stays, so a currency row that was suggested is
  // not withdrawn by a dropped line, and nothing is said — the page shows no
  // number, and a suggestion is an invitation the person confirms by typing
  // a lower bound. The next change of a counted condition counts again.
  const countData = countFetcher.data;
  useEffect(() => {
    if (countData === undefined || isReadFailed(countData)) return;
    if (
      shouldReflectFrameCount({
        fetcherState: countFetcher.state,
        hasData: true,
        dispatchedFrameKey: dispatchedFrameKey.current,
        editedFrameKey,
      })
    ) {
      setCount(countData);
    }
  }, [countFetcher.state, countData, editedFrameKey]);

  // Send only changed intent fields; the merge preserves all others.
  function submitIntent(fields: Record<string, string>) {
    if (saveInFlight.current || saveFetcher.state !== "idle") {
      // Intent shares the serialization queue so it cannot abort a section save.
      pendingIntent.current = { ...(pendingIntent.current ?? {}), ...fields };
      return;
    }
    // The same fold as `submitConditions`: a cut-off intent and its queue
    // ride under this send instead of draining over it later.
    const merged = {
      ...(unsent.current.intent ?? {}),
      ...(pendingIntent.current ?? {}),
      ...fields,
    };
    unsent.current.intent = null;
    pendingIntent.current = null;
    dispatchSave({
      _action: "save-intent",
      expectedVersion: String(currentVersion()),
      ...merged,
    });
  }

  function handleMobilityChange(level: MobilityLevel) {
    setMobility(level);
    submitIntent({ mobility: level });
  }

  function handleSideJobChange(next: SideJobDesire) {
    setSideJob(next);
    submitIntent({ sideJobDesire: next });
  }

  function handleOccupationsChange(next: OccupationSelection[]) {
    setOccupations(next);
    submitConditions({ desiredOccupations: next });
    scheduleCount({
      occupations: next,
      locations,
      salaryRows,
      officeFrequency,
      employmentTypes: savedEmploymentTypes,
    });
  }

  function handleLocationsChange(next: string[]) {
    // The picker blocks removal of the last location. An empty list here means the
    // initial state is still unset. Omit it so the server accepts a save of other fields.
    if (next.length === 0) return;
    const updated = locationChangeSubmission(locations, next, salaryRows);
    setLocations(updated.locations);
    setSalaryRows(updated.salaryRows);
    submitConditions(updated.fields);
    scheduleCount({
      occupations,
      locations: updated.locations,
      salaryRows: updated.salaryRows,
      officeFrequency,
      employmentTypes: savedEmploymentTypes,
    });
  }

  function handleSalaryRowsChange(next: DesiredSalaryRow[]) {
    setSalaryRows(next);
    submitConditions({ desiredSalaries: next });
    scheduleCount({
      occupations,
      locations,
      salaryRows: next,
      officeFrequency,
      employmentTypes: savedEmploymentTypes,
    });
  }

  function handleOfficeFrequencyChange(next: DesiredOfficeFrequency) {
    setOfficeFrequency(next);
    submitConditions({ desiredOfficeFrequency: next });
    scheduleCount({
      occupations,
      locations,
      salaryRows,
      officeFrequency: next,
      employmentTypes: savedEmploymentTypes,
    });
  }

  function handleEmploymentTypesChange(next: EmploymentType[]) {
    setEmploymentTypes(next);
    // Persisted as a whole-set replace; the module never emits [] (the
    // min(1) contract — the last chip cannot be removed). The frame counts
    // employment (every type = no condition), so the count follows the edit.
    setSavedEmploymentTypes(next);
    submitConditions({ desiredEmploymentTypes: next });
    scheduleCount({ occupations, locations, salaryRows, officeFrequency, employmentTypes: next });
  }

  function handleCurrentSalaryChange(next: CurrentSalary | null) {
    setCurrentSalary(next);
    // Current salary is persisted but does not affect the matching frame.
    submitConditions({ currentSalary: next });
  }

  const suggestions = suggestOnDemandCurrencies(locations, salaryRows, count?.byCurrency ?? []);

  const errorText =
    saveFetcher.data !== undefined && "error" in saveFetcher.data
      ? saveFetcher.data.error
      : actionData !== undefined && "error" in actionData
        ? actionData.error
        : null;
  // A send cut off before the verdict keeps the edited fields and the queue
  // (D-248); the Banner's retry is the rail's resend of the last body.
  const sendFailed = useSendFailed(saveFetcher.data ?? actionData);

  // The editor column takes every pixel the 380px rail leaves.
  const body = (
    <div
      className="mx-auto flex w-full max-w-shell flex-1 flex-col gap-4"
      data-testid="conditions-panel"
    >
      <PageHeader className="mb-0" title={t("page.title")} />
      {errorText !== null ? (
        <Banner variant="error" data-testid="conditions-error">
          {errorText}
        </Banner>
      ) : null}
      {sendFailed !== null ? (
        <SendFailedBanner
          retry={
            sendFailed === "own"
              ? { send: retrySave, busy: saveFetcher.state !== "idle" }
              : undefined
          }
        />
      ) : null}
      <div
        className="grid grid-cols-1 items-start gap-5 min-[981px]:grid-cols-(--conditions-workspace-cols)"
        style={{ "--conditions-workspace-cols": "minmax(0,1fr) 380px" } as CSSProperties}
      >
        <section className="min-w-0">
          <ConditionsModule
            {...(focusAxis === null ? {} : { focusAxis })}
            selectedMobility={mobility}
            onMobilityChange={handleMobilityChange}
            sideJobDesire={sideJob}
            onSideJobDesireChange={handleSideJobChange}
            desiredEmploymentTypes={employmentTypes}
            onDesiredEmploymentTypesChange={handleEmploymentTypesChange}
            occupations={occupations}
            onOccupationsChange={handleOccupationsChange}
            locations={locations}
            onLocationsChange={handleLocationsChange}
            salaryRows={salaryRows}
            onSalaryRowsChange={handleSalaryRowsChange}
            salarySuggestions={suggestions}
            currentSalary={currentSalary}
            onCurrentSalaryChange={handleCurrentSalaryChange}
            {...(loaderData.verification["/currentSalary"] === undefined
              ? {}
              : { currentSalaryBadge: loaderData.verification["/currentSalary"] })}
            officeFrequency={officeFrequency}
            onOfficeFrequencyChange={handleOfficeFrequencyChange}
          />
          <div className="mt-5">
            <PrivateConditionsSettings rows={loaderData.privateConditionRows} />
          </div>
        </section>
        <aside ref={pageRailHeight} className="min-w-0 min-[981px]:page-rail">
          <ConditionsRail
            mobility={mobility}
            desiredEmploymentTypes={employmentTypes}
            sideJobDesire={sideJob}
            occupations={occupations}
            locations={locations}
            salaryRows={salaryRows}
            officeFrequency={officeFrequency}
            onboarded={onboarded}
          />
        </aside>
      </div>
    </div>
  );
  if (!onboarded) {
    // The progression footer is a main sibling so `w-full` resolves against
    // the viewport instead of the padded editor container.
    return (
      <>
        <main className="mx-auto flex w-full max-w-shell flex-1 flex-col p-6">{body}</main>
        <OnboardingConditionsFooter
          onboarded={false}
          readVersion={() => {
            const result = saveFetcher.data ?? actionData;
            if (
              refused?.size ||
              saveInFlight.current ||
              saveFetcher.state !== "idle" ||
              pendingIntent.current ||
              pendingFields.current ||
              unsent.current.fields ||
              unsent.current.intent ||
              sendFailed !== null ||
              (result !== undefined && !("ok" in result))
            )
              return null;
            return currentVersion();
          }}
          hasDesiredLocations={locations.length > 0}
          returnTo={shellData?.onboardingReturnTo ?? null}
        />
      </>
    );
  }
  return <main className="mx-auto w-full max-w-shell p-6">{body}</main>;
}
