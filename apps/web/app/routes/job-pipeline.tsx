import type { ShouldRevalidateFunction } from "react-router";
import { loadPipelineMaterialStatuses } from "../candidates.server";
import {
  ACTIVE_PIPELINE_STATES,
  ENDED_PAGE_PARAM,
  JobPipelineSection,
} from "../components/job-pipeline-section";
import { JobTabsHead } from "../components/job-tabs-head";
import { ListDetailPanel } from "../components/list-detail-panel";
import { getInstance } from "../i18n/i18next.server";
import { loadMutualBand } from "../intent.server";
import { loadJobPosting } from "../jobs.server";
import { shouldRevalidateIgnoringSelection } from "../lib/selection-revalidate";
import { isSettingsOnlyChange } from "../lib/settings-revalidate";
import { requireFullStaff } from "../org.server";
import {
  ENDED_PIPELINE_PAGE_SIZE,
  loadEndedPipeline,
  loadPipelineBoard,
  loadPipelineReadings,
} from "../pipeline.server";
import type { Route } from "./+types/job-pipeline";
import { missingJobRedirect } from "../jobs-notice.server";

/**
 * Include every active candidacy in its stage. Keep ended records available separately so
 * a long pipeline cannot hide active items.
 */

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: loaderData?.metaTitle ?? "matchwire" }];
}

/**
 * `?panel=` open/walk/close and `?settings=`-only moves (the staff settings
 * modal over this tab) are overlay state and re-run no loader; `?endedPage=`
 * and every other search change keeps the default.
 */
export const shouldRevalidate: ShouldRevalidateFunction = (args) => {
  const isSettingsOnlyMove =
    args.formMethod === undefined &&
    args.currentUrl.href !== args.nextUrl.href &&
    isSettingsOnlyChange(args.currentUrl, args.nextUrl);
  if (isSettingsOnlyMove) {
    return false;
  }
  return shouldRevalidateIgnoringSelection(args);
};

export async function loader({ request, params, context }: Route.LoaderArgs) {
  const session = await requireFullStaff(request, context);
  const { t } = getInstance(context);
  const orgContext = { organizationId: session.organizationId };
  const record = await loadJobPosting(orgContext, session.personId, params.jobId);
  if (record === null) {
    // Missing and cross-organization are indistinguishable: back to the list,
    // which says once that the job was not found.
    throw missingJobRedirect();
  }
  const endedPageParam = new URL(request.url).searchParams.get(ENDED_PAGE_PARAM);
  const [board, mutualBand, endedPage] = await Promise.all([
    loadPipelineBoard(orgContext, session.personId, params.jobId),
    loadMutualBand(orgContext, session.personId, params.jobId),
    loadEndedPipeline(orgContext, params.jobId, endedPageParam),
  ]);
  const entries = board?.entries ?? [];
  const pipelinePersonIds = [
    ...new Set(
      entries
        .filter((entry) => ACTIVE_PIPELINE_STATES.includes(entry.state))
        .map((entry) => entry.personId),
    ),
  ];
  const pipelineMaterialStatuses =
    pipelinePersonIds.length > 0
      ? await loadPipelineMaterialStatuses(orgContext, {
          jobId: params.jobId,
          personIds: pipelinePersonIds,
        })
      : {};
  // The reading lines cover the ACTIVE stage rows and the ended
  // view's current page. Include past passes when showing decisions.
  const activeEntries = entries.filter((entry) => ACTIVE_PIPELINE_STATES.includes(entry.state));
  const readings = await loadPipelineReadings(orgContext, {
    jobId: params.jobId,
    candidacyIds: [
      ...activeEntries.map((entry) => entry.candidacyId),
      ...endedPage.entries.map((entry) => entry.candidacyId),
    ],
    personIds: [
      ...new Set([
        ...activeEntries.map((entry) => entry.personId),
        ...endedPage.entries.map((entry) => entry.personId),
      ]),
    ],
  });
  return {
    metaTitle: t("jobs:pipelineTab.metaTitle"),
    title: record.posting.title,
    published: record.publishedAt !== null,
    requisitionState: board?.summary.requisitionState ?? ("open" as const),
    hasConvertedHire: (board?.summary.counts.converted ?? 0) > 0,
    entries,
    mutualBand,
    pipelineMaterialStatuses,
    readings,
    // The lens's heading and range line read the page read's own total.
    ended: {
      entries: endedPage.entries,
      total: endedPage.total,
      page: endedPage.page,
      pageSize: ENDED_PIPELINE_PAGE_SIZE,
    },
  };
}

export default function JobPipelinePage({ loaderData, params }: Route.ComponentProps) {
  const basePath = `/jobs/${params.jobId}/pipeline`;
  // The tab's panel walk order (D-235): every door the mutual
  // band draws. Both arms carry a personId and door into the person's room
  // (ADR-0143), so an identified-only list opened the anonymous arm's
  // person as —/N.
  const candidateRows = loaderData.mutualBand.map((row) => row.person.personId);
  return (
    <main className="mx-auto w-full max-w-shell p-6">
      <div className="mx-auto w-full max-w-shell space-y-6">
        <JobTabsHead
          jobId={params.jobId}
          title={loaderData.title}
          facts={{
            requisitionState: loaderData.requisitionState,
            published: loaderData.published,
            hasConvertedHire: loaderData.hasConvertedHire,
          }}
          active="pipeline"
        />
        <JobPipelineSection data={loaderData} jobId={params.jobId} basePath={basePath} />
      </div>
      <ListDetailPanel
        accept={["candidate"]}
        rows={{ candidate: candidateRows }}
        candidateJobId={params.jobId}
      />
    </main>
  );
}
