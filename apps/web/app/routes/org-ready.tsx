import { beginAccountOperation } from "../auth/account-operation.server";
import { useOnboardingStep } from "../components/onboarding-steps";
import { getDb, markStaffOnboarded } from "@matchwire/db";
import { useTranslation } from "react-i18next";
import { Form, redirect } from "react-router";
import { staffFirstRunReturnTo } from "../auth/return-to.server";
import { ReadyConnectBlock } from "../components/connect-card";
import { Button } from "../components/ui/button";
import { PageFootBar } from "../components/page-foot-bar";
import { connectionGuide } from "../connections.server";
import { getInstance, getLocale } from "../i18n/i18next.server";
import { STAFF_HOME_HREF } from "../lib/staff-home";
import { requireStaffSession } from "../staff-session.server";
import { useSendFailed } from "../lib/use-send-failed";
import { guardTransport } from "../lib/transport-failure";
import type { Route } from "./+types/org-ready";
import { SendFailedBanner } from "../components/ui/send-failed-banner";

/**
 * The staff onboarding connect step and every role's first-use page — the
 * candidate `/ready` skeleton on the employer lane (D-157): completion, the
 * shared agent connection workspace, and an explicit POST that marks
 * onboarding complete before landing on the destination the step's URL
 * carries — home when it carries none (D-193's two arms). One face
 * for every role and every visit: no status sentence, no role blocks, no
 * next-step previews, no footer note. What differs from the candidate page is
 * the page's URL, the connect URL (`/mcp/org`), the manual (the one employer
 * page) and the way home (`/org`). This informational surface does not use
 * human-decision amber.
 */

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: loaderData?.metaTitle ?? "matchwire" }];
}

export async function loader({ request, context }: Route.LoaderArgs) {
  await requireStaffSession(request);
  const { t } = getInstance(context);
  return {
    metaTitle: t("onboarding:meta.title"),
    // Whether the completion lands somewhere other than home — the same
    // reading the action lands by, so the button never names a place the
    // POST does not go.
    continuesElsewhere: staffFirstRunReturnTo(request) !== null,
    ...connectionGuide(request, getLocale(context), "employer"),
  };
}

/**
 * The explicit completion POST idempotently marks staff onboarding, then
 * redirects to the validated destination its own URL carries (the form posts
 * to the current URL, query included), or home — the candidate `/ready`
 * posture. The loader stays side-effect free, so completion matches the
 * user's action rather than a page read; a missing membership is a silent
 * no-op inside the writer.
 */
export async function action({ request }: Route.ActionArgs) {
  const session = await requireStaffSession(request);
  await markStaffOnboarded(
    getDb(),
    { organizationId: session.organizationId },
    { personId: session.personId, operation: beginAccountOperation(request, "staff_onboarded") },
  );
  throw redirect(staffFirstRunReturnTo(request) ?? STAFF_HOME_HREF);
}

export default function OrgReadyPage({ loaderData, actionData }: Route.ComponentProps) {
  useOnboardingStep("connect");
  const { t } = useTranslation("onboarding");
  const { mcpUrl, docsUrls, continuesElsewhere } = loaderData;
  // The finish cut off before the verdict: the page stays, its button is the retry (D-248).
  const sendFailed = useSendFailed(actionData);

  return (
    <>
      <main className="mx-auto w-full max-w-shell flex-1 p-6" data-testid="org-ready">
        <div className="mx-auto w-full max-w-shell">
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
          </div>

          {/* The connect block as two equal columns (D-081, D-122):
            the body card carries the employer connect URL with the first word
            directly under it, the sticky rail of the same width the per-client
            steps; one column below 981px, body first. No note and no door
            (D-080): the settings AI tab lists each connected AI with its
            permissions, reached through the shell's settings entry. */}
          <ReadyConnectBlock mcpUrl={mcpUrl} docsUrls={docsUrls} testId="org-ready-connect" />
        </div>
      </main>
      {/* The primary footer action explicitly persists onboarding completion
          (idempotent for onboarded revisits); the footer carries that one
          button and no closing sentence (D-108). Its word names where the
          POST lands: home, or the page the person was on their way to
          (D-193, D-220). */}
      <PageFootBar
        notice={sendFailed !== null ? <SendFailedBanner className="basis-full" /> : null}
        data-testid="org-ready-footer"
      >
        <Form method="post" className="ml-auto">
          <Button type="submit" variant="solid" data-testid="org-ready-home">
            {continuesElsewhere ? t("footer.continue") : t("footer.home")}
          </Button>
        </Form>
      </PageFootBar>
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
