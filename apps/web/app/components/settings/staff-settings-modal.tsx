import type { RefObject } from "react";
import type { SettingsTabId } from "../settings-params";
import { TabsContent } from "../ui/tabs";
import { AccountSettings, type AccountSettingsData } from "./avatar-settings";
import {
  PANEL_CLASSES,
  SettingsModalShell,
  SettingsTabRead,
  useAiSettingsReadHref,
  useSettingsRead,
} from "./settings-modal-shell";
import { StaffAiSettings, type StaffAiSettingsData } from "./staff-ai-settings";
import {
  StaffConnectionsSettings,
  type StaffConnectionsSettingsData,
} from "./staff-connections-settings";
import { StaffDataSettings, type StaffDataSettingsData } from "./staff-data-settings";
import {
  StaffNotificationsSettings,
  type StaffNotificationsSettingsData,
} from "./staff-notifications-settings";
import { StaffSecuritySettings, type StaffSecuritySettingsData } from "./staff-security-settings";

/**
 * Use staff tabs for deep links. Keep self-removal visible until an attempted removal
 * reveals the last-admin refusal. Staff have no personal export. Only the edition can
 * add the developer tab. Prefetch when the modal opens and reuse those reads across tab
 * changes. Release them on close so reopening shows current data.
 */

/** The slice of shell identity the account tab renders (staff realm). */
export interface StaffSettingsShellIdentity {
  name: string | null;
  avatarUrl: string | null;
}

/** The staff panels, in the rail order: six real tabs, six wires. */
function StaffSettingsTabPanels({
  active,
  identity,
}: {
  active: SettingsTabId;
  identity: StaffSettingsShellIdentity;
}) {
  // The realm's live wires: prefetched in parallel the moment the modal opens.
  const account = useSettingsRead<AccountSettingsData & { name: string }>(
    "/api/org-settings-account",
  );
  const notifications = useSettingsRead<StaffNotificationsSettingsData>(
    "/api/org-settings-notifications",
  );
  const connections = useSettingsRead<StaffConnectionsSettingsData>(
    "/api/org-settings-connections",
  );
  const aiRead = useAiSettingsReadHref("staff");
  const ai = useSettingsRead<StaffAiSettingsData>(aiRead);
  const security = useSettingsRead<StaffSecuritySettingsData>("/api/org-settings-security");
  const dataRead = useSettingsRead<StaffDataSettingsData>("/api/org-settings-data");
  return (
    <>
      <TabsContent
        value="account"
        forceMount
        hidden={active !== "account"}
        className={PANEL_CLASSES}
      >
        <div className="space-y-6" data-testid="settings-tab-panel-account">
          <SettingsTabRead tab="account" wires={["/api/org-settings-account"]}>
            {account === undefined ? undefined : (
              <AccountSettings
                data={account}
                avatarUrl={identity.avatarUrl}
                name={identity.name}
                action="/api/org-settings-account"
                active={active === "account"}
                // The staff-only name row (ADR-0188): prefilled with the wire's
                // display name; the candidate modal never mounts it.
                nameEditor={{ name: account.name }}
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
          <SettingsTabRead tab="notifications" wires={["/api/org-settings-notifications"]}>
            {notifications === undefined ? undefined : (
              <StaffNotificationsSettings
                data={notifications}
                action="/api/org-settings-notifications"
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
          <SettingsTabRead tab="connections" wires={["/api/org-settings-connections"]}>
            {connections === undefined ? undefined : (
              <StaffConnectionsSettings data={connections} action="/api/org-settings-connections" />
            )}
          </SettingsTabRead>
        </div>
      </TabsContent>
      <TabsContent value="ai" forceMount hidden={active !== "ai"} className={PANEL_CLASSES}>
        <div className="space-y-8" data-testid="settings-tab-panel-ai">
          <SettingsTabRead tab="ai" wires={[aiRead]}>
            {ai === undefined ? undefined : (
              <StaffAiSettings data={ai} action="/api/org-settings-ai" />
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
          <SettingsTabRead tab="security" wires={["/api/org-settings-security"]}>
            {security === undefined ? undefined : (
              <StaffSecuritySettings data={security} action="/api/org-settings-security" />
            )}
          </SettingsTabRead>
        </div>
      </TabsContent>
      <TabsContent value="data" forceMount hidden={active !== "data"} className={PANEL_CLASSES}>
        <div className="space-y-8" data-testid="settings-tab-panel-data">
          <SettingsTabRead tab="data" wires={["/api/org-settings-data"]}>
            {dataRead === undefined ? undefined : (
              <StaffDataSettings data={dataRead} action="/api/org-settings-data" />
            )}
          </SettingsTabRead>
        </div>
      </TabsContent>
    </>
  );
}

export function StaffSettingsModal({
  returnFocusRef,
  identity,
}: {
  /** The user-menu trigger; Esc/× hand focus back to it (deep links included). */
  returnFocusRef: RefObject<HTMLButtonElement | null>;
  /** Shell identity for the account tab's avatar block (the pill's URL). */
  identity: StaffSettingsShellIdentity;
}) {
  return (
    <SettingsModalShell
      realm="staff"
      returnFocusRef={returnFocusRef}
      renderPanels={(active) => <StaffSettingsTabPanels active={active} identity={identity} />}
    />
  );
}
