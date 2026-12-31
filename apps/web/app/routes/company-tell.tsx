import {
  ORG_BRIEF_DEFAULT_CATEGORIES,
  ORG_BRIEF_DEFAULT_ROW_TEXT_MAX,
  type OrgBriefDefaultCategory,
} from "@matchwire/schema";
import { type FormEvent, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { data, Form, useRouteLoaderData } from "react-router";
import {
  addOrgDefaultRow,
  deleteOrgDefaultRow,
  loadOrgDefaultsDoc,
  type OrgDefaultsMutationResult,
  updateOrgDefaultRow,
} from "../company-tell.server";
import { withReturnTo } from "../components/auth/entrance";
import {
  EditingChip,
  ProfileDirtyBoundary,
  useProfileDirtyState,
  useScopeSend,
} from "../components/profile-dirty-state";
import { entryFormFrame, returnToEntryFormDoor } from "../components/entry-form-door";
import { SECTION_HEAD_CLASSES } from "../components/profile-entry-section";
import { Banner } from "../components/ui/banner";
import { Button } from "../components/ui/button";
import { Card, CardTitle } from "../components/ui/card";
import { Field } from "../components/ui/field";
import { Textarea } from "../components/ui/input";
import { PageHeader } from "../components/ui/page-header";
import { getInstance } from "../i18n/i18next.server";
import type { loader as staffShellLoader } from "../layouts/staff-shell";
import { orgDefaultsLintRefusalMessage } from "../lib/brief-lint-copy";
import { useSendFailed } from "../lib/use-send-failed";
import { type SubmitSaveOptions, useInPageSave, useOwnSend } from "../lib/use-in-page-save";
import { requireFullStaff } from "../org.server";
import type { Route } from "./+types/company-tell";
import { SendFailedBanner } from "../components/ui/send-failed-banner";
import { type TransportFailed, guardTransport } from "../lib/transport-failure";
import { parseExpectedVersion } from "../lib/expected-version";

/**
 * Org-wide brief-defaults editor — the company twin of the job tell
 * form: the judgment principles every job brief inherits, one row per
 * principle across five closed categories. Rows are values, never switches:
 * a job overrides or suppresses a ROW, and nothing saved here reaches any
 * job until that job's own adopt (the semantics line at the top says exactly
 * that). Ids are server-minted; the ADR-0146 lexicon refuses with the same
 * stable template as the brief itself, naming the row's category and the
 * flagged expression. A row's edit and delete forms carry the version the
 * loader read as hidden `expectedVersion` (D-229): a stale tab's save is a
 * 409 in the page banner with zero writes. A row's edit also carries the text
 * it began on (D-432), because the version moves with every read of the page
 * and the typed text does not. The add form carries neither — an append
 * means the same under a stale read.
 */

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: loaderData?.metaTitle ?? "matchwire" }];
}

export async function loader({ request, context }: Route.LoaderArgs) {
  const session = await requireFullStaff(request, context);
  const { t } = getInstance(context);
  const state = await loadOrgDefaultsDoc({ organizationId: session.organizationId });
  return {
    metaTitle: t("company:companyTell.metaTitle"),
    version: state.version,
    rows: state.doc.rows,
  };
}

function isCategory(value: string): value is OrgBriefDefaultCategory {
  return (ORG_BRIEF_DEFAULT_CATEGORIES as readonly string[]).includes(value);
}

export async function action({ request, context }: Route.ActionArgs) {
  const session = await requireFullStaff(request, context);
  const { t } = getInstance(context);
  const ctx = { organizationId: session.organizationId };
  const form = await request.formData();
  const intent = String(form.get("intent") ?? "");
  const refuse = (error: string, status = 400) => data({ intent, error }, { status });
  const mapResult = (result: OrgDefaultsMutationResult) => {
    if (result.ok) return { ok: true as const, intent, behindCount: result.behindCount };
    if (result.error === "prohibited") {
      return refuse(orgDefaultsLintRefusalMessage(t, result.violations));
    }
    if (result.error === "conflict") return refuse(t("company:errors.tellConflict"), 409);
    if (result.error === "not_found") return refuse(t("company:errors.rowGone"));
    return refuse(t("company:errors.invalid"));
  };
  const textOf = (): string => String(form.get("text") ?? "");
  // The row verbs carry the version the page read; a missing or malformed
  // one is a bad submission (400), never a conflict. add-row reads none.
  const docVersion = () => parseExpectedVersion(form.get("expectedVersion"));
  const invalidSubmission = () => refuse(t("common:error.invalidSubmission"));

  if (intent === "add-row") {
    const category = String(form.get("category") ?? "");
    if (!isCategory(category)) return refuse(t("company:errors.invalid"));
    if (textOf().trim() === "") return refuse(t("company:companyTell.errorRequired"));
    const result = mapResult(
      await addOrgDefaultRow(ctx, session.personId, { category, text: textOf() }),
    );
    // The success carries its category so exactly the submitting add form clears.
    return "ok" in result ? { ...result, category } : result;
  }
  if (intent === "update-row") {
    const expectedVersion = docVersion();
    if (expectedVersion === null) return invalidSubmission();
    if (textOf().trim() === "") return refuse(t("company:companyTell.errorRequired"));
    // The text the edit began on; a page loaded before the form sent it has
    // none, and is judged by the version alone. It echoes a stored row (at most
    // ORG_BRIEF_DEFAULT_ROW_TEXT_MAX, each break posted back as CRLF), so twice
    // that bounds every honest value; a longer one is a bad submission (ADR-0153).
    const openedText = form.get("openedText");
    if (typeof openedText === "string" && openedText.length > OPENED_TEXT_MAX) {
      return invalidSubmission();
    }
    return mapResult(
      await updateOrgDefaultRow(ctx, session.personId, {
        rowId: String(form.get("rowId") ?? ""),
        text: textOf(),
        expectedVersion,
        openedText: typeof openedText === "string" ? openedText : undefined,
      }),
    );
  }
  if (intent === "delete-row") {
    const expectedVersion = docVersion();
    if (expectedVersion === null) return invalidSubmission();
    return mapResult(
      await deleteOrgDefaultRow(ctx, session.personId, {
        rowId: String(form.get("rowId") ?? ""),
        expectedVersion,
      }),
    );
  }
  return refuse(t("common:error.invalidSubmission"));
}

/** The longest honest `openedText`: a stored row with every break posted back as CRLF. */
const OPENED_TEXT_MAX = ORG_BRIEF_DEFAULT_ROW_TEXT_MAX * 2;

/** A posted break is CRLF and a row's text is stored trimmed: one reading for "the same text". */
const asTyped = (value: string): string => value.replace(/\r\n?/g, "\n").trim();

/** The action's response shapes — the page's one fetcher rail is typed on it. */
type SaveData =
  | { ok: true; intent: string; behindCount: number; category?: string }
  | { intent: string; error: string };

/**
 * One category's inline add form — controlled so a refusal keeps the input,
 * cleared when ITS OWN add succeeded (the action names the category back).
 * The rail's response identity is the trigger — the no-JS post
 * reloads the page, so it needs no effect.
 */
function AddRowForm({
  category,
  saveData,
  busy,
  onSubmit,
}: {
  category: OrgBriefDefaultCategory;
  saveData: SaveData | TransportFailed | undefined;
  /**
   * The page rail's in-flight state: every hand on the rail is disabled while
   * it runs, and this form's button wears the Spinner only for its own send.
   */
  busy: boolean;
  onSubmit: (event: FormEvent<HTMLFormElement>, options?: SubmitSaveOptions) => boolean;
}) {
  const { t } = useTranslation("company");
  const [text, setText] = useState("");
  const added = saveData !== undefined && "ok" in saveData && saveData.category === category;
  // The field's dirty scope: typing marks it through the boundary's
  // input listener; its own accepted add clears the field and the scope together,
  // a refusal keeps both.
  const scope = `company-tell-add-${category}`;
  const send = useScopeSend(scope);
  const { settled } = send;
  const { sending, markSent } = useOwnSend(busy);
  // biome-ignore lint/correctness/useExhaustiveDependencies: saveData identity IS the trigger (the job-tell guide stance).
  useEffect(() => {
    if (added) setText("");
    if (saveData !== undefined) settled(added);
  }, [saveData]);
  return (
    <Form
      method="post"
      className="mt-3 flex flex-col gap-2"
      data-profile-dirty-scope={scope}
      onSubmit={(event) => {
        // The Banner's resend of this add is this add again.
        if (!onSubmit(event, { onResend: send.sent })) return;
        markSent();
        send.sent();
      }}
    >
      <input type="hidden" name="intent" value="add-row" />
      <input type="hidden" name="category" value={category} />
      <Field label={t("companyTell.addLabel")}>
        <Textarea
          name="text"
          rows={2}
          className="max-w-none"
          value={text}
          onChange={(event) => setText(event.target.value)}
          placeholder={t(`companyTell.placeholder.${category}`)}
          data-testid={`company-tell-add-${category}`}
        />
      </Field>
      <div>
        <Button
          type="submit"
          variant="outline"
          size="sm"
          busy={sending}
          disabled={busy}
          data-testid={`company-tell-add-submit-${category}`}
        >
          {t("companyTell.addRow")}
        </Button>
      </div>
    </Form>
  );
}

/**
 * One saved row: quiet text with edit-in-place and delete. Both verbs ride
 * the page rail; a dispatched edit closes the editor (the refusal reaches
 * the page banner with the row back in its read state — the navigation-era
 * semantics), and the plain post remains the no-JS leg. Both forms carry
 * the loader's `version` as hidden `expectedVersion` (D-229): the router
 * revalidates loaders only after a 2xx/3xx action, so a refused tab keeps
 * the refused version until any other save of this tab lands; that save
 * revalidates, and every row form carries the moved version (a tab never
 * trips its own lock). The refused text stays in this row's state, so
 * Edit brings it back — still typed over the older read. So the edit also
 * carries `openedText`, the row's text when the edit began, and the server
 * refuses while the row reads otherwise (D-432). An edit begins when
 * Edit opens a row with no draft left: nothing typed, the draft cancelled,
 * or the draft once read back as the row (this tab's own save landed). It then
 * opens on the row's current text, never the first read's. While the rail
 * carries any send, the row's hands are disabled (D-253): the pressed delete
 * wears the Spinner, and a dispatched edit's Spinner sits on the Edit button the
 * closing editor gives back.
 */
function DefaultRow({
  row,
  version,
  busy,
  onSubmit,
}: {
  row: { id: string; category: string; text: string };
  /** The document version the loader read — the row verbs' `expectedVersion`. */
  version: number;
  /** The page rail's in-flight state. */
  busy: boolean;
  onSubmit: (event: FormEvent<HTMLFormElement>) => boolean;
}) {
  const { t } = useTranslation("company");
  const [editing, setEditing] = useState(false);
  const editSend = useOwnSend(busy);
  const deleteSend = useOwnSend(busy);
  const [text, setText] = useState(row.text);
  // The row's text when the edit in `text` began — a reread of the page does
  // not move it while a draft is left.
  const [openedText, setOpenedText] = useState(row.text);
  const begin = () => {
    setText(row.text);
    setOpenedText(row.text);
  };
  // Once the row reads as the draft (this tab's own save landed and the page
  // read it back), the draft is in step with the row: the edit now stands on
  // that text, so a later write elsewhere opens Edit on the newer one.
  useEffect(() => {
    if (asTyped(text) === asTyped(row.text)) setOpenedText(row.text);
  }, [text, row.text]);
  // The open editor's dirty scope: typing marks it through the
  // boundary's input listener; cancel and the dispatch (which closes the editor)
  // clear it — a closed editor holds no unsaved face.
  const dirtyState = useProfileDirtyState();
  const scope = `company-tell-row-${row.id}`;
  // Saved or cancelled, the closing editor gives the focus back to this row's
  // Edit — which, after a save, is the hand that spins and holds it.
  const close = () => {
    dirtyState?.markSaved(scope);
    setEditing(false);
    returnToEntryFormDoor([
      () =>
        document.querySelector<HTMLElement>(
          `[data-testid="company-tell-row-${row.id}"] [data-testid="company-tell-row-edit"]`,
        ),
    ]);
  };
  if (editing) {
    return (
      <Form
        ref={entryFormFrame}
        method="post"
        className="flex flex-col gap-2 py-2"
        data-profile-dirty-scope={scope}
        onSubmit={(event) => {
          if (!onSubmit(event)) return;
          editSend.markSent();
          close();
        }}
      >
        <input type="hidden" name="intent" value="update-row" />
        <input type="hidden" name="rowId" value={row.id} />
        <input type="hidden" name="expectedVersion" value={version} />
        <input type="hidden" name="openedText" value={openedText} />
        <Textarea
          name="text"
          rows={2}
          className="max-w-none"
          value={text}
          onChange={(event) => setText(event.target.value)}
          data-testid={`company-tell-edit-${row.id}`}
        />
        <div className="flex gap-1">
          <Button
            type="submit"
            variant="solid"
            size="sm"
            disabled={busy}
            data-testid="company-tell-edit-save"
          >
            {t("form.save")}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => {
              begin();
              close();
            }}
          >
            {t("form.cancel")}
          </Button>
        </div>
      </Form>
    );
  }
  return (
    <div
      className="flex flex-wrap items-baseline gap-x-3 gap-y-1 py-2"
      data-testid={`company-tell-row-${row.id}`}
    >
      <span className="min-w-0 flex-1 text-body text-fg">{row.text}</span>
      <span className="flex gap-1">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          busy={editSend.sending}
          disabled={busy}
          onClick={() => {
            if (asTyped(text) === asTyped(openedText)) begin();
            setEditing(true);
          }}
          data-testid="company-tell-row-edit"
        >
          {t("form.edit")}
        </Button>
        <Form
          method="post"
          className="inline"
          onSubmit={(event) => {
            if (onSubmit(event)) deleteSend.markSent();
          }}
        >
          <input type="hidden" name="intent" value="delete-row" />
          <input type="hidden" name="rowId" value={row.id} />
          <input type="hidden" name="expectedVersion" value={version} />
          <Button
            type="submit"
            variant="ghost"
            size="sm"
            busy={deleteSend.sending}
            disabled={busy}
            data-testid="company-tell-row-delete"
          >
            {t("form.delete")}
          </Button>
        </Form>
      </span>
    </div>
  );
}

/** The route is the dirty boundary; the face inside reads the registry. */
export default function CompanyTellPage(props: Route.ComponentProps) {
  return (
    <ProfileDirtyBoundary>
      <CompanyTellFace {...props} />
    </ProfileDirtyBoundary>
  );
}

function CompanyTellFace({ loaderData, actionData }: Route.ComponentProps) {
  const { t } = useTranslation("company");
  // One fetcher rail for the page's three verbs; its toast carries the behind-count forecast.
  const {
    data: saveData,
    submitSave,
    busy,
    retry,
  } = useInPageSave<SaveData | TransportFailed>((saved) =>
    "ok" in saved
      ? {
          title:
            saved.behindCount > 0
              ? t("companyTell.savedBehind", { n: saved.behindCount })
              : t("companyTell.savedClean"),
          dedupeKey: "company-tell-saved",
        }
      : null,
  );
  // The rail's response outranks actionData in both directions: a later rail
  // save clears a banner left by an earlier no-JS post.
  const resultSource = saveData ?? actionData;
  const error = resultSource !== undefined && "error" in resultSource ? resultSource.error : null;
  // A send cut off before the verdict keeps every row's draft (D-248).
  const sendFailed = useSendFailed(resultSource);
  // An admin's first-run detour from the company step: the way back
  // carries the destination the gate brought, so the walk never drops it. The
  // shell reads it only while onboarding is incomplete.
  const shellData = useRouteLoaderData<typeof staffShellLoader>("layouts/staff-shell");
  const companyHref = withReturnTo("/company", shellData?.onboardingReturnTo ?? null);
  return (
    <main className="mx-auto w-full max-w-shell p-6">
      <div className="mx-auto w-full max-w-shell">
        <PageHeader
          breadcrumbs={[
            { label: t("page.title"), href: companyHref },
            { label: t("companyTell.title") },
          ]}
          title={t("companyTell.title")}
          description={t("companyTell.lead")}
        />
        {/* The one-column form keeps the reading width (720) inside the shared
          canvas, left-aligned like the job tell tab's writing column. */}
        <div className="max-w-form">
          {error !== null ? (
            <Banner variant="error" className="mb-4" data-testid="company-tell-error">
              {error}
            </Banner>
          ) : null}
          {sendFailed !== null ? (
            <SendFailedBanner
              className="mb-4"
              retry={sendFailed === "own" ? { send: retry, busy } : undefined}
            />
          ) : null}
          <div className="flex flex-col gap-3">
            {ORG_BRIEF_DEFAULT_CATEGORIES.map((category) => {
              const rows = loaderData.rows.filter((row) => row.category === category);
              return (
                <Card
                  padding="md"
                  key={category}
                  aria-label={t(`companyTell.category.${category}`)}
                  data-testid={`company-tell-section-${category}`}
                >
                  {/* The category's editing indicator beside its title (D-222):
                    an open row editor or a typed add field in this category. */}
                  <div className={SECTION_HEAD_CLASSES}>
                    <CardTitle>{t(`companyTell.category.${category}`)}</CardTitle>
                    <EditingChip
                      scopes={[
                        `company-tell-add-${category}`,
                        ...rows.map((row) => `company-tell-row-${row.id}`),
                      ]}
                      testId={`company-tell-editing-${category}`}
                    />
                  </div>
                  {rows.length === 0 ? (
                    <p className="m-0 mt-3 text-fg-muted text-sub">{t("companyTell.empty")}</p>
                  ) : (
                    <div className="mt-3 flex flex-col divide-y divide-border">
                      {rows.map((row) => (
                        <DefaultRow
                          key={row.id}
                          row={row}
                          version={loaderData.version}
                          busy={busy}
                          onSubmit={submitSave}
                        />
                      ))}
                    </div>
                  )}
                  <AddRowForm
                    category={category}
                    saveData={saveData}
                    busy={busy}
                    onSubmit={submitSave}
                  />
                </Card>
              );
            })}
          </div>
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
