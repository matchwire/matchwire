/**
 * `@matchwire/edition` — the AGPL-side seam that lets the commercial EE module
 * attach WITHOUT the core ever importing EE (ADR-0037): edition
 * detection (`"community" | "ee"`), a typed extension registry the loaded EE
 * module writes through `register(registry, host)`, and the generic
 * `MW_EE_MODULE` boot loader. State lives on `globalThis` under `Symbol.for` keys so duplicate
 * module evaluations (bundled and preloaded copies) share one registry.
 */
export { formatEditionBootLog } from "./boot-log";
export {
  type LoadEditionEnv,
  loadEdition,
} from "./loader";
export { type EditionRegistry, getEdition, getExtension, hasExtension } from "./registry";
export {
  type EditionMetadata,
  editionMetadataSlot,
  type ExtensionSlot,
  type MigrationJournal,
  migrationJournalSlot,
} from "./slots";
export { getExtensionBundle } from "./registry";
export type { ExtensionBundleSlot } from "./slots";
export {
  type AnonymousProfileReturn,
  announceAnonymousProfileReturn,
  anonymousProfileReturnSlot,
  beginMcpOperation,
  type McpActivity,
  type McpPrincipal,
  mcpActivitySlot,
  type AccountCommit,
  accountAfterCommitSlot,
  type AfterCommitHook,
  type AfterCommitHookFailure,
  type BeforeWriteHook,
  type CandidateAccountClose,
  candidateAccountCloseBeforeSweepSlot,
  findRouteIntent,
  type OrgAuthIntentArgs,
  type OrgAuthIntentResult,
  type CandidateProfileCommit,
  candidateProfileAfterCommitSlot,
  type JobListingCommit,
  jobListingAfterCommitSlot,
  type JobPostingCommit,
  jobPostingAfterCommitSlot,
  orgAuthBeforeProviderDeleteSlot,
  orgAuthIntentSlot,
  type OrgMembersIntentArgs,
  type OrgMembersIntentResult,
  orgMembersIntentSlot,
  type OrgSigninIntentArgs,
  type OrgSigninIntentResult,
  orgSigninIntentSlot,
  type OrgSignupIssuance,
  orgSignupAfterIssuanceSlot,
  type PairMilestone,
  pairMilestoneAfterCommitSlot,
  type PersonErasure,
  personErasureBeforeSweepSlot,
  type ReportIntentArgs,
  type ReportIntentResult,
  reportIntentSlot,
  type RouteIntent,
  type RouteIntentResult,
  runAfterCommitHooks,
  runBeforeWriteHooks,
  type SelectionCommit,
  selectionAfterCommitSlot,
  type StaffSsoProviderDeleteInput,
  type WriteVerdict,
} from "./slots";
export {
  createHostServices,
  type HostServices,
} from "./slots";
export { type McpToolContribution, mcpToolBundleSlot } from "./slots";
export { type WorkerTaskContribution, workerTaskBundleSlot } from "./slots";
export { type HttpRouteAccess, type HttpRouteContribution, httpRouteBundleSlot } from "./slots";
export { type NotificationChannelContribution, notificationChannelBundleSlot } from "./slots";
export { type NotificationKindContribution, notificationKindBundleSlot } from "./slots";
export { type ApiScopeContribution, apiScopeBundleSlot } from "./slots";
export {
  BearerKeyAnswerError,
  type BearerKeyExtension,
  type BearerKeyPublicationAuthority,
  type BearerKeyPublicationQuestion,
  type BearerKeyQuestion,
  type BearerKeyResolution,
  bearerKeyExtensionSlot,
  confirmBearerKeyPublicationAuthority,
  resolveBearerKey,
} from "./slots";
export {
  acceptsNewRelationship,
  acceptsNewRelationshipForJobs,
  type OrganizationRelationshipGate,
  organizationRelationshipGateSlot,
  type RelationshipAnswer,
  type RelationshipQuestion,
  type RelationshipQuestionForJobs,
  type RelationshipRefusal,
  type RelationshipRefusalOfChosenJobs,
} from "./slots";
export {
  allowsNonSsoStaffSession,
  type StaffNonSsoSessionAnswer,
  type StaffNonSsoSessionGate,
  type StaffNonSsoSessionQuestion,
  staffNonSsoSessionGateSlot,
} from "./slots";
export type { WebCatalogContribution, WebRouteContribution } from "./slots";
export {
  candidateDetailPausedPoint,
  decisionsMatchedPausedPoint,
  homeMatchedPausedPoint,
  type HomeStatusStripData,
  type HomeStatusStripLoadArgs,
  homeStatusStripPoint,
  jobRoomJobRefusedPoint,
  jobRoomMatchesPausedPoint,
  listDetailPanelPausedPoint,
  type MessageThreadSlotsAsideData,
  type MessageThreadSlotsAsideLoadArgs,
  messageThreadSlotsAsidePoint,
  type OrgAuthPoliciesData,
  type OrgAuthPoliciesLoadArgs,
  type OrgAuthPoliciesProps,
  orgAuthPoliciesPoint,
  type OrgAuthProvisioningData,
  type OrgAuthProvisioningLoadArgs,
  type OrgAuthProvisioningProps,
  orgAuthProvisioningPoint,
  type OrgAuthRefusalTextArgs,
  orgAuthRefusalTextPoint,
  type OrgMembersRowMenuData,
  type OrgMembersRowMenuLoadArgs,
  type OrgMembersRowMenuProps,
  orgMembersRowMenuPoint,
  type OrgSigninIdentifyRecoveryProps,
  orgSigninIdentifyRecoveryPoint,
  type OrgSigninPasskeyRefusalProps,
  orgSigninPasskeyRefusalPoint,
  type OrgSigninRefusalTextArgs,
  orgSigninRefusalTextPoint,
  orgSigninSsoErrorHintPoint,
  type OrgSigninSsoStartRefusalTextArgs,
  orgSigninSsoStartRefusalTextPoint,
  type PausedNoteProps,
  type ProposalRefusalTextArgs,
  proposalRefusalTextPoint,
  type OnboardingStepEvent,
  onboardingStepsPoint,
  type PublicEntryEvent,
  type PublicJobReturnEvent,
  publicEntryPoint,
  publicJobReturnPoint,
  authEntryPoint,
  documentEndPoint,
  policyLinksEndPoint,
  accountMenuLinksPoint,
  type ReportMarketAsideData,
  type ReportMarketAsideLoadArgs,
  type ReportMarketAsideProps,
  reportMarketAsidePoint,
  type ReportsMarketAsideData,
  type ReportsMarketAsideLoadArgs,
  type ReportsMarketAsideProps,
  type SettingsAiKeysLoadArgs,
  settingsAiKeysPoint,
  reportsMarketAsidePoint,
  styleguideSectionsPoint,
  WEB_FRAGMENT_POINT_ID_FORM,
  type WebFragmentContribution,
  type WebFragmentLoad,
  type WebFragmentPoint,
  type WebFragmentPointDeclaration,
  type WebFragmentProps,
  type WebFragmentText,
  type WebLoadedFragmentPoint,
  type WebTextPoint,
  webFragmentPoints,
} from "./slots";
export {
  orgSettingsNavSeat,
  type WebNavItemContribution,
  type WebNavItemViewer,
  type WebNavItemVisible,
  type WebNavSeatDeclaration,
  webNavSeats,
} from "./slots";
export {
  jobSettingsPanelSeat,
  staffSettingsTabSeat,
  WEB_TAB_ID_FORM,
  type WebTabContribution,
  type WebTabSeatDeclaration,
  webTabSeats,
} from "./slots";
export type { Edition } from "./state";
