import type { ImportConnectorProvider } from "@matchwire/schema";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, useFetcher } from "react-router";
import { Banner } from "../ui/banner";
import { Button } from "../ui/button";
import { cn, FOCUS_RING } from "../ui/cn";
import { Confirm } from "../ui/confirm";
import { OperationRow } from "./operation-row";
import { SendFailedBanner } from "../ui/send-failed-banner";
import { isTransportFailed } from "../../lib/transport-failure";

/**
 * The STAFF settings modal's data tab: two sections in the candidate data
 * tab's grammar — section heading, operation row, what is deleted, what
 * remains — one per verb.
 *
 * SEAT (top): self-removal through `_action=erase` — seat-leave vocabulary,
 * never the candidate realm's "Delete account" (the seat's death is not an
 * account's: the person, their settings, and the candidate realm survive).
 * The operation row's right-end danger verb arms the shared two-step
 * `Confirm` (Escape peels one layer, leaving the tab disarms).
 *
 * ERASURE (below): the person's own FULL erasure through
 * `_action=erase-person`, drawn for org-only staff ONLY (`orgOnly` = no
 * candidate-realm account). A person who also holds a candidate account
 * gets the pointer to the candidate realm's own data tab instead — the
 * erasure surface stays one per realm. The enumeration states that EVERY
 * organization's seat dies with the personal data, and that business
 * records remain as unlinkable organization assets. It also names each
 * connection to an external source (ADR-0148): under what is deleted the
 * ones that end with the person, under what remains the others, with the
 * advice to disconnect an account of one's own first.
 *
 * Both rows are ALWAYS drawn, an organization's sole admin included, and
 * the tab opens with no Banner. The last-admin invariant is the server's
 * (ADR-0091): only after a confirmed press is refused with the typed
 * `last_admin` does the Banner with the `/org/members` door appear — in
 * the section that was pressed, under its heading and above its row, which
 * stays. The erasure refusal names the organizations whose handover must
 * come first (`orgs` on the refusal); with none named it falls back to the
 * general sentence. A refusal also closes the armed confirmation and hands
 * focus back to the row's verb, so the answer reads beside a row that can
 * be pressed again.
 *
 * Both verbs post on the fetcher grammar; success follows the action's
 * redirect to `/org/signin`.
 */

const LINK_CLASSES = cn("inline-link rounded-input", FOCUS_RING);
const SECTION_HEADING_CLASSES = "m-0 font-semibold text-fg text-section";
const SUBSECTION_HEADING_CLASSES = "font-semibold text-fg text-title";
const BODY_CLASSES = "text-body text-fg";
const CONSEQUENCE_LIST_CLASSES = "flex list-none flex-col gap-2";
/** An address or a workspace name can be one long word. */
const CONNECTION_LINE_CLASSES = cn(BODY_CLASSES, "wrap-anywhere");

interface NamedConnection {
  organizationId: string;
  organizationName: string;
  provider: ImportConnectorProvider;
  accountLabel: string;
}

export interface StaffDataSettingsData {
  /** `persons.name` — the addressee of both two-step questions. */
  name: string;
  /** True = no candidate-realm account: the ONLY population offered erasure here. */
  orgOnly: boolean;
  /** Connections to external sources the erasure ends or leaves; both empty when `orgOnly` is false. */
  connections: { ending: readonly NamedConnection[]; staying: readonly NamedConnection[] };
}

interface Refusal {
  refused?: string;
  /** Names of the organizations the person solely administers (erasure refusal only). */
  orgs?: string[];
}

function refusedLastAdmin(fetcher: { data?: Refusal }): boolean {
  return (
    fetcher.data !== undefined && "refused" in fetcher.data && fetcher.data.refused === "last_admin"
  );
}

function refusedOrgs(fetcher: { data?: Refusal }): string[] {
  const orgs = fetcher.data?.orgs;
  return Array.isArray(orgs) ? orgs.filter((org) => typeof org === "string") : [];
}

/**
 * One verb's two-step state: the refusal disarms the confirmation and
 * returns focus to the verb that was pressed.
 */
function useRefusableConfirm(fetcher: { data?: Refusal }) {
  const [armed, setArmed] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const returnFocusRef = useRef(false);
  const response = fetcher.data;
  useEffect(() => {
    if (response !== undefined && refusedLastAdmin({ data: response })) {
      returnFocusRef.current = true;
      setArmed(false);
    }
  }, [response]);
  useEffect(() => {
    if (!armed && returnFocusRef.current) {
      returnFocusRef.current = false;
      triggerRef.current?.focus();
    }
  }, [armed]);
  // A press or a cancel is the person's own move: `Confirm` owns that focus.
  const onArmedChange = (next: boolean) => {
    returnFocusRef.current = false;
    setArmed(next);
  };
  return { armed, onArmedChange, triggerRef };
}

export function StaffDataSettings({
  data,
  action,
}: {
  data: StaffDataSettingsData;
  action: string;
}) {
  const { t } = useTranslation("profile");
  const { t: tSettings } = useTranslation("settings");
  const { t: tConnections } = useTranslation("connections");
  // Literal keys so the i18n extractor can discover them.
  const providerNames: Record<ImportConnectorProvider, string> = {
    google_drive: tConnections("sources.provider.google_drive"),
    notion: tConnections("sources.provider.notion"),
  };
  const connectionValues = (connection: NamedConnection) => ({
    organization: connection.organizationName,
    provider: providerNames[connection.provider],
    account: connection.accountLabel,
  });
  const leaveFetcher = useFetcher<Refusal>();
  const eraseFetcher = useFetcher<Refusal>();
  const leaveRefused = refusedLastAdmin(leaveFetcher);
  const eraseRefused = refusedLastAdmin(eraseFetcher);
  const eraseRefusedOrgs = refusedOrgs(eraseFetcher);
  const leaveConfirm = useRefusableConfirm(leaveFetcher);
  const eraseConfirm = useRefusableConfirm(eraseFetcher);

  return (
    <div className="space-y-8" data-testid="staff-data-delete">
      <section data-testid="leave-section">
        <h2 className={SECTION_HEADING_CLASSES}>{tSettings("staffData.leave.heading")}</h2>
        <div className="mt-4 space-y-5">
          {leaveRefused ? (
            <Banner variant="error" data-testid="delete-error">
              {t("delete.lastAdminBefore")}{" "}
              <Link
                to="/org/members"
                data-testid="delete-error-org-members-link"
                className={LINK_CLASSES}
              >
                {t("delete.lastAdminMembersLink")}
              </Link>{" "}
              {t("delete.lastAdminAfter")}
            </Banner>
          ) : null}
          {isTransportFailed(leaveFetcher.data) ? (
            <SendFailedBanner failed={leaveFetcher.data} />
          ) : null}

          <OperationRow
            label={tSettings("staffData.leave.rowLabel")}
            description={tSettings("staffData.leave.immediate")}
          >
            {/* The first click only arms the confirmation; nothing is written
                until the explicit confirm submits, and focus lands on cancel —
                never the destructive button. */}
            <Confirm
              variant="danger"
              armed={leaveConfirm.armed}
              onArmedChange={leaveConfirm.onArmedChange}
              trigger={
                <Button ref={leaveConfirm.triggerRef} variant="danger" data-testid="leave-start">
                  {tSettings("staffData.leave.startButton")}
                </Button>
              }
              question={
                <span data-testid="leave-question">
                  {tSettings("staffData.leave.confirmQuestion", { name: data.name })}
                </span>
              }
            >
              <leaveFetcher.Form method="post" action={action} className="inline-flex">
                <input type="hidden" name="_action" value="erase" />
                <Button type="submit" variant="danger" data-testid="leave-confirm">
                  {tSettings("staffData.leave.confirmButton")}
                </Button>
              </leaveFetcher.Form>
            </Confirm>
          </OperationRow>

          <div data-testid="delete-consequences" className="space-y-4">
            <h3 className={SUBSECTION_HEADING_CLASSES}>{t("delete.consequencesHeading")}</h3>
            <ul className={CONSEQUENCE_LIST_CLASSES}>
              <li className="text-body text-fg">{tSettings("staffData.consequence.signIn")}</li>
              <li className="text-body text-fg">{tSettings("staffData.consequence.sessions")}</li>
              <li className="text-body text-fg">{tSettings("staffData.consequence.membership")}</li>
              <li className="text-body text-fg">
                {tSettings("staffData.consequence.seatSettings")}
              </li>
            </ul>
            <h3 className={SUBSECTION_HEADING_CLASSES}>{t("delete.remainsHeading")}</h3>
            <p className={BODY_CLASSES}>{tSettings("staffData.remainsBody")}</p>
          </div>
        </div>
      </section>

      <section data-testid="erase-person-section">
        <h2 className={SECTION_HEADING_CLASSES}>{tSettings("staffData.erase.heading")}</h2>
        {data.orgOnly ? (
          <div className="mt-4 space-y-5">
            {eraseRefused ? (
              <Banner variant="error" data-testid="erase-blocked">
                {eraseRefusedOrgs.length > 0
                  ? tSettings("staffData.erase.soleAdminBefore", {
                      orgs: eraseRefusedOrgs.join(t("common:separator.enumeration")),
                    })
                  : t("delete.lastAdminBefore")}{" "}
                <Link
                  to="/org/members"
                  data-testid="erase-blocked-org-members-link"
                  className={LINK_CLASSES}
                >
                  {t("delete.lastAdminMembersLink")}
                </Link>{" "}
                {t("delete.lastAdminAfter")}
              </Banner>
            ) : null}
            {isTransportFailed(eraseFetcher.data) ? (
              <SendFailedBanner failed={eraseFetcher.data} />
            ) : null}

            <OperationRow
              label={tSettings("staffData.erase.rowLabel")}
              description={t("delete.immediate")}
            >
              {/* Same two-step contract as every destructive arm: the erase
                  form enters the markup only after the explicit arm click. */}
              <Confirm
                variant="danger"
                armed={eraseConfirm.armed}
                onArmedChange={eraseConfirm.onArmedChange}
                trigger={
                  <Button
                    ref={eraseConfirm.triggerRef}
                    variant="danger"
                    data-testid="erase-person-start"
                  >
                    {tSettings("staffData.erase.startButton")}
                  </Button>
                }
                question={
                  <span data-testid="erase-person-question">
                    {tSettings("staffData.erase.confirmQuestion", { name: data.name })}
                  </span>
                }
              >
                <eraseFetcher.Form method="post" action={action} className="inline-flex">
                  <input type="hidden" name="_action" value="erase-person" />
                  <Button type="submit" variant="danger" data-testid="erase-person-confirm">
                    {tSettings("staffData.erase.confirmButton")}
                  </Button>
                </eraseFetcher.Form>
              </Confirm>
            </OperationRow>

            <div className="space-y-4">
              <h3 className={SUBSECTION_HEADING_CLASSES}>{t("delete.consequencesHeading")}</h3>
              <ul className={CONSEQUENCE_LIST_CLASSES} data-testid="erase-consequences">
                <li className="text-body text-fg">
                  {tSettings("staffData.erase.consequence.seats")}
                </li>
                <li className="text-body text-fg">
                  {tSettings("staffData.erase.consequence.signIn")}
                </li>
                <li className="text-body text-fg">
                  {tSettings("staffData.erase.consequence.personalData")}
                </li>
                {data.connections.ending.map((connection) => (
                  <li
                    key={`${connection.organizationId}:${connection.provider}`}
                    className={CONNECTION_LINE_CLASSES}
                  >
                    {tSettings(
                      "staffData.erase.consequence.connection",
                      connectionValues(connection),
                    )}
                  </li>
                ))}
              </ul>
              <h3 className={SUBSECTION_HEADING_CLASSES}>{t("delete.remainsHeading")}</h3>
              <p className={BODY_CLASSES}>{tSettings("staffData.erase.remainsBody")}</p>
              {data.connections.staying.length > 0 ? (
                <ul className={CONSEQUENCE_LIST_CLASSES} data-testid="erase-remaining-connections">
                  {data.connections.staying.map((connection) => (
                    <li
                      key={`${connection.organizationId}:${connection.provider}`}
                      className={CONNECTION_LINE_CLASSES}
                    >
                      {tSettings("staffData.erase.remainsConnection", connectionValues(connection))}
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          </div>
        ) : (
          // A candidate-account holder erases through the candidate realm's
          // own door — the pointer keeps the execution surface one per realm.
          <p className={cn(BODY_CLASSES, "mt-4")} data-testid="erase-candidate-realm-notice">
            {tSettings("staffData.erase.candidateRealmNotice")}
          </p>
        )}
      </section>
    </div>
  );
}
