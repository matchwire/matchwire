import type { RefObject } from "react";
import type { SettingsTabId } from "../settings-params";
import { TabsContent } from "../ui/tabs";
import { AiSettings, type AiSettingsData } from "./ai-settings";
import { AccountSettings, type AccountSettingsData } from "./avatar-settings";
import { ConnectionsSettings, type ConnectionsSettingsData } from "./connections-settings";
import { DataSettings } from "./data-settings";
import { DelegationLedger } from "./delegation-ledger";
import { DraftingSettings, type DraftingSettingsData } from "./drafting-settings";
import { NotificationsSettings, type NotificationsSettingsData } from "./notifications-settings";
import { ReplyAssistSetting } from "./reply-assist-setting";
import { SecuritySettings, type SecuritySettingsData } from "./security-settings";
import {
  PANEL_CLASSES,
  SettingsModalShell,
  SettingsTabRead,
  useAiSettingsReadHref,
  useSettingsRead,
} from "./settings-modal-shell";

/**
 * The CANDIDATE settings modal: the shared vessel (`settings-modal-shell.tsx`
 * owns the `?settings=<tab>` grammar, geometry, rail, Escape/focus contract)
 * plus this realm's seven tab bodies and their `/api/settings-*` wires. Six
 * tabs read one wire each; the AI coordinator tab reads two — the
 * delegation ledger and the reply assistance setting ride on
 * `/api/settings-ai` (the AI tab's wire, which renders neither) and the
 * drafting instructions on
 * `/api/settings-drafting` — so its panel waits for both (D-160).
 * Each tab names its wires to the vessel's `SettingsTabRead`, which says a
 * read cut off before the server's answer in that tab (D-295); the
 * coordinator tab says either of its two in one Banner.
 *
 * Switch stability: all seven tab panels stay MOUNTED while the
 * modal is open (inactive ones are hidden), and the seven account reads start
 * in parallel the moment it opens — a visited tab re-renders instantly from
 * its keyed fetcher, an unvisited one shows a neutral skeleton, and nothing
 * ever resizes the frame. Tab-local side effects (the notifications tab's
 * service-worker probe) gate on the ACTIVE tab, not on mount. Closing
 * unmounts the panels, so reopening reads fresh. Account tabs write with
 * fetcher posts — never a navigation — and the underlying page's loaders
 * are exempt from `?settings=`-only moves via `settings-revalidate.ts`.
 * The account tab's avatar block renders the SAME presigned URL as the
 * header chip: shell identity rides in as a prop, and a fetcher save's
 * revalidation refreshes both together.
 */

/** The slice of shell identity the account tab renders (candidate realm). */
export interface SettingsShellIdentity {
  name: string | null;
  avatarUrl: string | null;
}

/**
 * The seven candidate panels, all force-mounted while the modal is open
 * (Radix hides the inactive ones). Rendered inside the vessel's dialog
 * content, so closing the modal unmounts it — and with it the keyed read
 * fetchers.
 */
function SettingsTabPanels({
  active,
  identity,
}: {
  active: SettingsTabId;
  identity: SettingsShellIdentity;
}) {
  const account = useSettingsRead<AccountSettingsData>("/api/settings-account");
  const notifications = useSettingsRead<NotificationsSettingsData>("/api/settings-notifications");
  const connections = useSettingsRead<ConnectionsSettingsData>("/api/settings-connections");
  const aiRead = useAiSettingsReadHref("candidate");
  const ai = useSettingsRead<AiSettingsData>(aiRead);
  const drafting = useSettingsRead<DraftingSettingsData>("/api/settings-drafting");
  const security = useSettingsRead<SecuritySettingsData>("/api/settings-security");
  const data = useSettingsRead<{ name: string; keepsOrganizationSeat: boolean }>(
    "/api/settings-data",
  );

  return (
    <>
      <TabsContent
        value="account"
        forceMount
        hidden={active !== "account"}
        className={PANEL_CLASSES}
      >
        <div className="space-y-6" data-testid="settings-tab-panel-account">
          <SettingsTabRead tab="account" wires={["/api/settings-account"]}>
            {account === undefined ? undefined : (
              <AccountSettings
                data={account}
                avatarUrl={identity.avatarUrl}
                name={identity.name}
                action="/api/settings-account"
                active={active === "account"}
              />
            )}
          </SettingsTabRead>
        </div>
      </TabsContent>
      <TabsContent
        value="notifications"
        forceMount
        hidden={active !== "notifications"}
        className={PANEL_CLASSES}
      >
        <div className="space-y-6" data-testid="settings-tab-panel-notifications">
          <SettingsTabRead tab="notifications" wires={["/api/settings-notifications"]}>
            {notifications === undefined ? undefined : (
              <NotificationsSettings
                data={notifications}
                action="/api/settings-notifications"
                active={active === "notifications"}
              />
            )}
          </SettingsTabRead>
        </div>
      </TabsContent>
      <TabsContent
        value="connections"
        forceMount
        hidden={active !== "connections"}
        className={PANEL_CLASSES}
      >
        <div className="space-y-8" data-testid="settings-tab-panel-connections">
          <SettingsTabRead tab="connections" wires={["/api/settings-connections"]}>
            {connections === undefined ? undefined : (
              <ConnectionsSettings data={connections} action="/api/settings-connections" />
            )}
          </SettingsTabRead>
        </div>
      </TabsContent>
      <TabsContent value="ai" forceMount hidden={active !== "ai"} className={PANEL_CLASSES}>
        <div className="space-y-8" data-testid="settings-tab-panel-ai">
          <SettingsTabRead tab="ai" wires={[aiRead]}>
            {ai === undefined ? undefined : <AiSettings data={ai} action="/api/settings-ai" />}
          </SettingsTabRead>
        </div>
      </TabsContent>
      <TabsContent
        value="coordinator"
        forceMount
        hidden={active !== "coordinator"}
        className={PANEL_CLASSES}
      >
        <div className="space-y-8" data-testid="settings-tab-panel-coordinator">
          <SettingsTabRead tab="coordinator" wires={[aiRead, "/api/settings-drafting"]}>
            {ai === undefined || drafting === undefined ? undefined : (
              <>
                {/*
                  What the person leaves to matchwire's coordinator, whether it
                  prepares reply drafts from a company's messages, then how it
                  drafts for them.
                */}
                <DelegationLedger ledger={ai.ledger} action="/api/settings-ai" />
                <ReplyAssistSetting replyAssist={ai.replyAssist} action="/api/settings-ai" />
                <DraftingSettings data={drafting} action="/api/settings-drafting" />
              </>
            )}
          </SettingsTabRead>
        </div>
      </TabsContent>
      <TabsContent
        value="security"
        forceMount
        hidden={active !== "security"}
        className={PANEL_CLASSES}
      >
        <div className="space-y-8" data-testid="settings-tab-panel-security">
          <SettingsTabRead tab="security" wires={["/api/settings-security"]}>
            {security === undefined ? undefined : (
              <SecuritySettings data={security} action="/api/settings-security" />
            )}
          </SettingsTabRead>
        </div>
      </TabsContent>
      <TabsContent value="data" forceMount hidden={active !== "data"} className={PANEL_CLASSES}>
        <div className="space-y-8" data-testid="settings-tab-panel-data">
          <SettingsTabRead tab="data" wires={["/api/settings-data"]}>
            {data === undefined ? undefined : (
              <DataSettings
                name={data.name}
                keepsOrganizationSeat={data.keepsOrganizationSeat}
                action="/api/settings-data"
              />
            )}
          </SettingsTabRead>
        </div>
      </TabsContent>
    </>
  );
}

export function SettingsModal({
  returnFocusRef,
  identity,
}: {
  /** The avatar-menu trigger; Esc/× hand focus back to it (deep links included). */
  returnFocusRef: RefObject<HTMLButtonElement | null>;
  /** Shell identity for the account tab's avatar block (the chip's URL). */
  identity: SettingsShellIdentity;
}) {
  return (
    <SettingsModalShell
      realm="candidate"
      returnFocusRef={returnFocusRef}
      renderPanels={(active) => <SettingsTabPanels active={active} identity={identity} />}
    />
  );
}
