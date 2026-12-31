import { useOnboardingStep } from "../components/onboarding-steps";
import { getDb, getPersonOnboardedAt, markPersonOnboarded } from "@matchwire/db";
import { deriveOpenToWork } from "@matchwire/schema";
import { useTranslation } from "react-i18next";
import { Form, redirect } from "react-router";
import { candidateOnboardingReturnTo } from "../auth/return-to.server";
import { ReadyConnectBlock } from "../components/connect-card";
import { Button } from "../components/ui/button";
import { PageFootBar } from "../components/page-foot-bar";
import { SendFailedBanner } from "../components/ui/send-failed-banner";
import { connectionGuide } from "../connections.server";
import { getInstance, getLocale } from "../i18n/i18next.server";
import { CANDIDATE_HOME_HREF } from "../lib/candidate-home";
import { guardTransport } from "../lib/transport-failure";
import { useSendFailed } from "../lib/use-send-failed";
import { beginProfileOperation, loadProfile } from "../profile.server";
import { requireCandidateSession, signOutCandidateHeaders } from "../session.server";
import type { Route } from "./+types/ready";

/**
 * Final candidate-onboarding step. It shows completion, the agent connection
 * workspace, and an explicit POST that marks onboarding complete before
 * landing on the destination the step's URL carries — home when it carries
 * none. The heading is one sentence whatever the profile holds — a
 * profile without work or education still lands here and the empty-state
 * guidance lives on home alone (D-077, D-108). This informational surface
 * does not use human-decision amber.
 */

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: loaderData?.metaTitle ?? "matchwire" }];
}

export async function loader({ request, context }: Route.LoaderArgs) {
  const session = await requireCandidateSession(request);
  const { t } = getInstance(context);
  const locale = getLocale(context);
  const [record, onboardedAt] = await Promise.all([
    loadProfile(session.personId),
    getPersonOnboardedAt(getDb(), session.personId),
  ]);
  if (record === null) {
    throw redirect("/signin", { headers: await signOutCandidateHeaders(request) });
  }
  const onboarded = onboardedAt !== null;
  return {
    metaTitle: t("onboarding:meta.title"),
    onboarded,
    // Whether the completion lands somewhere other than home — the same
    // reading the action lands by, so the button never names a place the
    // POST does not go.
    continuesElsewhere: candidateOnboardingReturnTo(request) !== null,
    // Header copy must reflect saved mobility through the canonical derivation.
    intentActive: deriveOpenToWork(record.resume.mobility),
    ...connectionGuide(request, locale, "candidate"),
  };
}

/**
 * The explicit completion POST idempotently marks onboarding, then redirects
 * to the validated destination its own URL carries (the form posts to the
 * current URL, query included), or home. The loader remains side-effect free, so completion matches the user's
 * action rather than a page read.
 */
export async function action({ request }: Route.ActionArgs) {
  const session = await requireCandidateSession(request);
  const operation = beginProfileOperation(request, session.personId);
  const record = await loadProfile(session.personId);
  if (record === null) {
    throw redirect("/signin", { headers: await signOutCandidateHeaders(request) });
  }
  // Onboarding completion records the visit. The run state checks profile material
  // independently (ADR-0151).
  await markPersonOnboarded(
    getDb(),
    { personId: session.personId },
    operation && { source: "ui", operation },
  );
  // `/` is the candidate home even for a person who also holds a staff
  // session (ADR-0240); every candidate way home reads this constant.
  throw redirect(candidateOnboardingReturnTo(request) ?? CANDIDATE_HOME_HREF);
}

export default function ReadyPage({ loaderData, actionData }: Route.ComponentProps) {
  useOnboardingStep(loaderData.onboarded ? null : "ready");
  const { t } = useTranslation("onboarding");
  const { intentActive, mcpUrl, docsUrls, continuesElsewhere } = loaderData;
  // The finish cut off before the verdict: the page stays, its button is the retry (D-248).
  const sendFailed = useSendFailed(actionData);

  return (
    <>
      <main className="mx-auto w-full max-w-shell flex-1 p-6" data-testid="onboarding-ready">
        <div className="mx-auto w-full max-w-shell">
          {/* Completion copy reflects the candidate's saved mobility state. */}
          <div className="mb-card-tight flex flex-wrap items-center gap-3.5">
            <span
              aria-hidden="true"
              className="flex size-10 flex-none items-center justify-center rounded-full bg-success-tint text-success-text"
            >
              ✓
            </span>
            <h1 tabIndex={-1} className="m-0 font-bold text-fg text-page outline-none">
              {t("header.title")}
            </h1>
            {intentActive ? null : (
              <p className="m-0 text-fg-muted text-body" data-testid="ready-intent-line">
                {t("header.intentInactive")}
              </p>
            )}
          </div>

          {/* The connect block as two equal columns (D-081, D-122): the body
            card carries the connect URL with the first word directly under it,
            the sticky rail of the same width the per-client steps; one column
            below 981px, body first. The delegation surface is the settings
            coordinator tab's ledger, reached through the shell's settings entry —
            this block carries no note and no door (D-080). */}
          <ReadyConnectBlock mcpUrl={mcpUrl} docsUrls={docsUrls} testId="ready-connect" />
        </div>
      </main>
      {/* The primary footer action explicitly persists onboarding completion;
          the footer carries that one button and no closing sentence (D-108).
          Its word names where the POST lands: home, or the page the person
          was on their way to (D-193). */}
      <PageFootBar
        notice={sendFailed !== null ? <SendFailedBanner className="basis-full" /> : null}
        data-testid="onboarding-ready-footer"
      >
        <Form method="post" className="ml-auto">
          <Button type="submit" variant="solid" data-testid="onboarding-ready-home">
            {continuesElsewhere ? t("footer.continue") : t("footer.home")}
          </Button>
        </Form>
      </PageFootBar>
    </>
  );
}

// The settings modal opens over this route: a `?settings=`-only URL move
// (open/close/tab switch) re-runs no loader here.
export { shouldRevalidateIgnoringSettings as shouldRevalidate } from "../lib/settings-revalidate";

/** A send cut off before the server's verdict stays in the face (D-248). */
export async function clientAction({ serverAction }: Route.ClientActionArgs) {
  return guardTransport(serverAction);
}
