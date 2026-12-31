/**
 * Test-only helpers, shipped as `@matchwire/edition/testing`: the reset of the
 * `globalThis`-backed edition state, the one function that boots a fake EE
 * module from an inline `register`, host services that record what the module
 * reported, one single-item fake per bundle kind and one fake each for the organization
 * relationship gate, the staff non-SSO session gate and the Bearer key extension (one file per kind under ./testing/, mirroring ./slots/) — with, for the web fragments, the web
 * navigation items and the web tabs, the points and the seats a test fills. Never import this
 * from production code: production state is written exactly once per process by
 * the boot loader (docs/decisions/0037).
 */
export { deleteEditionState as resetEditionState } from "./state";
export { oneApiScope } from "./testing/api-scopes";
export { type OneBearerKeyExtension, oneBearerKeyExtension } from "./testing/bearer-key";
export { oneAfterCommitHook, oneBeforeWriteHook } from "./testing/hooks";
export { recordingHostServices } from "./testing/host";
export { type OneHttpRouteCall, oneHttpRoute } from "./testing/http";
export { loadInlineEdition } from "./testing/inline";
export { oneWorkerTask } from "./testing/jobs";
export { oneMcpTool } from "./testing/mcp";
export { oneNotificationChannel } from "./testing/notification-channels";
export { oneNotificationKind } from "./testing/notification-kinds";
export { type OneRelationshipGate, oneRelationshipGate } from "./testing/relationship-gate";
export { type OneStaffSessionGate, oneStaffSessionGate } from "./testing/staff-session-gate";
export { oneRouteIntent } from "./testing/web";
export { oneWebCatalog } from "./testing/web-catalogs";
export {
  oneWebFragment,
  oneWebText,
  testEeFragmentPoint,
  testEeLoadedFragmentPoint,
  testEeTextPoint,
} from "./testing/web-fragments";
export { oneWebNavItem, testEeNavSeat } from "./testing/web-nav";
export { oneWebRoute } from "./testing/web-routes";
export { oneWebTab, testEeTabSeat } from "./testing/web-tabs";
