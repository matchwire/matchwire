import {
  type AfterCommitHook,
  editionMetadataSlot,
  type OrgSignupIssuance,
  orgSignupAfterIssuanceSlot,
} from "@matchwire/edition";
import { loadInlineEdition, oneAfterCommitHook } from "@matchwire/edition/testing";

/**
 * The seam's test double for the signup completion's announcement
 * (`announceOrgSignupIssuance`): a fake EE module that registers its metadata
 * and the given hooks on the signup issuance's after-commit bundle. The lane boots
 * community (`edition-setup.ts`); a test that registers here restores that
 * boot with `restoreCommunityEdition` (./pair-milestones.ts) when it is done.
 */
export async function registerOrgSignupIssuanceHooks(
  hooks: readonly AfterCommitHook<OrgSignupIssuance>[],
): Promise<void> {
  await loadInlineEdition((registry) => {
    registry.register(editionMetadataSlot, { name: "test-ee", version: "0.0.0" });
    registry.register(orgSignupAfterIssuanceSlot, hooks);
  });
}

/**
 * One recording hook, registered alone: `calls` lists every announced
 * issuance in order. The hook itself is returned so a test can register it
 * again beside another through {@link registerOrgSignupIssuanceHooks}.
 */
export async function recordOrgSignupIssuances(): Promise<
  AfterCommitHook<OrgSignupIssuance> & { readonly calls: readonly OrgSignupIssuance[] }
> {
  const hook = oneAfterCommitHook<OrgSignupIssuance>();
  await registerOrgSignupIssuanceHooks([hook]);
  return hook;
}
