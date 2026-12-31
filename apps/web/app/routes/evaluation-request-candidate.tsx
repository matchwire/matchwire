import { stageAnonymousDetail } from "../anonymous-profile-return.server";
import { STRICT_UUID_PATTERN } from "@matchwire/schema";
import { data, redirect } from "react-router";
import {
  loadEvaluationCandidateView,
  requestResumeForEvaluation,
} from "../evaluation-requests.server";
import { getInstance } from "../i18n/i18next.server";
import { requireStaffSession, signOutStaffHeaders } from "../staff-session.server";
import { guardRead, guardTransport } from "../lib/transport-failure";
import type { Route } from "./+types/evaluation-request-candidate";

/**
 * `GET /evaluation-requests/:requestId/candidates/:personId` — the evaluation
 * page's candidate details SlideOver wire: the blind projection of
 * ONE requested candidate (`EvaluationCandidateView` — name, summary, every
 * skill, the full work history, the résumés the gate opened, the pair's
 * résumé ask and whether this viewer can ask). The request's own visibility
 * rule is the only gate (requester / evaluator / admin — the evaluator role
 * included); another request's candidate and a person outside this request's
 * items get the SAME 404. `POST _action=request-resume` files the pair's
 * résumé ask exactly when the read says this viewer can ask, and otherwise
 * answers 400 with nothing written. No default export: wire, never a
 * rendered page.
 */

function validIds(params: { requestId: string; personId: string }): boolean {
  return STRICT_UUID_PATTERN.test(params.requestId) && STRICT_UUID_PATTERN.test(params.personId);
}

export async function loader({ request, params, context }: Route.LoaderArgs) {
  const session = await requireStaffSession(request);
  const { t } = getInstance(context);
  const notFound = () => data(t("evaluationRequests:detail.notFound"), { status: 404 });
  if (!validIds(params)) throw notFound();
  const result = await loadEvaluationCandidateView(
    { organizationId: session.organizationId },
    { requestId: params.requestId, personId: params.personId, viewerPersonId: session.personId },
  );
  if (result === null) throw notFound();
  if ("signedOut" in result) {
    throw redirect("/org/signin", { headers: await signOutStaffHeaders(request) });
  }
  const { identified, ...view } = result;
  if (!identified && params.personId !== session.personId)
    stageAnonymousDetail(
      context,
      {
        organizationId: session.organizationId,
        personId: params.personId,
        surface: "evaluation-request-candidate",
      },
      view,
    );
  return view;
}

/** A read cut off before the server's answer stays in the open panel (D-295). */
export async function clientLoader({ serverLoader }: Route.ClientLoaderArgs) {
  return guardRead(serverLoader);
}

export async function action({ request, params, context }: Route.ActionArgs) {
  const session = await requireStaffSession(request);
  const { t } = getInstance(context);
  const notFound = () => data(t("evaluationRequests:detail.notFound"), { status: 404 });
  if (!validIds(params)) throw notFound();
  const form = await request.formData();
  if (form.get("_action") !== "request-resume") {
    return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
  }
  const result = await requestResumeForEvaluation(
    { organizationId: session.organizationId },
    { requestId: params.requestId, personId: params.personId, actorPersonId: session.personId },
  );
  if (result === null) throw notFound();
  if ("refused" in result) {
    return data(
      {
        error:
          result.refused === "already_open"
            ? t("materialRequests:hand.error.already_open")
            : t("evaluationRequests:panel.requestNotSent"),
      },
      { status: 400 },
    );
  }
  return { ok: true as const, autoAnswered: result.autoAnswered };
}

/** A send cut off before the server's verdict stays in the face (D-248). */
export async function clientAction({ serverAction }: Route.ClientActionArgs) {
  return guardTransport(serverAction);
}
