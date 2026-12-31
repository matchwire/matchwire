import {
  JobPostingRefusedError,
  setJobAssigneeOnly,
  getDb,
  JobStaffRefusedError,
  OccupationUnknownError,
  listJobPostingSelectors,
  saveJobPeople,
} from "@matchwire/db";
import {
  JOB_POSTING_VERSION,
  type JobPosting,
  jobPostingSchema,
  jobPostingWriteSchema,
  type SaveJobPeopleInput,
  saveJobPeopleInputSchema,
  UUID_PATTERN,
} from "@matchwire/schema";
import { isStorageConfigured } from "@matchwire/storage";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { data, Form, redirect, useFetcher, useNavigate } from "react-router";
import {
  connectorSearchFailure,
  loadConnectorLanes,
  parseConnectorPickEntries,
  registerOrgImportErrorLabel,
  registerOrgImports,
  searchConnectorSourcesFromForm,
} from "../company-import.server";
import { loadCompanyDoc } from "../company.server";
import { ImportRail } from "../components/import-rail";
import { JobPostingEditor } from "../components/job-posting-editor";
import { Button } from "../components/ui/button";
import { Field } from "../components/ui/field";
import { PageHeader } from "../components/ui/page-header";
import { Select } from "../components/ui/select";
import { type ImportBody, ImportBodyRefusedError, withImportBody } from "../import-body.server";
import { getInstance } from "../i18n/i18next.server";
import { translateJobPostingIssues } from "../job-posting-issue-messages.server";
import {
  createPosting,
  duplicatePosting,
  beginPostingOperation,
  setPostingPublished,
  viewerOrganizationName,
} from "../jobs.server";
import { loadOrgMembers, requireFullStaff } from "../org.server";
import { peopleOptions } from "../people-options.server";
import { parseJsonObject } from "../profile-entries.server";
import { useSendFailed } from "../lib/use-send-failed";
import type { Route } from "./+types/job-new";
import { Banner } from "../components/ui/banner";
import { SendFailedBanner } from "../components/ui/send-failed-banner";
import { isTransportFailed, guardTransport } from "../lib/transport-failure";

/**
 * New jobs reuse the brief workspace from draft through publication. The creator
 * is the default owner, and organization name always comes from server-side
 * organization state rather than form input. An existing job can seed the new
 * one (posting + people + brief copied into an unpublished draft), landing on
 * the brief where the import rail adds the rest.
 */

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: loaderData?.metaTitle ?? "matchwire" }];
}

export async function loader({ request, context }: Route.LoaderArgs) {
  const session = await requireFullStaff(request, context);
  const { t } = getInstance(context);
  const orgContext = { organizationId: session.organizationId };
  const [members, organizationName, company, selectors, lanes] = await Promise.all([
    loadOrgMembers(orgContext),
    viewerOrganizationName(orgContext),
    loadCompanyDoc(orgContext),
    listJobPostingSelectors(getDb(), orgContext, { side: "staff", personId: session.personId }),
    loadConnectorLanes(orgContext),
  ]);
  const memberOptions = await peopleOptions(members);
  return {
    metaTitle: t("jobs:new.metaTitle"),
    organizationName,
    companyIntro: company.doc.intro,
    memberOptions,
    // Default ownership to the creator so the people set is never accidentally empty.
    creator: memberOptions.find((member) => member.personId === session.personId) ?? null,
    viewerPersonId: session.personId,
    // The import rail is always present and starts with no sources.
    storageConfigured: isStorageConfigured(),
    // Connector lanes (env-unset providers are already absent); the lane's
    // settings link is for every viewer — sources are managed from the
    // settings modal's connections tab by full staff.
    connectors: lanes,
    // Selector projection only (title + id) — the duplicate entry point.
    duplicateSources: selectors.map((selector) => ({
      jobId: selector.jobId,
      title: selector.title,
    })),
  };
}

function parsePeople(raw: FormDataEntryValue | null): SaveJobPeopleInput | null {
  const parsed = saveJobPeopleInputSchema.safeParse(parseJsonObject(raw));
  return parsed.success ? parsed.data : null;
}

/**
 * Create through the choke point, then save staff assignments. Drafts remain
 * invisible until publication (ADR-0082). The create-and-publish action
 * publishes in the same request. The hiring organization always comes from
 * the authenticated organization, never from form input.
 */
export async function action(args: Route.ActionArgs) {
  const session = await requireFullStaff(args.request, args.context);
  try {
    return await withImportBody(args.request, (body) => actionOn(args, session, body));
  } catch (error) {
    if (!(error instanceof ImportBodyRefusedError)) throw error;
    const { t } = getInstance(args.context);
    return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
  }
}

/** The action over a body already read: its text fields, and its files still in the temp area. */
async function actionOn(
  { request, context }: Route.ActionArgs,
  session: Awaited<ReturnType<typeof requireFullStaff>>,
  { form, files, filesBeyondBatch }: ImportBody,
) {
  const { t } = getInstance(context);
  const orgContext = { organizationId: session.organizationId };

  // The picker's search shares the jobs:manage gate; results are never persisted.
  if (String(form.get("_action") ?? "") === "connector-search") {
    const result = await searchConnectorSourcesFromForm(orgContext, session.personId, form);
    if (result === null) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    if (!result.ok) {
      const failure = connectorSearchFailure(t, result);
      return data({ error: failure.message }, { status: failure.status });
    }
    return { ok: true as const, results: result.results };
  }

  // Import registration needs a jobId, but invalid input must not leave an
  // orphan draft. Validate the registration first, then lazily create the
  // placeholder draft and let the import determine optional posting fields.
  if (String(form.get("_action") ?? "") === "register-imports") {
    const urls = form.getAll("url").map((value) => String(value));
    const pastes = form.getAll("paste").map((value) => String(value));
    const connectors = parseConnectorPickEntries(form.getAll("connector"));
    if (connectors === null) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    // Empty import registration must not create an orphan draft.
    const hasNoSource =
      urls.length === 0 &&
      files.length === 0 &&
      filesBeyondBatch === 0 &&
      pastes.length === 0 &&
      connectors.length === 0;
    if (hasNoSource) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    const organizationName = await viewerOrganizationName(orgContext);
    const placeholder = jobPostingSchema.parse({
      schemaVersion: JOB_POSTING_VERSION,
      title: t("jobs:new.importPlaceholderTitle"),
      description: t("jobs:new.importPlaceholderDescription"),
      hiringOrganization: { name: organizationName },
    });
    // Delay draft creation until import validation succeeds so invalid, oversized,
    // or rate-limited requests cannot leave an untitled orphan.
    let createdJobId: string | null = null;
    const result = await registerOrgImports(orgContext, session.personId, {
      jobId: async () => {
        const { jobId } = await createPosting(orgContext, placeholder, {
          source: "import",
          personId: session.personId,
          operation: beginPostingOperation(request, session),
        });
        createdJobId = jobId;
        try {
          // Imports bypass the form, so assign the creator explicitly to keep
          // the required owners list non-empty.
          await saveJobPeople(getDb(), orgContext, {
            jobId,
            people: { owners: [session.personId], interviewers: [] },
            actorPersonId: session.personId,
          });
        } catch (error) {
          if (!(error instanceof JobStaffRefusedError)) throw error;
          // The draft exists; the brief people section will surface assignment refusal on save.
        }
        return jobId;
      },
      urls,
      files,
      filesBeyondBatch,
      pastes,
      connectors,
    });
    if (!result.ok) {
      // Validation failure returns only a rail error and creates no draft.
      return data(
        { error: registerOrgImportErrorLabel(t, result) },
        { status: result.error === "rate_limited" ? 429 : 400 },
      );
    }
    if (createdJobId === null) {
      // Success requires the lazy job factory to have run.
      throw new Error("register-imports: registered without creating the draft");
    }
    return redirect(`/jobs/${createdJobId}/brief`);
  }

  // Duplicate an existing job into a fresh unpublished draft, then land on
  // its brief where the rail adds the rest of the material.
  if (String(form.get("_action") ?? "") === "duplicate-job") {
    const sourceJobId = String(form.get("sourceJobId") ?? "");
    if (!UUID_PATTERN.test(sourceJobId)) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    const duplicated = await duplicatePosting(orgContext, {
      sourceJobId,
      creatorPersonId: session.personId,
      operation: beginPostingOperation(request, session),
      copyTitle: (title) => t("jobs:new.duplicate.copyTitle", { title }),
    });
    if (duplicated === null) {
      // Invisible = missing; a cross-organization id gets the same refusal.
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    // The JS hand posts with the `_panel` marker and lands on
    // the brief itself, carrying the copied title for the brief's toast; the
    // plain form post keeps the redirect.
    if (form.get("_panel") === "1") {
      return { ok: true as const, jobId: duplicated.jobId, title: duplicated.title };
    }
    return redirect(`/jobs/${duplicated.jobId}/brief`);
  }

  const intent = form.get("intent");
  if (intent !== "create" && intent !== "create-publish") {
    return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
  }
  const rawPosting = form.get("posting");
  if (typeof rawPosting !== "string") {
    return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
  }
  let candidate: unknown;
  try {
    candidate = JSON.parse(rawPosting);
  } catch {
    return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
  }
  const operation = beginPostingOperation(request, session);
  const organizationName = await viewerOrganizationName(orgContext);
  const parsed = jobPostingWriteSchema.safeParse({
    ...(typeof candidate === "object" && candidate !== null ? candidate : {}),
    schemaVersion: JOB_POSTING_VERSION,
    hiringOrganization: { name: organizationName },
  });
  if (!parsed.success) {
    return data(
      {
        fieldErrors: translateJobPostingIssues(t, parsed.error.issues),
      },
      { status: 400 },
    );
  }

  // Default to the creator when no owner is selected, satisfying the choke
  // point's non-empty owner invariant.
  const people = parsePeople(form.get("people")) ?? {
    owners: [session.personId],
    interviewers: [],
  };

  let jobId: string;
  try {
    ({ jobId } = await createPosting(orgContext, parsed.data, {
      source: "ui",
      personId: session.personId,
      operation,
    }));
  } catch (error) {
    // An occupation number that names no row (the choke's row check): the
    // editor never sends one, so this is a hand-built submission.
    if (error instanceof OccupationUnknownError) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    throw error;
  }
  try {
    await saveJobPeople(getDb(), orgContext, { jobId, people, actorPersonId: session.personId });
  } catch (error) {
    // The draft exists; a people refusal must not strand it — land on the
    // brief, where the people section reports through its own save.
    if (error instanceof JobStaffRefusedError) {
      return redirect(`/jobs/${jobId}/brief`);
    }
    throw error;
  }

  // Staff-side confidentiality (ADR-0149): the creation form's toggle lands
  // through the ONE verb right after the people save. The editor enables it
  // only while the creator is among the draft's people, so a refusal here is
  // a race, not a path — the draft lands unflagged and the brief's toggle
  // reports through its own save.
  if (form.get("assigneeOnly") === "true") {
    try {
      await setJobAssigneeOnly(getDb(), orgContext, {
        jobId,
        assigneeOnly: true,
        actorPersonId: session.personId,
      });
    } catch (error) {
      if (!(error instanceof JobPostingRefusedError)) throw error;
      return redirect(`/jobs/${jobId}/brief`);
    }
  }

  if (intent === "create-publish") {
    const published = await setPostingPublished(orgContext, session.personId, {
      jobId,
      expectedVersion: 1,
      published: true,
      operation,
      actorPersonId: session.personId,
    });
    if ("ok" in published) {
      // Publication is the delegation: the job is live and the
      // agent's hands are on — nothing further to request.
      return redirect(`/jobs/${jobId}`);
    }
    // The statutory gate refused server-side (the client rail should have
    // disabled the button) — the draft exists; continue on its brief.
    return redirect(`/jobs/${jobId}/brief`);
  }

  return redirect(`/jobs/${jobId}/brief`);
}

/** A blank draft whose organization name was resolved on the server. */
function blankPosting(organizationName: string): JobPosting {
  return {
    schemaVersion: JOB_POSTING_VERSION,
    title: "",
    description: "",
    hiringOrganization: { name: organizationName },
  } as JobPosting;
}

export default function JobNewPage({ loaderData, actionData }: Route.ComponentProps) {
  const { t } = useTranslation("jobs");
  const { t: ti } = useTranslation("import");
  // The duplicate's source starts EMPTY (D-197): the hand is
  // disabled until a job is chosen, so the first job can never be copied by
  // a press alone. The JS submit rides a fetcher with the `_panel` marker and
  // lands on the new brief with the copied title in the location state — the
  // brief confirms draft creation and offers undo. The plain form
  // post (no JS) keeps `required` and the redirect.
  const [sourceJobId, setSourceJobId] = useState("");
  const duplicateFetcher = useFetcher<typeof action>();
  const navigate = useNavigate();
  const landedDuplicate = useRef<typeof duplicateFetcher.data>(undefined);
  useEffect(() => {
    const result = duplicateFetcher.data;
    if (
      duplicateFetcher.state !== "idle" ||
      result === undefined ||
      landedDuplicate.current === result ||
      !("ok" in result) ||
      !("jobId" in result)
    ) {
      return;
    }
    landedDuplicate.current = result;
    void navigate(`/jobs/${result.jobId}/brief`, {
      state: { duplicated: { title: result.title } },
    });
  }, [duplicateFetcher.state, duplicateFetcher.data, navigate]);
  // Shown only while the fetcher rests, so each refusal enters as a new alert
  // and is spoken even when its words repeat the last one (D-451, D-455).
  const duplicateError =
    duplicateFetcher.state === "idle" &&
    duplicateFetcher.data !== undefined &&
    "error" in duplicateFetcher.data
      ? duplicateFetcher.data.error
      : null;
  // A send cut off before the verdict (D-248): the duplicate keeps its chosen
  // source and its own button is the retry; the editor keeps every field.
  const duplicateSendFailed =
    duplicateFetcher.state === "idle" && isTransportFailed(duplicateFetcher.data);
  const sendFailed = useSendFailed(actionData, [duplicateFetcher.data]);
  // Keep the import rail in the same slot as brief and expand it by default
  // for a new posting, where importing is the primary starting action.
  const importRail = (
    <ImportRail
      sources={[]}
      hasPending={false}
      storageConfigured={loaderData.storageConfigured}
      action="/jobs/new"
      acceptJson={false}
      allowPaste
      connectors={loaderData.connectors}
      dropzoneHint={t("brief.import.dropzoneHint")}
      urlPlaceholder={t("brief.import.urlPlaceholder")}
      progress={ti("progressFields")}
      defaultExpanded
    />
  );
  return (
    <main className="mx-auto w-full max-w-shell p-6">
      {/* Workspace: same editor and layout as the brief workspace. */}
      <div className="mx-auto w-full max-w-shell space-y-6">
        <PageHeader
          breadcrumbs={[{ label: t("list.title"), href: "/jobs" }, { label: t("new.title") }]}
          title={t("new.title")}
          description={t("new.lead")}
        />
        {/* Start from an existing job: posting + people + brief copy into a new
          unpublished draft, then the brief workspace adds the rest. */}
        {loaderData.duplicateSources.length > 0 ? (
          <section
            aria-label={t("new.duplicate.title")}
            data-testid="duplicate-job"
            className="flex flex-col gap-2 rounded-card border border-border-soft bg-surface p-5 shadow-card"
          >
            <p className="m-0 font-normal text-fg-faint text-sub tracking-kicker">
              {t("new.duplicate.title")}
            </p>
            <p className="m-0 text-fg-muted text-sub">{t("new.duplicate.lead")}</p>
            <Form
              method="post"
              className="flex flex-wrap items-end gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                if (duplicateFetcher.state !== "idle") return;
                const formData = new FormData(event.currentTarget);
                formData.set("_panel", "1");
                void duplicateFetcher.submit(formData, { method: "post" });
              }}
            >
              <input type="hidden" name="_action" value="duplicate-job" />
              {duplicateSendFailed ? (
                <SendFailedBanner
                  failed={duplicateFetcher.data}
                  className="basis-full"
                  data-testid="duplicate-send-failed"
                />
              ) : null}
              <Field label={t("new.duplicate.sourceLabel")} className="min-w-0 grow sm:max-w-md">
                <Select
                  name="sourceJobId"
                  required
                  value={sourceJobId}
                  onChange={(event) => setSourceJobId(event.currentTarget.value)}
                  data-testid="duplicate-source"
                >
                  <option value="">{t("new.duplicate.sourcePlaceholder")}</option>
                  {loaderData.duplicateSources.map((source) => (
                    <option key={source.jobId} value={source.jobId}>
                      {source.title}
                    </option>
                  ))}
                </Select>
              </Field>
              <Button
                type="submit"
                variant="outline"
                size="control"
                disabled={sourceJobId === "" || duplicateFetcher.state !== "idle"}
                busy={duplicateFetcher.state !== "idle"}
                data-testid="duplicate-submit"
              >
                {t("new.duplicate.submit")}
              </Button>
              {duplicateError !== null ? (
                <Banner variant="error" className="basis-full" data-testid="duplicate-error">
                  {duplicateError}
                </Banner>
              ) : null}
            </Form>
          </section>
        ) : null}
        {sendFailed !== null ? <SendFailedBanner /> : null}
        <JobPostingEditor
          initialPosting={blankPosting(loaderData.organizationName)}
          version={null}
          result={actionData}
          jobId={null}
          published={false}
          initialPeople={{
            owners: loaderData.creator === null ? [] : [loaderData.creator],
            interviewers: [],
          }}
          viewerPersonId={loaderData.viewerPersonId}
          tellFilled={0}
          organizationName={loaderData.organizationName}
          companyIntro={loaderData.companyIntro}
          memberOptions={loaderData.memberOptions}
          importRail={importRail}
        />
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
