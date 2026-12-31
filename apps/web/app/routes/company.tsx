import { useOnboardingStep, useOnboardingLink } from "../components/onboarding-steps";
import {
  addOrganizationKnownName,
  getDb,
  getOrgBriefDefaults,
  getOrgMembership,
  listOrganizationKnownNames,
  ORGANIZATION_KNOWN_NAME_MAX_COUNT,
  removeOrganizationKnownName,
} from "@matchwire/db";
import {
  type CompanyFact,
  type CompanyImportSelection,
  type CompanyLink,
  companyNameInputSchema,
  parseLinkUrl,
  UUID_PATTERN,
} from "@matchwire/schema";
import type { TFunction } from "i18next";
import {
  type CSSProperties,
  type FormEvent,
  type Ref,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { data, Form, Link, useFetcher, useRouteLoaderData } from "react-router";
import {
  applyCompanyImportEntries,
  companyImportSelectionsSchema,
  dismissCompanyImportEntries,
  loadCompanyImportTray,
  orgImportDismissItemsSchema,
  registerOrgImportErrorLabel,
  registerOrgImports,
  removeOrgImportSource,
  resolveAppliedCompanyImportEntry,
  retryFailedOrgImportSource,
} from "../company-import.server";
import {
  addFact,
  addLink,
  type CompanyMutationResult,
  deleteFact,
  deleteLink,
  loadCompanyDoc,
  restoreFact,
  saveIntro,
  updateFact,
} from "../company.server";
import { withReturnTo } from "../components/auth/entrance";
import {
  type EntryFormDoor,
  entryFormFrame,
  entryFormOpensOnAnswer,
  returnToEntryFormDoor,
} from "../components/entry-form-door";
import {
  endPressedHandWatch,
  LIST_FRAME_PROPS,
  watchAnswerPressed,
} from "../components/ui/answer-leave-focus";
import {
  CHIP_SEAT_CLASS,
  CHIP_SEAT_PROPS,
  useHeldSeats,
  watchChipRemovePressed,
} from "../components/ui/chip-remove-focus";
import { EntryAddButton, EntryBox, EntryVerbs } from "../components/entry-list-parts";
import {
  ConflictChoiceFieldset,
  DRAFT_CARD_CLASSES,
  DraftActs,
  DraftSourceLine,
} from "../components/import-draft-parts";
import { ImportRail } from "../components/import-rail";
import { LINK_ROW_CLASSES, LinkRowBody, MonoBadge } from "../components/link-row-parts";
import { Markdown } from "../components/markdown";
import { MdEditor } from "../components/md-editor";
import { orgActionErrorLabel } from "../components/org-action-labels";
import { OrgNameField } from "../components/org-name-field";
import {
  ProfileDirtyBoundary,
  useProfileDirtyState,
  useScopeSend,
} from "../components/profile-dirty-state";
import { SECTION_HEAD_CLASSES, SectionStatusChip } from "../components/profile-entry-section";
import { RewriteButton, useRewriteField } from "../components/rewrite-parts";
import { Banner } from "../components/ui/banner";
import { Button, ButtonLink } from "../components/ui/button";
import { PageFootBar } from "../components/page-foot-bar";
import { Card, CardTitle } from "../components/ui/card";
import { cn, STANDALONE_LINK_CLASSES } from "../components/ui/cn";
import { Field } from "../components/ui/field";
import { Input } from "../components/ui/input";
import { useKeptHand } from "../components/ui/kept-hand";
import { useFieldRefusal } from "../components/ui/use-field-refusal";
import { PageHeader } from "../components/ui/page-header";
import { toast, UNDO_TOAST_MS } from "../components/ui/toast";
import { type ImportBody, ImportBodyRefusedError, withImportBody } from "../import-body.server";
import { getInstance } from "../i18n/i18next.server";
import type { loader as staffShellLoader } from "../layouts/staff-shell";
import { pageRailHeight } from "../lib/page-rail-height";
import { useInPageSave } from "../lib/use-in-page-save";
import { useResendTurn, useWriteTurn } from "../lib/write-turn";
import { useSendFailed } from "../lib/use-send-failed";
import { useImportPoll } from "../lib/import-poll";
import { keepThroughTimedReread } from "../lib/timed-reread";
import { loadOrgProfile, renameOrg, requireFullStaff, requireOrgAdmin } from "../org.server";
import { handleRewriteField } from "../rewrite-action.server";
import type { Route } from "./+types/company";
import { SendFailedBanner } from "../components/ui/send-failed-banner";
import { type TransportFailed, guardTransport } from "../lib/transport-failure";
import { parseExpectedVersion } from "../lib/expected-version";

/**
 * Company-wide profile workspace for information that does not vary by job.
 * Organization names remain owned by `renameOrg`; introduction, facts, and links
 * save only through the company-profile choke points. Links wear the candidate
 * profile's row: the display name comes from the URL, and the site icon loads
 * only through the same-origin `/api/favicon` proxy.
 *
 * The import rail precedes the document on narrow layouts and occupies a 380px
 * side column on wide layouts. Imported drafts require an explicit human action;
 * conflicts default to the current value, and imports never overwrite confirmed
 * content automatically.
 */

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: loaderData?.metaTitle ?? "matchwire" }];
}

export async function loader({ request, context }: Route.LoaderArgs) {
  const session = await requireFullStaff(request, context);
  const { t } = getInstance(context);
  const ctx = { organizationId: session.organizationId };
  const [state, org, membership, importTray, defaults, knownNames] = await Promise.all([
    loadCompanyDoc(ctx),
    loadOrgProfile(ctx),
    getOrgMembership(getDb(), ctx, { personId: session.personId }),
    loadCompanyImportTray(ctx),
    getOrgBriefDefaults(getDb(), ctx),
    listOrganizationKnownNames(getDb(), ctx),
  ]);
  return {
    metaTitle: t("company:page.metaTitle"),
    orgName: org.name,
    knownNames: knownNames.map((row) => ({ id: row.id, name: row.name })),
    isAdmin: membership?.role === "admin",
    // The admin's onboarding step 1: while incomplete, the sticky
    // first-run footer leads to the connect step.
    firstRun: membership?.role === "admin" && membership.onboardedAt === null,
    profileExists: state.exists,
    // The document version this page read: every company-document write
    // hands it back as `expectedVersion`, and a stale one is the 409 below.
    version: state.version,
    intro: state.doc.intro,
    facts: state.doc.facts,
    links: state.doc.links,
    importTray,
    defaultsRowCount: defaults?.doc.rows.length ?? 0,
  };
}

/** Labels of the section headings that the company page suggests for the intro. */
export function introSectionLabels(t: TFunction): string[] {
  return [
    t("company:intro.sections.about"),
    t("company:intro.sections.values"),
    t("company:intro.sections.environment"),
  ];
}

/**
 * Builds the restore payload retained by the fact-deletion undo toast.
 * `version` is the document version at the moment undo is pressed (the
 * delete's own revalidation already moved it past the deleting save).
 */
export function restoreFactFields(
  deleted: CompanyFact,
  index: number,
  version: number,
): Record<string, string> {
  return {
    intent: "restore-fact",
    label: deleted.label,
    value: deleted.value,
    index: String(index),
    expectedVersion: String(version),
  };
}

function parseIndex(raw: FormDataEntryValue | null): number | null {
  const index = Number.parseInt(String(raw ?? ""), 10);
  return Number.isInteger(index) && index >= 0 ? index : null;
}

function safeJsonParse(raw: FormDataEntryValue | null): unknown {
  if (typeof raw !== "string") return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

type ActionSuccess = {
  ok: true;
  intent: string;
  deleted?: CompanyFact;
  index?: number;
  registered?: number;
  /** Rewrite payload returned to the fetcher; never persisted. */
  text?: string;
  /** add-known-name: the declaration choke's own answer, so the rail can say what happened. */
  outcome?: "added" | "already" | "official";
};

function isFactInputIntent(intent: string) {
  return intent === "add-fact" || intent === "update-fact" || intent === "restore-fact";
}

export async function action(args: Route.ActionArgs) {
  const session = await requireFullStaff(args.request, args.context);
  try {
    return await withImportBody(args.request, (body) => actionOn(args, session, body));
  } catch (error) {
    if (!(error instanceof ImportBodyRefusedError)) throw error;
    const { t } = getInstance(args.context);
    return data({ intent: "", error: t("common:error.invalidSubmission") }, { status: 400 });
  }
}

/** The action over a body already read: its text fields, and its files still in the temp area. */
async function actionOn(
  { request, context }: Route.ActionArgs,
  session: Awaited<ReturnType<typeof requireFullStaff>>,
  { form, files, filesBeyondBatch }: ImportBody,
) {
  const { t } = getInstance(context);
  const ctx = { organizationId: session.organizationId };
  // The shared ImportRail posts `_action`; the page's own forms post `intent`.
  const intent = String(form.get("intent") ?? form.get("_action") ?? "");
  const refuse = (error: string, status = 400) => data({ intent, error }, { status });
  /** A refusal that belongs to one field: it renders under that field, not in the section Banner (D-216). */
  const refuseField = (error: string, field: "url") =>
    data({ intent, error, field }, { status: 400 });
  // Every write to the company document reads the version the page carried;
  // a missing or malformed one is a bad submission (400), never a conflict.
  const docVersion = () => parseExpectedVersion(form.get("expectedVersion"));
  const invalidSubmission = () => refuse(t("common:error.invalidSubmission"));
  // What an open form read when it opened, sent beside what it now holds. A
  // page loaded before the forms sent it has none, and is judged by the
  // version alone.
  const opened = (name: "openedIntro" | "openedLabel" | "openedValue") => {
    const value = form.get(name);
    return typeof value === "string" ? value : undefined;
  };
  const mapResult = (result: CompanyMutationResult): ReturnType<typeof refuse> | ActionSuccess => {
    if (result.ok) return { ok: true as const, intent };
    // The document moved under the page (another tab, another staff member,
    // the employer MCP) — or the content an open form replaces did: the
    // brief's 409, the person's input left in place.
    if (result.error === "conflict") return refuse(t("company:errors.conflict"), 409);
    // Only fact intents and add-link can answer `duplicate` — the copy names
    // the section's own vocabulary (fact label vs link name).
    if (result.error === "duplicate") {
      return refuse(
        intent === "add-link"
          ? t("company:links.errorDuplicate")
          : t("company:facts.errorDuplicate"),
      );
    }
    return refuse(
      result.error === "not_found" ? t("company:errors.rowGone") : t("company:errors.invalid"),
    );
  };

  // Company imports are organization-wide, so their jobId is null.
  if (intent === "register-imports") {
    const urls = form.getAll("url").map((value) => String(value));
    const pastes = form.getAll("paste").map((value) => String(value));
    const result = await registerOrgImports(ctx, session.personId, {
      jobId: null,
      urls,
      files,
      filesBeyondBatch,
      pastes,
    });
    if (!result.ok) {
      return data(
        { intent, error: registerOrgImportErrorLabel(t, result) },
        { status: result.error === "rate_limited" ? 429 : 400 },
      );
    }
    return { ok: true as const, intent, registered: result.registered };
  }

  if (intent === "delete-import-source") {
    const sourceId = String(form.get("sourceId") ?? "");
    if (!UUID_PATTERN.test(sourceId)) return refuse(t("common:error.invalidSubmission"));
    await removeOrgImportSource(ctx, { jobId: null, sourceId });
    return { ok: true as const, intent };
  }

  // Re-queue one failed row (its stored `ref` is re-read — no re-upload).
  // The choke refuses non-failed rows and rows outside this face; both
  // surface as the same 400 so a forged id learns nothing.
  if (intent === "retry-import-source") {
    const sourceId = String(form.get("sourceId") ?? "");
    if (!UUID_PATTERN.test(sourceId)) return refuse(t("common:error.invalidSubmission"));
    const retried = await retryFailedOrgImportSource(ctx, { jobId: null, sourceId });
    if (!retried) return refuse(t("common:error.invalidSubmission"));
    return { ok: true as const, intent };
  }

  if (intent === "apply-import-entries") {
    const parsed = companyImportSelectionsSchema.safeParse(safeJsonParse(form.get("items")));
    if (!parsed.success) return invalidSubmission();
    const expectedVersion = docVersion();
    if (expectedVersion === null) return invalidSubmission();
    const outcome = await applyCompanyImportEntries(ctx, parsed.data, expectedVersion);
    if ("conflict" in outcome) return refuse(t("company:errors.conflict"), 409);
    if ("invalid" in outcome) return refuse(t("company:errors.rowGone"));
    return { ok: true as const, intent };
  }

  if (intent === "dismiss-import-entries") {
    const parsed = orgImportDismissItemsSchema.safeParse(safeJsonParse(form.get("items")));
    if (!parsed.success) return refuse(t("common:error.invalidSubmission"));
    await dismissCompanyImportEntries(ctx, parsed.data);
    return { ok: true as const, intent };
  }

  // Organization names have one owner: reauthorize as admin and use `renameOrg`.
  if (intent === "rename") {
    const gate = await requireOrgAdmin(request);
    if (!gate.ok) return refuse(t("org:errors.adminOnly"), 403);
    const result = await renameOrg(gate.context, { name: String(form.get("name") ?? "") });
    if ("error" in result) return refuse(orgActionErrorLabel(t, result.error));
    return { ok: true as const, intent };
  }

  if (intent === "save-intro") {
    const expectedVersion = docVersion();
    if (expectedVersion === null) return invalidSubmission();
    return mapResult(
      await saveIntro(ctx, {
        intro: String(form.get("intro") ?? ""),
        expectedVersion,
        openedIntro: opened("openedIntro"),
      }),
    );
  }

  // The shared rewrite seam runs inside this route's
  // requireFullStaff gate; returns text only, persists nothing. The ok
  // shape rides this route's ActionSuccess convention (`intent` present)
  // so the page's intent-keyed effects stay type-narrowable.
  if (intent === "rewrite-field") {
    const outcome = await handleRewriteField(form, {
      rateLimitKey: `${session.organizationId}:${session.personId}`,
      t,
    });
    return "ok" in outcome ? ({ ok: true, intent, text: outcome.text } as ActionSuccess) : outcome;
  }

  const factInput = () => ({
    label: String(form.get("label") ?? ""),
    value: String(form.get("value") ?? ""),
  });

  if (isFactInputIntent(intent)) {
    const expectedVersion = docVersion();
    if (expectedVersion === null) return invalidSubmission();
    const input = { ...factInput(), expectedVersion };
    if (input.label.trim() === "" || input.value.trim() === "") {
      return refuse(t("company:facts.errorRequired"));
    }
    if (intent === "add-fact") return mapResult(await addFact(ctx, input));
    const index = parseIndex(form.get("index"));
    if (index === null) return refuse(t("company:errors.rowGone"));
    if (intent === "update-fact") {
      const label = opened("openedLabel");
      const value = opened("openedValue");
      return mapResult(
        await updateFact(ctx, {
          ...input,
          index,
          opened: label === undefined || value === undefined ? undefined : { label, value },
        }),
      );
    }
    return mapResult(await restoreFact(ctx, { ...input, index }));
  }

  if (intent === "delete-fact") {
    const expectedVersion = docVersion();
    if (expectedVersion === null) return invalidSubmission();
    const index = parseIndex(form.get("index"));
    if (index === null) return refuse(t("company:errors.rowGone"));
    const result = await deleteFact(ctx, { index, expectedVersion });
    if (!result.ok) return mapResult(result);
    return { ok: true as const, intent, deleted: result.deleted, index: result.index };
  }

  if (intent === "add-link") {
    const url = String(form.get("url") ?? "").trim();
    if (!isHttpsUrl(url)) {
      return refuseField(t("company:links.errorHttps"), "url");
    }
    const expectedVersion = docVersion();
    if (expectedVersion === null) return invalidSubmission();
    const result = await addLink(ctx, { url, expectedVersion });
    if (result.ok) {
      // Saving a prefilled link consumes its import draft entry.
      const importSourceId = String(form.get("importSourceId") ?? "");
      const importEntryKey = String(form.get("importEntryKey") ?? "");
      if (UUID_PATTERN.test(importSourceId) && importEntryKey !== "") {
        await resolveAppliedCompanyImportEntry(ctx, importSourceId, importEntryKey);
      }
    }
    return mapResult(result);
  }

  if (intent === "delete-link") {
    const expectedVersion = docVersion();
    if (expectedVersion === null) return invalidSubmission();
    const index = parseIndex(form.get("index"));
    if (index === null) return refuse(t("company:errors.rowGone"));
    return mapResult(await deleteLink(ctx, { index, expectedVersion }));
  }

  // Known company names: the same requireFullStaff gate as the rest of
  // the page — a declaration is company information, not an identity change
  // (renames alone re-gate as admin). No-ops (already declared, the official
  // name itself) answer ok — nothing was lost — and carry the outcome so the
  // toast can tell the truth instead of "added".
  if (intent === "add-known-name") {
    const raw = String(form.get("name") ?? "");
    const parsed = companyNameInputSchema.safeParse(raw);
    if (!parsed.success) {
      return refuse(
        raw.trim() === ""
          ? t("company:knownNames.errorRequired")
          : t("company:knownNames.errorLength"),
      );
    }
    const result = await addOrganizationKnownName(getDb(), {
      organizationId: ctx.organizationId,
      name: parsed.data,
    });
    if (result.outcome === "limit") {
      return refuse(
        t("company:knownNames.errorLimit", { max: String(ORGANIZATION_KNOWN_NAME_MAX_COUNT) }),
      );
    }
    return { ok: true as const, intent, outcome: result.outcome } satisfies ActionSuccess;
  }

  if (intent === "remove-known-name") {
    await removeOrganizationKnownName(getDb(), {
      organizationId: ctx.organizationId,
      knownNameId: String(form.get("knownNameId") ?? ""),
    });
    return { ok: true as const, intent };
  }

  return refuse(t("common:error.invalidSubmission"));
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

const EMPTY_LINE_CLASSES = "m-0 mt-3 text-fg-muted text-sub";

/** A fact's editor holds its row's mark and the label it opened on: positions move under it. */
type OpenFact = { fact: string; label: string };
type OpenForm = null | "intro" | "fact-new" | OpenFact;

/** The link seam's rule — parsable and https (the UI deliberately narrows z.url()) — checked before the send too. */
function isHttpsUrl(url: string): boolean {
  try {
    new URL(url);
  } catch {
    return false;
  }
  return url.startsWith("https://");
}

function sectionErrorOf(
  actionData: { intent?: string; error?: string } | undefined,
  intents: readonly string[],
): string | null {
  if (actionData?.error !== undefined && intents.includes(actionData.intent ?? "")) {
    return actionData.error;
  }
  return null;
}

/*
 * Every company-document form carries the loader's CURRENT version as a
 * hidden `expectedVersion`. The router revalidates loaders only after an
 * action below 400 (react-router's `shouldSkipRevalidation`), so a refused
 * save leaves the page — and the open form's hidden — on the version that was
 * just refused, and pressing again is refused again for as long as the page
 * is not read again. It is read again without a reload: by the import tray's
 * poll, and after any write of this tab that carries no version (a known
 * name, the organization's name, an import's rows). From then on the hidden
 * holds the moved version under text typed over the older read. So the two
 * forms that REPLACE content, the introduction and a fact's edit, also carry
 * what they opened on (`openedIntro`, `openedLabel` and `openedValue`), held
 * for as long as the form is open and never moved by a reread; the server
 * refuses the save while the content it would replace reads otherwise
 * (D-429). A save this tab makes in ANOTHER section does
 * revalidate, and the open form follows the new version, so the person's own
 * edits never trip the lock on themselves — and a document write pressed
 * while another of this tab's is still in flight waits for that answer and
 * its revalidation, then leaves with the version of that moment
 * (`useWriteTurn`, D-424).
 */

/** The undo toast's hand, as the turn and the delete rail name it. */
const UNDO_HAND = "undo";

function FactForm({
  intent,
  index,
  initial,
  version,
  busy = false,
  labelRef,
  onClose,
  onSubmit,
}: {
  intent: "add-fact" | "update-fact";
  index?: number;
  initial?: CompanyFact;
  /** The fact label field, for the page that lands a focus on it. */
  labelRef?: Ref<HTMLInputElement>;
  /** The document version the page holds (the loader's). */
  version: number;
  /** This form's own send is in flight (README §8 inline progress). */
  busy?: boolean;
  onClose: () => void;
  /** The page rail's fetcher dispatch — the plain post remains the no-JS leg. */
  onSubmit?: (event: FormEvent<HTMLFormElement>) => boolean;
}) {
  const { t } = useTranslation("company");
  // The row this form opened on: a reread of the page does not move it.
  const [opened] = useState(initial);
  return (
    <Form
      ref={entryFormFrame}
      method="post"
      className="flex flex-col gap-3"
      onSubmit={onSubmit}
      data-profile-dirty-scope="fact"
      data-testid={`company-${intent}-form`}
    >
      <input type="hidden" name="intent" value={intent} />
      <input type="hidden" name="expectedVersion" value={version} />
      {index !== undefined ? <input type="hidden" name="index" value={index} /> : null}
      {intent === "update-fact" && opened !== undefined ? (
        <>
          <input type="hidden" name="openedLabel" value={opened.label} />
          <input type="hidden" name="openedValue" value={opened.value} />
        </>
      ) : null}
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label={t("facts.labelField")} required>
          <Input
            ref={labelRef}
            name="label"
            defaultValue={opened?.label}
            placeholder={t("facts.labelPlaceholder")}
            data-testid="company-fact-label"
          />
        </Field>
        <Field label={t("facts.valueField")} required>
          <Input
            name="value"
            defaultValue={opened?.value}
            placeholder={t("facts.valuePlaceholder")}
            data-testid="company-fact-value"
          />
        </Field>
      </div>
      <div className="flex gap-2">
        <Button type="submit" variant="solid" size="sm" busy={busy} disabled={busy}>
          {t("form.save")}
        </Button>
        <Button type="button" size="sm" onClick={onClose}>
          {t("form.cancel")}
        </Button>
      </div>
    </Form>
  );
}

type ImportOpResult = { ok: true } | { error: string };

/** The page rail's response shapes — the six in-page verbs answer one of these. */
type SaveData =
  | ActionSuccess
  | {
      intent: string;
      error: string;
      /** Present when the refusal belongs to one field: it renders at that field, not in the Banner. */
      field?: "url";
    };

/**
 * Controlled introduction editor whose rewrite suggestions can replace or undo
 * local state without persisting. Explicit form submission remains the only save.
 * Remounting seeds state from the latest loader value.
 */
export function IntroForm({
  initial,
  version,
  busy = false,
  onClose,
  onSubmit,
}: {
  initial: string;
  /** The document version the page holds (the loader's). */
  version: number;
  /** This form's own send is in flight (README §8 inline progress). */
  busy?: boolean;
  onClose: () => void;
  /** The page rail's fetcher dispatch — the plain post remains the no-JS leg. */
  onSubmit?: (event: FormEvent<HTMLFormElement>) => boolean;
}) {
  const { t } = useTranslation("company");
  const [value, setValue] = useState(initial);
  // The introduction this form opened on: a reread of the page does not move it.
  const [opened] = useState(initial);
  // Typing marks the `intro` scope through the boundary's input listener; a
  // rewrite's replace changes state without an input event, so it marks here.
  const dirtyState = useProfileDirtyState();
  const rewrite = useRewriteField({
    field: "company.intro",
    value,
    onReplace: (next) => {
      dirtyState?.markDirty("intro");
      setValue(next);
    },
    action: "/company",
  });
  return (
    <Form
      ref={entryFormFrame}
      method="post"
      className="mt-4 flex flex-col gap-3"
      data-profile-dirty-scope="intro"
      data-testid="company-intro-form"
      onSubmit={onSubmit}
    >
      <input type="hidden" name="intent" value="save-intro" />
      <input type="hidden" name="expectedVersion" value={version} />
      <input type="hidden" name="openedIntro" value={opened} />
      <MdEditor
        name="intro"
        value={value}
        onChange={setValue}
        ariaLabel={t("intro.heading")}
        sections={introSectionLabels(t)}
        actions={
          <div data-rewrite-field="company.intro">
            <RewriteButton control={rewrite} testId="company-intro-rewrite-beautify" />
          </div>
        }
      />
      <div className="flex gap-2">
        <Button
          type="submit"
          variant="solid"
          busy={busy}
          disabled={busy}
          data-testid="company-intro-save"
        >
          {t("form.save")}
        </Button>
        <Button type="button" onClick={onClose}>
          {t("form.cancel")}
        </Button>
      </div>
    </Form>
  );
}

function isSavedForm(saveData: ActionSuccess, current: OpenForm) {
  return (
    (saveData.intent === "save-intro" && current === "intro") ||
    (saveData.intent === "add-fact" && current === "fact-new") ||
    (saveData.intent === "update-fact" && typeof current === "object" && current !== null)
  );
}

/** The page's dirty scopes: one per editor that can hold unsaved text. */
type CompanyScope = "intro" | "fact" | "name" | "link-add" | "known-name-add";
const INTRO_SCOPES: readonly CompanyScope[] = ["intro"];
const FACT_SCOPES: readonly CompanyScope[] = ["fact"];
const LINK_SCOPES: readonly CompanyScope[] = ["link-add"];
const KNOWN_NAME_SCOPES: readonly CompanyScope[] = ["known-name-add"];
/** The scopes whose save carries the document version (the official name and aliases do not). */
const DOC_SCOPES: readonly CompanyScope[] = ["intro", "fact", "link-add"];

/** The scope an open editor holds — `fact` for both the add and the edit form (one opens at a time). */
function scopeOfOpenForm(form: OpenForm): "intro" | "fact" | null {
  return form === null ? null : form === "intro" ? "intro" : "fact";
}

/** Where an open editor stands: a fact's by its row, whatever its label became. */
function placeOfOpenForm(form: OpenForm): string | null {
  return typeof form === "object" && form !== null ? `row:${form.fact}` : form;
}

/**
 * The door an open editor gives the focus back to as it closes: the hand that
 * opened it, by the place it holds on the page. The Edit buttons share one
 * name, so a fact's door is found through its row — `factKeys` are the rows'
 * marks as the editor closes; the fact gone, the door is the one that adds.
 */
function doorOfOpenForm(form: OpenForm, factKeys: readonly string[]): readonly EntryFormDoor[] {
  if (form === null) return [];
  if (form === "intro") return ["company-intro-edit"];
  const row = form === "fact-new" ? -1 : factKeys.indexOf(form.fact);
  if (row === -1) return ["company-fact-add"];
  return [
    () =>
      document
        .querySelectorAll('[data-testid="company-fact-row"]')
        [row]?.querySelector<HTMLElement>('[data-testid="company-fact-edit"]') ?? null,
  ];
}

/** The route is the dirty boundary; the face inside reads the registry. */
export default function CompanyPage(props: Route.ComponentProps) {
  return (
    <ProfileDirtyBoundary>
      <CompanyFace {...props} />
    </ProfileDirtyBoundary>
  );
}

function CompanyFace({ loaderData, actionData }: Route.ComponentProps) {
  const { t } = useTranslation("company");
  const { t: ti } = useTranslation("import");
  const { t: to } = useTranslation("onboarding");
  const {
    orgName,
    isAdmin,
    firstRun,
    profileExists,
    version,
    intro,
    facts,
    links,
    importTray,
    knownNames,
  } = loaderData;
  useImportPoll(importTray.hasPending);
  // The destination the admin's first-run gate carried here,
  // validated once by the staff shell: the step hands it on to the connect
  // step and to its own defaults editor, so the completion can land there.
  const shellData = useRouteLoaderData<typeof staffShellLoader>("layouts/staff-shell");
  const firstRunReturnTo = firstRun ? (shellData?.onboardingReturnTo ?? null) : null;
  const [openForm, setOpenForm] = useState<OpenForm>(null);
  // The editor a save's answer closes, as the page holds it when the answer lands.
  const openFormRef = useRef(openForm);
  openFormRef.current = openForm;
  // The server addresses a fact by position; its row is keyed by a mark of its own, so
  // the rows beside a deleted one keep their own elements and the pressed
  // Delete leaves the page with its row (`chip-remove-focus.ts`). An open
  // editor is held by its row's mark, and keeps its place in the list when
  // its fact left it: no row's coming or going takes the text in it away.
  const openFact = typeof openForm === "object" ? openForm : null;
  const { keys: factKeys, goneAt } = useHeldSeats(
    facts.map((fact) => fact.label),
    openFact === null ? null : { key: openFact.fact, name: openFact.label },
  );
  const factKeysRef = useRef(factKeys);
  factKeysRef.current = factKeys;
  const factRows: Array<{ key: string; label: string; index: number; fact?: CompanyFact }> =
    facts.map((fact, index) => ({ key: factKeys[index] ?? "", label: fact.label, index, fact }));
  // A position no fact holds: the save of a gone fact meets the server's own refusal.
  if (openFact !== null && goneAt !== null)
    factRows.splice(goneAt, 0, { key: openFact.fact, label: openFact.label, index: facts.length });
  const deleteFetcher = useFetcher<typeof action>();
  const handledToastRef = useRef<unknown>(null);
  // The hands with no form of their own (the undo toast's restore) read the
  // version the page holds when they fire, not when their closure was made.
  const versionRef = useRef(version);
  versionRef.current = version;
  // What a write that waited its turn checks before it leaves: the row it was
  // pressed on still holds the same fact, the draft is still on the page.
  const factsRef = useRef(facts);
  factsRef.current = facts;
  const linksRef = useRef(links);
  linksRef.current = links;
  const draftKeysRef = useRef<ReadonlySet<string>>(new Set());
  draftKeysRef.current = new Set(
    [...(importTray.review?.news ?? []), ...(importTray.review?.conflicts ?? [])].map(
      (entry) => entry.entryKey,
    ),
  );
  // One fetcher rail for the page's six in-page verbs; the action's
  // intent echo picks the verb's completion toast. delete-fact/restore-fact
  // stay on `deleteFetcher` (the undo-toast rail), imports on their own.
  const {
    data: saveData,
    submitSave,
    busy,
    isBusy,
    retry,
  } = useInPageSave<SaveData | TransportFailed>((saved) => {
    if (!("ok" in saved)) return null;
    switch (saved.intent) {
      case "rename":
        // The shipped completion copy of the same verb (`renameOrg`) — reused.
        return { title: t("org:profile.renamed"), dedupeKey: "company-name-saved" };
      case "save-intro":
        return { title: t("intro.savedNote"), dedupeKey: "company-intro-saved" };
      case "add-fact":
        return { title: t("facts.addedNote"), dedupeKey: "company-facts-saved" };
      case "update-fact":
        return { title: t("facts.savedNote"), dedupeKey: "company-facts-saved" };
      case "add-link":
        return { title: t("links.addedNote"), dedupeKey: "company-links-saved" };
      case "delete-link":
        return { title: t("links.deletedNote"), dedupeKey: "company-links-saved" };
      case "add-known-name":
        return { title: knownNameNoteFor(saved.outcome), dedupeKey: "company-known-names-saved" };
      case "remove-known-name":
        return { title: t("knownNames.removedNote"), dedupeKey: "company-known-names-saved" };
      default:
        return null;
    }
  });

  // Exhaustive over the choke's non-refusing outcomes: a new outcome must pick
  // its own sentence rather than borrow "added".
  function knownNameNoteFor(outcome: ActionSuccess["outcome"]): string {
    switch (outcome) {
      case "official":
        return t("knownNames.officialNote");
      case "already":
        return t("knownNames.alreadyNote");
      case "added":
      case undefined:
        return t("knownNames.addedNote");
      default:
        return outcome satisfies never;
    }
  }

  // The dirty registry: each editor's scope rides the one rail —
  // saving at an accepted dispatch, closed on ok (the editor closes, or its
  // field clears or remounts, so nothing typed during the flight survives
  // either way), failed on a refusal. `sendingScope` dresses exactly the
  // pressed button in the in-flight face (README §8 inline progress).
  const dirtyState = useProfileDirtyState();
  const sends: Record<CompanyScope, ReturnType<typeof useScopeSend>> = {
    intro: useScopeSend("intro"),
    fact: useScopeSend("fact"),
    name: useScopeSend("name"),
    "link-add": useScopeSend("link-add"),
    "known-name-add": useScopeSend("known-name-add"),
  };
  const importApply = useFetcher<ImportOpResult>();
  const importDismiss = useFetcher<ImportOpResult>();
  const importRailBusy = importApply.state !== "idle" || importDismiss.state !== "idle";
  // One document write of this tab at a time across the three rails (D-424,
  // D-427), and one save at a time on the save rail (D-446). The delete rail
  // does not wait for itself either: a second send on it would drop the
  // reading of the first one's answer. The apply rail ignores a press while it
  // sends, the save rail only the repeated press of the form it sends, and the
  // Delete buttons are disabled during deletion. The undo button has
  // no such face, so it waits.
  const turns = useWriteTurn(
    !busy && !importRailBusy && deleteFetcher.state === "idle",
    () => isBusy() || importApply.state !== "idle" || deleteFetcher.state !== "idle",
  );
  // A send cut off before the verdict keeps the open editor and its text (D-248).
  const sendFailed = useSendFailed(saveData ?? actionData);
  // The Banner's Retry takes the turn its save's form would (D-449).
  const resendTurn = useResendTurn(turns, { retry, isBusy }, sendFailed !== null);
  // The form the save rail last sent from: its own press again while that
  // save is out is a repeat, the rail's to ignore. An editor opened again is
  // a form of its own.
  const sentFormRef = useRef<HTMLFormElement | null>(null);
  /**
   * A save-rail form takes its turn first: one that carries the document
   * version whenever any rail sends, any other while the save rail sends
   * another form's save. A write that waits is this same form submitted again
   * at its turn, so it leaves with the fields and the version the form holds
   * then; a form no longer on the page sends nothing, and neither does one
   * whose `stillMeant` says its row no longer holds what was pressed. A press
   * on the form the save rail is sending stays the rail's own to ignore.
   */
  const takeSaveTurn = (
    hand: string,
    event: FormEvent<HTMLFormElement>,
    carriesVersion: boolean,
    stillMeant: () => boolean = () => true,
  ): boolean => {
    const form = event.currentTarget;
    if (isBusy() ? sentFormRef.current === form : !carriesVersion) return true;
    const turn = turns.take(hand, () => {
      if (form.isConnected && stillMeant()) form.requestSubmit();
    });
    if (turn !== "now") event.preventDefault();
    return turn === "now";
  };
  /**
   * A save-rail form's press after its turn: what the rail sends, it
   * remembers it sent from, and so does the Banner's resend, which takes the
   * same turn. `onResend` is what the Banner's resend of this send keeps
   * again (the rail's own).
   */
  const sendSave = (
    hand: string,
    event: FormEvent<HTMLFormElement>,
    carriesVersion: boolean,
    { stillMeant, onResend }: { stillMeant?: () => boolean; onResend?: () => void } = {},
  ) => {
    if (!takeSaveTurn(hand, event, carriesVersion, stillMeant)) return false;
    const form = event.currentTarget;
    const sent = submitSave(event, { onResend });
    if (sent) {
      sentFormRef.current = form;
      resendTurn.sent({ hand, form, carriesVersion, stillMeant });
    }
    return sent;
  };
  // Each opening of an editor takes a number of its own — by a door, or by a
  // draft's Edit and apply answer; closing one gives none. A draft's
  // Edit and apply reads it at the press and again at its answer, and a save
  // remembers the opening it left from.
  const editorOpensRef = useRef(0);
  const [sendingScope, setSendingScope] = useState<CompanyScope | null>(null);
  const showEditor = useCallback((next: Exclude<OpenForm, null>) => {
    editorOpensRef.current += 1;
    // The editor a save is out from is no longer the open one: the new one is
    // pressable until it is pressed (README §8 inline progress).
    setSendingScope((scope) => (scope === "intro" || scope === "fact" ? null : scope));
    setOpenForm(next);
  }, []);
  const sentScope = useRef<CompanyScope | null>(null);
  // The opening the last save left from. Kept past its answer: a retry sends
  // that same save again.
  const sentOpeningRef = useRef<number | null>(null);
  /**
   * The editor the save left from is still the one open. Its answer speaks for
   * that editor alone: one closed, or another opened during the wait — on
   * another row, or the same form closed and opened again — keeps its text,
   * its focus and its scope's state.
   */
  const sentEditorStillOpen = useCallback(
    () => openFormRef.current !== null && editorOpensRef.current === sentOpeningRef.current,
    [],
  );
  /** The scope's save is in flight, or waiting its turn: the same face. */
  const scopeBusy = (scope: CompanyScope) =>
    sendingScope === scope || turns.waitingHand === `save:${scope}`;
  /**
   * The Banner's resend of a section's save is that same save again: its answer speaks for the
   * section once more, and the section
   * is saving again. An editor's resend after that editor closed, or after
   * another opened, keeps nothing: the answer is not the open form's (D-444).
   */
  const keepResent = (scope: CompanyScope) => () => {
    if ((scope === "intro" || scope === "fact") && !sentEditorStillOpen()) return;
    sentScope.current = scope;
    sends[scope].sent();
  };
  const submitScoped =
    (scope: CompanyScope) =>
    (event: FormEvent<HTMLFormElement>): boolean => {
      const sent = sendSave(`save:${scope}`, event, DOC_SCOPES.includes(scope), {
        onResend: keepResent(scope),
      });
      if (sent) {
        sentScope.current = scope;
        sentOpeningRef.current = editorOpensRef.current;
        setSendingScope(scope);
        sends[scope].sent();
      }
      return sent;
    };
  useEffect(() => {
    if (!busy) setSendingScope(null);
  }, [busy]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: saveData identity IS the trigger; `sends` is rebuilt per render.
  useEffect(() => {
    const scope = sentScope.current;
    if (saveData === undefined || scope === null) return;
    sentScope.current = null;
    if ((scope === "intro" || scope === "fact") && !sentEditorStillOpen()) return;
    sends[scope].settled("ok" in saveData);
  }, [saveData]);
  // Opening another editor over an unsaved one asks first (the candidate's
  // `confirmDiscard`); dismissing the prompt keeps the text. The editor's Cancel button closes
  // without a question and clears the scope.
  const leaveOpenEditor = (): boolean => {
    const current = scopeOfOpenForm(openForm);
    return current === null || dirtyState === null || dirtyState.confirmDiscard(current);
  };
  // The editor left behind takes its waiting save with it, and the Banner's
  // waiting resend of its save as well.
  const dropEditorTurns = (scope: CompanyScope) => {
    turns.drop(`save:${scope}`);
    resendTurn.drop(`save:${scope}`);
  };
  const openEditor = (next: Exclude<OpenForm, null>) => {
    if (!leaveOpenEditor()) return;
    const current = scopeOfOpenForm(openForm);
    if (current !== null) dropEditorTurns(current);
    showEditor(next);
  };
  const closeEditor = () => {
    const current = scopeOfOpenForm(openForm);
    if (current !== null) {
      dirtyState?.markSaved(current);
      dropEditorTurns(current);
    }
    setOpenForm(null);
    returnToEntryFormDoor(doorOfOpenForm(openForm, factKeysRef.current));
  };

  const review = importTray.review;
  // A draft's hand whose apply is waiting its turn closes the other hands as
  // a send in flight does.
  const importBusy = importRailBusy || turns.waitingHand?.startsWith("import:") === true;
  // Each conflict defaults to keeping the current value.
  const [conflictChoices, setConflictChoices] = useState<Record<string, "current" | "draft">>({});
  // Apply the import first, then open the matching form with fresh loader
  // data. `held` is who had the focus at the press: the person has the wait
  // to move on, and the form takes only a focus still there. `opens` is the
  // editors' count at the press: an editor a door opened since is the
  // person's, whichever place it holds.
  const pendingEditRef = useRef<null | {
    form: "intro" | "fact";
    held: Element | null;
    opens: number;
  }>(null);
  // A saved add leaves a blank field: each add the rail confirms makes the
  // field again. Only its own add — a write that waited its turn keeps what
  // was typed through the answer before it, whatever that answer did to the list.
  const [linkAdds, setLinkAdds] = useState(0);
  const [knownNameAdds, setKnownNameAdds] = useState(0);
  // Editing an imported link prefills the add form; saving consumes its draft.
  const [linkPrefill, setLinkPrefill] = useState<{
    url: string;
    sourceId: string;
    entryKey: string;
  } | null>(null);

  // The hand whose press the send in flight answers: it alone spins and keeps
  // the focus, the others are only closed (README §8 inline progress).
  const [pressedHand, setPressedHand] = useState<string | null>(null);
  const applyAnswer = importApply.data;
  const dismissAnswer = importDismiss.data;
  // Read again at each answer: a send cut off at once can be answered without
  // `importBusy` having changed in between, and the hand would spin for good.
  useEffect(() => {
    void applyAnswer;
    void dismissAnswer;
    if (!importRailBusy) setPressedHand(null);
  }, [importRailBusy, applyAnswer, dismissAnswer]);
  /**
   * Call as a send is accepted. A card that leaves with its answer is watched
   * from the pressed hand; Edit and apply names its own destination — the
   * form the answer opens — and is not.
   */
  const press = (hand: string, sent: boolean, leaves = true) => {
    if (!sent) return;
    setPressedHand(hand);
    if (leaves) watchAnswerPressed();
    else endPressedHandWatch();
  };
  const handFace = (hand: string) => ({
    busy: pressedHand === hand,
    disabled: importBusy || pressedHand === hand,
  });
  const pressedOn = (entryKey: string) => {
    for (const hand of ["apply", "edit", "dismiss"] as const) {
      if (pressedHand === `${hand}:${entryKey}`) return hand;
    }
    return undefined;
  };
  /** A section's card: a group named by its heading, and a frame a focus lands on. */
  const sectionFrame = (name: string) => ({
    role: "group",
    "aria-label": name,
    className: "outline-none",
    ...LIST_FRAME_PROPS,
  });
  /**
   * The box around a section's drafts, so the focus a left card owed lands
   * among the drafts still to answer rather than back at the section's top.
   */
  const draftsFrame = (testId: string) => ({
    ...sectionFrame(ti("review.panelTitle")),
    "data-testid": testId,
  });

  /**
   * Applies drafts from the pressed hand. The send reads the version the page
   * holds as it leaves, so an apply that waited its turn carries the one the
   * earlier write moved to; a draft that left the page meanwhile is not sent.
   */
  const submitApply = (
    hand: string,
    selections: CompanyImportSelection[],
    leaves = true,
    atSend?: () => void,
  ): void => {
    if (selections.length === 0 || importBusy) return;
    const send = () => {
      atSend?.();
      importApply.submit(
        {
          intent: "apply-import-entries",
          items: JSON.stringify(selections),
          expectedVersion: String(versionRef.current),
        },
        { method: "post" },
      );
    };
    const turn = turns.take(`import:${hand}`, () => {
      if (selections.every((selection) => draftKeysRef.current.has(selection.entryKey))) send();
      else {
        setPressedHand(null);
        endPressedHandWatch();
      }
    });
    if (turn === "refused") return;
    if (turn === "now") send();
    press(hand, true, leaves);
  };
  const submitDismiss = (items: Array<{ sourceId: string; entryKeys: string[] }>): boolean => {
    if (items.length === 0 || importBusy) return false;
    importDismiss.submit(
      { intent: "dismiss-import-entries", items: JSON.stringify(items) },
      { method: "post" },
    );
    return true;
  };
  const applyDraft = (entryKey: string) => submitApply(`apply:${entryKey}`, [{ entryKey }]);
  const dismissDraft = (draft: { sourceId: string; entryKey: string }) =>
    press(
      `dismiss:${draft.entryKey}`,
      submitDismiss([{ sourceId: draft.sourceId, entryKeys: [draft.entryKey] }]),
    );
  const editDraft = (entryKey: string, form: "intro" | "fact") => {
    // A write already waiting would refuse this one, so the discard question
    // is not asked for a press that sends nothing.
    if (importBusy || turns.waitingHand !== null || !leaveOpenEditor()) return;
    // Read at the press, handed to the answer's effect as the send leaves:
    // an apply waiting its turn has no answer of its own to open a form on.
    const pending = { form, held: document.activeElement, opens: editorOpensRef.current };
    submitApply(`edit:${entryKey}`, [{ entryKey }], false, () => {
      pendingEditRef.current = pending;
    });
  };

  // Where the focus of a Delete lands when no fact is left: the door that
  // adds one, or the fact label field of the add form open in the door's place.
  // One of the two is on the page at a time.
  const factAddLanding = useRef<HTMLElement>(null);
  const landOnFactAdd = useCallback((landing: HTMLElement | null) => {
    factAddLanding.current = landing;
  }, []);
  // What the delete rail is out on, from the press until its answer: the row
  // whose Delete was pressed — that hand spins and keeps the focus, and
  // discards a second press itself (`Button`) — or the toast's undo. No
  // row's hand takes a press meanwhile: a second send on this rail would
  // carry the version the first is moving, be refused by it, and drop the
  // reading of the first one's answer — the row it removed would stay on the
  // page.
  const [deleteOut, setDeleteOut] = useState<string | null>(null);
  // The same, read at a press: two rows pressed in one beat arrive before
  // the page has drawn the first press.
  const deleteOutRef = useRef<string | null>(null);
  // A delete that waited its turn is leaving through its own form.
  const waitedDeleteLeaves = useRef(false);
  const deleteAnswer = deleteFetcher.data;
  const deleteSending = deleteFetcher.state !== "idle";
  // Let go at each answer, as the import hands' face is: a send cut off at
  // once is answered without the rail having been seen busy. Read as the
  // page is drawn, not after: the rows' hands open in the same frame the
  // answer lands in. A write of this rail still waiting its turn keeps the
  // rail held until its own answer.
  const [deleteSeen, setDeleteSeen] = useState({ sending: deleteSending, answer: deleteAnswer });
  if (deleteSeen.sending !== deleteSending || deleteSeen.answer !== deleteAnswer) {
    setDeleteSeen({ sending: deleteSending, answer: deleteAnswer });
    const waits =
      turns.waitingHand === UNDO_HAND || turns.waitingHand?.startsWith("delete:") === true;
    if (!deleteSending && !waits) {
      deleteOutRef.current = null;
      setDeleteOut(null);
    }
  }
  const deleteRailHeld = deleteOut !== null || deleteSending;
  // A row's hand that holds the focus as the rail closes — the press was on
  // another row's, or on the toast's, and left the focus where it was —
  // stays unavailable without the native attribute, so the focus is not
  // dropped to `body`.
  const deleteHands = useRef(new Map<string, HTMLButtonElement>());
  const { kept: keptDelete, keep: keepDelete, release: releaseDelete } = useKeptHand<string>();
  /** Call as a write of the delete rail is taken, sent or waiting. */
  const holdDeleteRail = useRef<(out: string | null) => void>(() => {});
  holdDeleteRail.current = (out) => {
    deleteOutRef.current = out;
    setDeleteOut(out);
    if (out === null) return;
    for (const [row, hand] of deleteHands.current) {
      if (row !== out && hand === document.activeElement) keepDelete(row, hand);
    }
  };
  /**
   * A row's Delete takes its turn too. Rows are addressed by position, so a
   * delete that waited leaves only while its row still holds the fact it was
   * pressed on. The row is held from here until the answer, and a press on
   * another row meanwhile is not taken; a delete that waited comes back
   * through its form's own submit, which no hand discards.
   */
  const takeDeleteTurn = (
    event: FormEvent<HTMLFormElement>,
    fact: CompanyFact,
    index: number,
    row: string,
  ) => {
    if (waitedDeleteLeaves.current) return;
    if (deleteOutRef.current !== null) {
      event.preventDefault();
      return;
    }
    const form = event.currentTarget;
    const turn = turns.take(`delete:${index}`, () => {
      const now = factsRef.current[index];
      if (form.isConnected && now?.label === fact.label && now.value === fact.value) {
        waitedDeleteLeaves.current = true;
        try {
          form.requestSubmit();
        } finally {
          waitedDeleteLeaves.current = false;
        }
      } else holdDeleteRail.current(null);
    });
    if (turn !== "now") event.preventDefault();
    if (turn === "refused") return;
    holdDeleteRail.current(row);
  };

  // Revalidation finishes before the fetcher settles, so edit forms open against
  // fresh loader data and an appended fact is at the tail.
  useEffect(() => {
    if (importApply.state !== "idle" || importApply.data === undefined) return;
    const pending = pendingEditRef.current;
    if (pending === null) return;
    pendingEditRef.current = null;
    if (!("ok" in importApply.data)) return;
    let next: "intro" | OpenFact = "intro";
    if (pending.form === "fact") {
      const last = facts.length - 1;
      const fact = factKeysRef.current[last];
      const label = facts[last]?.label;
      if (fact === undefined || label === undefined) return;
      next = { fact, label };
    }
    // An editor already open on the same place stays as it is: no form appears.
    const open = openFormRef.current;
    if (placeOfOpenForm(open) === placeOfOpenForm(next)) return;
    // An editor on another place that the person is writing in stays too —
    // one a door opened during the wait, or one holding unsaved text. The
    // draft is applied all the same, and its form does not open: an answer
    // never takes away what a person is typing, and asks nothing mid-word.
    const openScope = scopeOfOpenForm(open);
    if (
      openScope !== null &&
      (editorOpensRef.current !== pending.opens ||
        (dirtyState !== null && dirtyState.peek(openScope) !== "saved"))
    )
      return;
    entryFormOpensOnAnswer(pending.held);
    showEditor(next);
  }, [importApply.state, importApply.data, facts, dirtyState, showEditor]);

  // Close only the form that saved successfully, and only the opening it was
  // sent from; errors and unrelated saves leave the active editor untouched.
  // The rail's response identity is the trigger — the no-JS post
  // reloads the page, so it needs no effect.
  useEffect(() => {
    if (saveData === undefined || !("ok" in saveData)) return;
    if (saveData.intent === "add-link") {
      setLinkPrefill(null);
      setLinkAdds((count) => count + 1);
    }
    // "already" and "official" add no row: what was typed stays in the field.
    if (saveData.intent === "add-known-name" && (saveData.outcome ?? "added") === "added")
      setKnownNameAdds((count) => count + 1);
    if (!sentEditorStillOpen()) return;
    // The saved editor gives the focus back to its door.
    if (isSavedForm(saveData, openFormRef.current))
      returnToEntryFormDoor(doorOfOpenForm(openFormRef.current, factKeysRef.current));
    setOpenForm((current) => {
      if (isSavedForm(saveData, current)) return null;
      return current;
    });
  }, [saveData, sentEditorStillOpen]);

  // The undo is offered once the deletion is in; an editor open on another
  // fact stays open (its row is held by its mark).
  useEffect(() => {
    const result = deleteFetcher.data;
    if (result === undefined || handledToastRef.current === result) return;
    handledToastRef.current = result;
    if (!("ok" in result)) return;
    if (
      result.intent === "delete-fact" &&
      result.deleted !== undefined &&
      result.index !== undefined
    ) {
      const { deleted, index } = result;
      toast({
        title: t("facts.deletedToast", { label: deleted.label }),
        variant: "success",
        durationMs: UNDO_TOAST_MS,
        action: {
          label: t("common:action.undo"),
          onClick: () => {
            const send = () =>
              deleteFetcher.submit(restoreFactFields(deleted, index, versionRef.current), {
                method: "post",
              });
            // The toast is gone with the press, so an undo the turn refuses
            // (another write already waits) leaves at once, as it always did.
            if (turns.take(UNDO_HAND, send) !== "waits") send();
            // A row already out keeps its spinning hand.
            holdDeleteRail.current(deleteOutRef.current ?? UNDO_HAND);
          },
        },
      });
    }
  }, [deleteFetcher, t, turns]);

  // The rail's response outranks actionData in both directions: a later rail
  // save clears a banner left by an earlier no-JS post, and its own typed
  // refusal reports into the same section banners.
  const resultSource = saveData ?? actionData;
  const errorData =
    resultSource !== undefined && "error" in resultSource ? resultSource : undefined;
  const nameError = sectionErrorOf(errorData, ["rename"]);
  const introError = sectionErrorOf(errorData, ["save-intro"]);
  const factsError =
    sectionErrorOf(errorData, ["add-fact", "update-fact", "restore-fact"]) ??
    (deleteFetcher.data !== undefined && "error" in deleteFetcher.data
      ? deleteFetcher.data.error
      : null);
  // The URL's own refusal (an empty or non-https value) goes under the field
  // (D-216, the candidate's row's shape, D-161); the rest of the section's
  // refusals keep the Banner.
  const linkUrlRefusal =
    errorData !== undefined &&
    "intent" in errorData &&
    errorData.intent === "add-link" &&
    "field" in errorData
      ? errorData.error
      : null;
  const [linkUrlError, setLinkUrlError] = useFieldRefusal(linkUrlRefusal, resultSource);
  const linkUrlRef = useRef<HTMLInputElement>(null);
  const linkUrlErrorId = useId();
  const linksError =
    linkUrlRefusal !== null ? null : sectionErrorOf(errorData, ["add-link", "delete-link"]);
  const knownNamesError = sectionErrorOf(errorData, ["add-known-name", "remove-known-name"]);
  const importOpError =
    importApply.data !== undefined && "error" in importApply.data ? importApply.data.error : null;

  useOnboardingStep(firstRun ? "company" : null);
  const advance = useOnboardingLink("company", "next", () => {
    if (
      isBusy() ||
      importRailBusy ||
      turns.waitingHand !== null ||
      deleteSending ||
      sendFailed !== null ||
      [resultSource, deleteFetcher.data, importApply.data].some(
        (result) => result !== undefined && !("ok" in result),
      )
    )
      return null;
    return version;
  });
  const nameEditable = !profileExists && isAdmin;

  const introDraft = review?.news.find((entry) => entry.kind === "intro");
  const factDrafts = review?.news.filter((entry) => entry.kind === "fact") ?? [];
  const linkDrafts = review?.news.filter((entry) => entry.kind === "link") ?? [];
  const factConflicts = review?.conflicts ?? [];

  const sourceLine = (label: string) => t("facts.sourceLine", { source: label });

  return (
    <>
      <main className="mx-auto w-full max-w-shell flex-1 p-6">
        {/* The document column takes every pixel the 380px rail leaves. */}
        <div className="mx-auto w-full max-w-shell">
          <PageHeader title={t("page.title")} />

          {/* Render completion counts from the review summary as the single source. */}
          {review !== null ? (
            <Banner
              variant="success"
              role="status"
              className="mt-6"
              data-testid="company-import-banner"
            >
              {t("import.banner", {
                drafts: String(review.summary.drafts),
                conflictsPart:
                  review.summary.conflicts > 0
                    ? t("import.bannerConflicts", { conflicts: String(review.summary.conflicts) })
                    : "",
              })}
            </Banner>
          ) : null}
          {importOpError !== null ? (
            <Banner variant="error" className="mt-3" data-testid="company-import-op-error">
              {importOpError}
            </Banner>
          ) : null}
          {sendFailed !== null ? (
            <SendFailedBanner
              className="mt-3"
              retry={
                sendFailed === "own"
                  ? { send: resendTurn.resend, busy: resendTurn.busy(busy) }
                  : undefined
              }
            />
          ) : null}

          <div
            className="mt-4 grid grid-cols-1 items-start gap-x-5 gap-y-0 min-[1000px]:grid-cols-(--company-workspace-cols)"
            style={{ "--company-workspace-cols": "minmax(0,1fr) 380px" } as CSSProperties}
          >
            {/* Keep the rail before content in DOM order, then move it right on wide layouts. */}
            <aside
              ref={pageRailHeight}
              data-testid="company-import-rail-slot"
              className="min-w-0 empty:hidden min-[1000px]:order-last min-[1000px]:page-rail"
            >
              <ImportRail
                sources={importTray.sources}
                hasPending={importTray.hasPending}
                storageConfigured={importTray.storageConfigured}
                action="/company"
                acceptJson={false}
                allowPaste
                allowRetry
                dropzoneHint={t("import.dropzoneHint")}
                urlPlaceholder={t("import.urlPlaceholder")}
                progress={ti("progressFields")}
              />
            </aside>

            <section className="min-w-0 space-y-3">
              <Card padding="md" aria-label={t("name.heading")} data-testid="company-name-section">
                <CardTitle>{t("name.heading")}</CardTitle>
                {nameError !== null ? (
                  <Banner variant="error" className="mt-3" data-testid="company-name-error">
                    {nameError}
                  </Banner>
                ) : null}
                {nameEditable ? (
                  <Form
                    method="post"
                    className="mt-4"
                    data-profile-dirty-scope="name"
                    onSubmit={submitScoped("name")}
                  >
                    <input type="hidden" name="intent" value="rename" />
                    <OrgNameField
                      label={t("name.label")}
                      required
                      defaultValue={orgName}
                      data-testid="company-name"
                      action={
                        <Button
                          type="submit"
                          variant="solid"
                          size="control"
                          busy={scopeBusy("name")}
                          disabled={scopeBusy("name")}
                          data-testid="company-name-submit"
                        >
                          {t("form.save")}
                        </Button>
                      }
                    />
                  </Form>
                ) : (
                  <p className="m-0 mt-3 text-body text-fg">
                    <strong data-testid="company-name">{orgName}</strong>{" "}
                    <Link
                      to="/org/profile"
                      // Its own quiet face stays; only the coarse hit box joins (D-212).
                      className="coarse-hit-target ml-2 inline-flex items-center text-fg-muted text-sub underline"
                    >
                      {t("name.changeAtOrg")}
                    </Link>
                  </p>
                )}
              </Card>

              <Card
                padding="md"
                {...sectionFrame(t("intro.heading"))}
                data-testid="company-intro-section"
              >
                {/* Derive section status from existing loader data, without
                introducing a second client-side status model. */}
                <div className={SECTION_HEAD_CLASSES}>
                  <CardTitle>{t("intro.heading")}</CardTitle>
                  <SectionStatusChip
                    hasDraft={introDraft !== undefined}
                    confirmed={intro !== null}
                    editingScopes={INTRO_SCOPES}
                    testId="company-intro"
                  />
                </div>
                {introError !== null ? (
                  <Banner variant="error" className="mt-3" data-testid="company-intro-error">
                    {introError}
                  </Banner>
                ) : null}
                {openForm === "intro" ? (
                  <IntroForm
                    initial={intro ?? ""}
                    version={version}
                    busy={scopeBusy("intro")}
                    onClose={closeEditor}
                    onSubmit={submitScoped("intro")}
                  />
                ) : (
                  <>
                    {intro !== null ? (
                      <div className="mt-4" data-testid="company-intro-body">
                        <Markdown text={intro} />
                      </div>
                    ) : null}
                    {introDraft !== undefined ? (
                      <div
                        className={cn("mt-4", DRAFT_CARD_CLASSES)}
                        data-testid="company-intro-draft"
                      >
                        <Markdown text={introDraft.text} />
                        <DraftSourceLine text={sourceLine(introDraft.sourceLabel)} />
                        <DraftActs
                          entryKey={introDraft.entryKey}
                          busy={importBusy}
                          pressed={pressedOn(introDraft.entryKey)}
                          onApply={() => applyDraft(introDraft.entryKey)}
                          onEdit={() => editDraft(introDraft.entryKey, "intro")}
                          onDismiss={() => dismissDraft(introDraft)}
                        />
                      </div>
                    ) : null}
                    <div className="mt-4">
                      <Button
                        type="button"
                        onClick={() => openEditor("intro")}
                        data-testid="company-intro-edit"
                      >
                        {intro !== null ? t("form.edit") : t("form.writeByHand")}
                      </Button>
                    </div>
                  </>
                )}
              </Card>

              <Card
                padding="md"
                {...sectionFrame(t("facts.heading"))}
                data-testid="company-facts-section"
              >
                {/* A field conflict is still unresolved draft work for section status. */}
                <div className={SECTION_HEAD_CLASSES}>
                  <CardTitle>{t("facts.heading")}</CardTitle>
                  <SectionStatusChip
                    hasDraft={factDrafts.length > 0 || factConflicts.length > 0}
                    confirmed={facts.length > 0}
                    editingScopes={FACT_SCOPES}
                    testId="company-facts"
                  />
                </div>
                {factsError !== null ? (
                  <Banner variant="error" className="mt-3" data-testid="company-facts-error">
                    {factsError}
                  </Banner>
                ) : null}
                {/* One framed box per fact (D-159): the label/value row above,
                the framed verbs below; an open editor replaces both inside the
                same frame. */}
                {factRows.length > 0 ? (
                  <div className="mt-3 flex flex-col gap-3.5">
                    {factRows.map(({ key, label, index, fact }) => (
                      // The row is the seat a deleted neighbour's focus lands on
                      // (the chip's part, D-422): a named group, no control, no ring.
                      <EntryBox
                        key={key}
                        data-testid="company-fact-row"
                        role="group"
                        aria-label={label}
                        {...CHIP_SEAT_PROPS}
                        className={CHIP_SEAT_CLASS}
                      >
                        {fact === undefined || openFact?.fact === key ? (
                          <FactForm
                            intent="update-fact"
                            index={index}
                            initial={fact}
                            version={version}
                            busy={scopeBusy("fact")}
                            onClose={closeEditor}
                            onSubmit={submitScoped("fact")}
                          />
                        ) : (
                          <>
                            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                              <span className="w-28 shrink-0 text-fg-muted text-sub">
                                {fact.label}
                              </span>
                              <span className="min-w-0 flex-1 text-body text-fg">{fact.value}</span>
                            </div>
                            <EntryVerbs>
                              <Button
                                type="button"
                                size="sm"
                                onClick={() => openEditor({ fact: key, label })}
                                data-testid="company-fact-edit"
                              >
                                {t("form.edit")}
                              </Button>
                              <deleteFetcher.Form
                                method="post"
                                className="inline"
                                onSubmit={(event) => takeDeleteTurn(event, fact, index, key)}
                              >
                                <input type="hidden" name="intent" value="delete-fact" />
                                <input type="hidden" name="index" value={index} />
                                <input type="hidden" name="expectedVersion" value={version} />
                                <Button
                                  type="submit"
                                  size="sm"
                                  ref={(hand) => {
                                    if (hand === null) deleteHands.current.delete(key);
                                    else deleteHands.current.set(key, hand);
                                  }}
                                  busy={deleteOut === key}
                                  disabled={deleteRailHeld}
                                  keepsFocus={keptDelete === key}
                                  onBlur={(event) => releaseDelete(key, event.currentTarget)}
                                  // In the capture: the waiting hand discards its own
                                  // clicks, and a press on it is still the press whose
                                  // row is about to leave.
                                  onClickCapture={(event) =>
                                    watchChipRemovePressed(event, factAddLanding)
                                  }
                                  data-testid="company-fact-delete"
                                >
                                  {t("form.delete")}
                                </Button>
                              </deleteFetcher.Form>
                            </EntryVerbs>
                          </>
                        )}
                      </EntryBox>
                    ))}
                  </div>
                ) : null}

                {factConflicts.length + factDrafts.length > 0 ? (
                  <div {...draftsFrame("company-fact-drafts")}>
                    {/* Conflicts default to the current value and remain visually neutral. */}
                    {factConflicts.map((conflict) => {
                      const side = conflictChoices[conflict.entryKey] ?? "current";
                      return (
                        <div
                          key={conflict.entryKey}
                          className={cn("mt-3", DRAFT_CARD_CLASSES)}
                          data-testid="company-fact-conflict"
                        >
                          <p className="m-0 text-fg-muted text-sub">
                            {t("import.conflictHead", { label: conflict.label })}
                          </p>
                          <ConflictChoiceFieldset
                            name={`conflict-${conflict.entryKey}`}
                            legend={conflict.label}
                            currentValue={conflict.currentValue}
                            options={[
                              { value: conflict.draftValue, sourceLabel: conflict.sourceLabel },
                            ]}
                            side={side === "current" ? "current" : 0}
                            onChange={(next) =>
                              setConflictChoices((all) => ({
                                ...all,
                                [conflict.entryKey]: next === "current" ? "current" : "draft",
                              }))
                            }
                            testId={`company-conflict-${conflict.entryKey}`}
                          />
                          <div>
                            <Button
                              variant="solid"
                              size="sm"
                              {...handFace(`confirm:${conflict.entryKey}`)}
                              onClick={() =>
                                submitApply(`confirm:${conflict.entryKey}`, [
                                  { entryKey: conflict.entryKey, take: side },
                                ])
                              }
                              data-testid={`company-conflict-confirm-${conflict.entryKey}`}
                            >
                              {t("import.confirm")}
                            </Button>
                          </div>
                        </div>
                      );
                    })}

                    {/* Each draft fact retains its source and three explicit review actions. */}
                    {factDrafts.map((draft) => (
                      <div
                        key={draft.entryKey}
                        className={cn("mt-3", DRAFT_CARD_CLASSES)}
                        data-testid="company-fact-draft"
                      >
                        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                          <span className="w-28 shrink-0 text-fg-muted text-sub">
                            {draft.label}
                          </span>
                          <span className="min-w-0 flex-1 text-body text-fg">{draft.value}</span>
                        </div>
                        <DraftSourceLine text={sourceLine(draft.sourceLabel)} />
                        <DraftActs
                          entryKey={draft.entryKey}
                          busy={importBusy}
                          pressed={pressedOn(draft.entryKey)}
                          onApply={() => applyDraft(draft.entryKey)}
                          onEdit={() => editDraft(draft.entryKey, "fact")}
                          onDismiss={() => dismissDraft(draft)}
                        />
                      </div>
                    ))}
                    {factDrafts.length > 1 ? (
                      <div className="mt-3">
                        <Button
                          variant="outline"
                          size="sm"
                          {...handFace("apply-all")}
                          onClick={() =>
                            submitApply(
                              "apply-all",
                              factDrafts.map((draft) => ({ entryKey: draft.entryKey })),
                            )
                          }
                          data-testid="company-fact-apply-all"
                        >
                          {ti("review.sectionApplyAll", { section: t("facts.heading") })}
                        </Button>
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {/* The add form wears the same frame as an entry; the add
                button keeps the box rhythm (gap-3.5) below the last box. */}
                {openForm === "fact-new" ? (
                  <EntryBox className="mt-3.5">
                    <FactForm
                      intent="add-fact"
                      version={version}
                      busy={scopeBusy("fact")}
                      labelRef={landOnFactAdd}
                      onClose={closeEditor}
                      onSubmit={submitScoped("fact")}
                    />
                  </EntryBox>
                ) : (
                  <div className="mt-3.5">
                    <EntryAddButton
                      ref={landOnFactAdd}
                      type="button"
                      onClick={() => openEditor("fact-new")}
                      data-testid="company-fact-add"
                    >
                      {t("facts.add")}
                    </EntryAddButton>
                  </div>
                )}
              </Card>

              <Card
                padding="md"
                {...sectionFrame(t("links.heading"))}
                data-testid="company-links-section"
              >
                <div className={SECTION_HEAD_CLASSES}>
                  <CardTitle>{t("links.heading")}</CardTitle>
                  <SectionStatusChip
                    hasDraft={linkDrafts.length > 0}
                    confirmed={links.length > 0}
                    editingScopes={LINK_SCOPES}
                    testId="company-links"
                  />
                </div>
                {linksError !== null ? (
                  <Banner variant="error" className="mt-3" data-testid="company-links-error">
                    {linksError}
                  </Banner>
                ) : null}
                {links.length === 0 && linkDrafts.length === 0 ? (
                  <p className={EMPTY_LINE_CLASSES} data-testid="company-links-empty">
                    {t("links.empty")}
                  </p>
                ) : null}
                {links.length > 0 ? (
                  <div className="mt-3 flex flex-col gap-3.5">
                    {links.map((link: CompanyLink, index: number) => (
                      <div
                        // biome-ignore lint/suspicious/noArrayIndexKey: a read-only list rendered in the order the server sent it; a link carries no id.
                        key={index}
                        className={LINK_ROW_CLASSES}
                        data-testid="company-link-row"
                      >
                        {/* The face comes from the URL alone; the stored label stays out of the row. */}
                        <LinkRowBody info={parseLinkUrl(link.url)} rawUrl={link.url} />
                        <Form
                          method="post"
                          className="ml-auto"
                          onSubmit={(event) =>
                            // A row is its place in the list: the answer before
                            // it may have moved another link into it.
                            sendSave("save:link-delete", event, true, {
                              stillMeant: () => linksRef.current[index]?.url === link.url,
                            })
                          }
                        >
                          <input type="hidden" name="intent" value="delete-link" />
                          <input type="hidden" name="index" value={index} />
                          <input type="hidden" name="expectedVersion" value={version} />
                          <Button
                            type="submit"
                            variant="outline"
                            size="sm"
                            data-testid="company-link-delete"
                          >
                            {t("form.delete")}
                          </Button>
                        </Form>
                      </div>
                    ))}
                  </div>
                ) : null}

                {/* Editing a draft link prefills the add form; saving then consumes it. */}
                {linkDrafts.length > 0 ? (
                  <div {...draftsFrame("company-link-drafts")}>
                    {linkDrafts.map((draft) => (
                      <div
                        key={draft.entryKey}
                        className={cn("mt-3", DRAFT_CARD_CLASSES)}
                        data-testid="company-link-draft"
                      >
                        <div className="flex items-center gap-2">
                          <MonoBadge monogram={[...draft.label][0] ?? ""} />
                          <span className="min-w-0 font-semibold text-body text-fg">
                            {draft.label}
                          </span>
                          <span className="min-w-0 flex-1 truncate text-fg-faint text-sub">
                            {hostOf(draft.url)}
                          </span>
                        </div>
                        <DraftSourceLine text={sourceLine(draft.sourceLabel)} />
                        <DraftActs
                          entryKey={draft.entryKey}
                          busy={importBusy}
                          pressed={pressedOn(draft.entryKey)}
                          onApply={() => applyDraft(draft.entryKey)}
                          onEdit={() => {
                            dirtyState?.markDirty("link-add");
                            setLinkPrefill({
                              url: draft.url,
                              sourceId: draft.sourceId,
                              entryKey: draft.entryKey,
                            });
                          }}
                          onDismiss={() => dismissDraft(draft)}
                        />
                      </div>
                    ))}
                  </div>
                ) : null}

                {/* One URL field and one verb, the candidate's add row: the name is derived from the URL. */}
                <Form
                  method="post"
                  className="mt-4"
                  noValidate
                  data-profile-dirty-scope="link-add"
                  onSubmit={(event) => {
                    // The client's own check before the send (D-216): the
                    // browser's bubble never speaks; an empty or non-https
                    // value puts the action's sentence under the field.
                    const url = linkUrlRef.current?.value.trim() ?? "";
                    if (!isHttpsUrl(url)) {
                      event.preventDefault();
                      setLinkUrlError(t("links.errorHttps"));
                      linkUrlRef.current?.focus();
                      return;
                    }
                    submitScoped("link-add")(event);
                  }}
                >
                  <input type="hidden" name="intent" value="add-link" />
                  <input type="hidden" name="expectedVersion" value={version} />
                  {linkPrefill !== null ? (
                    <>
                      <input type="hidden" name="importSourceId" value={linkPrefill.sourceId} />
                      <input type="hidden" name="importEntryKey" value={linkPrefill.entryKey} />
                    </>
                  ) : null}
                  <div className="flex flex-wrap items-center gap-2">
                    {/* Remount on a prefill or a saved add so it leaves a blank field (the candidate's row clears its draft). */}
                    <Input
                      ref={linkUrlRef}
                      name="url"
                      key={`url-${linkPrefill?.entryKey ?? "blank"}-${linkAdds}`}
                      defaultValue={linkPrefill?.url}
                      type="url"
                      inputMode="url"
                      aria-label={t("links.urlField")}
                      aria-describedby={linkUrlError === null ? undefined : linkUrlErrorId}
                      invalid={linkUrlError !== null}
                      placeholder="https://…"
                      className="w-auto flex-1"
                      data-testid="company-link-url"
                      onChange={() => setLinkUrlError(null)}
                    />
                    <Button
                      type="submit"
                      variant="solid"
                      size="control"
                      busy={scopeBusy("link-add")}
                      disabled={scopeBusy("link-add")}
                      data-testid="company-link-add"
                    >
                      {t("links.add")}
                    </Button>
                  </div>
                  {/* The field's one role="alert", under the one row (D-161): the
                    candidate's links row's sentence, reached through aria-describedby. */}
                  {linkUrlError === null ? null : (
                    <p
                      id={linkUrlErrorId}
                      role="alert"
                      className="m-0 mt-1 text-error-text text-sub"
                      data-testid="company-link-url-error"
                    >
                      {linkUrlError}
                    </p>
                  )}
                </Form>
              </Card>

              {/* Known company names: the declaration list feeding every
                surface that matches company names lexically. Rows are the
                organization's own declarations — add and remove are row-level
                verbs on the same in-page rail as facts/links. */}
              <Card
                padding="md"
                aria-label={t("knownNames.heading")}
                data-testid="company-known-names-section"
              >
                <div className={SECTION_HEAD_CLASSES}>
                  <CardTitle>{t("knownNames.heading")}</CardTitle>
                  <SectionStatusChip
                    hasDraft={false}
                    confirmed={knownNames.length > 0}
                    editingScopes={KNOWN_NAME_SCOPES}
                    testId="company-known-names"
                  />
                </div>
                {knownNamesError !== null ? (
                  <Banner variant="error" className="mt-3" data-testid="company-known-names-error">
                    {knownNamesError}
                  </Banner>
                ) : null}
                {/* Zero names show nothing but the chip and the add row (D-161). */}
                {knownNames.length > 0 ? (
                  <div className="mt-3 flex flex-col gap-3.5">
                    {knownNames.map((row) => (
                      <div
                        key={row.id}
                        className={LINK_ROW_CLASSES}
                        data-testid="company-known-name-row"
                      >
                        <span className="min-w-0 text-body text-fg">{row.name}</span>
                        <Form
                          method="post"
                          className="ml-auto"
                          onSubmit={(event) => sendSave("save:known-name-delete", event, false)}
                        >
                          <input type="hidden" name="intent" value="remove-known-name" />
                          <input type="hidden" name="knownNameId" value={row.id} />
                          <Button
                            type="submit"
                            variant="outline"
                            size="sm"
                            data-testid="company-known-name-delete"
                          >
                            {t("form.delete")}
                          </Button>
                        </Form>
                      </div>
                    ))}
                  </div>
                ) : null}
                <Form
                  method="post"
                  className="mt-4"
                  data-profile-dirty-scope="known-name-add"
                  onSubmit={submitScoped("known-name-add")}
                >
                  <input type="hidden" name="intent" value="add-known-name" />
                  <div className="flex flex-wrap items-center gap-2">
                    {/* Remount on a saved add so it leaves a blank field. */}
                    <Input
                      name="name"
                      key={`known-name-${knownNameAdds}`}
                      aria-label={t("knownNames.nameField")}
                      className="w-auto flex-1"
                      data-testid="company-known-name-input"
                    />
                    <Button
                      type="submit"
                      variant="solid"
                      size="control"
                      busy={scopeBusy("known-name-add")}
                      disabled={scopeBusy("known-name-add")}
                      data-testid="company-known-name-add"
                    >
                      {t("knownNames.add")}
                    </Button>
                  </div>
                </Form>
              </Card>

              {/* The quiet entrance to the org-wide judgment defaults:
                a count and one line — the editor itself lives on its own page. */}
              <Card
                padding="md"
                aria-label={t("companyTell.title")}
                data-testid="company-defaults-section"
              >
                <CardTitle>{t("companyTell.title")}</CardTitle>
                <p className="m-0 mt-3 text-body text-fg" data-testid="company-defaults-count">
                  {loaderData.defaultsRowCount > 0
                    ? t("companyTell.entryCount", { n: loaderData.defaultsRowCount })
                    : t("companyTell.entryEmpty")}
                </p>
                <p className="m-0 mt-1 text-fg-muted text-sub">
                  <Link
                    to={withReturnTo("/company/tell", firstRunReturnTo)}
                    className={STANDALONE_LINK_CLASSES}
                    data-testid="company-defaults-link"
                  >
                    {t("companyTell.entryCta")}
                  </Link>
                </p>
              </Card>
            </section>
          </div>
        </div>
      </main>
      {firstRun ? (
        <PageFootBar data-testid="company-first-footer">
          <span className="text-fg-muted text-sub">{to("profileFooter.materialPresent")}</span>
          <ButtonLink
            onClick={advance}
            to={withReturnTo("/org/ready", firstRunReturnTo)}
            variant="solid"
            className="ml-auto"
            data-testid="company-first-next"
          >
            {to("profileFooter.next")}
          </ButtonLink>
        </PageFootBar>
      ) : null}
    </>
  );
}

// The staff settings modal opens over this route: a `?settings=`-only URL
// move (open/close/tab switch) re-runs no loader here.
export { shouldRevalidateIgnoringSettings as shouldRevalidate } from "../lib/settings-revalidate";

/** A send cut off before the server's verdict stays in the face (D-248). */
export async function clientAction({ serverAction }: Route.ClientActionArgs) {
  return guardTransport(serverAction);
}

/**
 * The 5-second re-read while a source is processing, cut off before the
 * server's answer, leaves the page and what is typed into it as they are
 * (D-295); every other failed read is thrown on as it came.
 */
export async function clientLoader({ request, serverLoader }: Route.ClientLoaderArgs) {
  return keepThroughTimedReread(["routes/company"], request, serverLoader);
}
