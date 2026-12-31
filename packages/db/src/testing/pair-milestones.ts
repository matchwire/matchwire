import {
  type AfterCommitHook,
  editionMetadataSlot,
  loadEdition,
  type PairMilestone,
  type SelectionCommit,
  selectionAfterCommitSlot,
  pairMilestoneAfterCommitSlot,
} from "@matchwire/edition";
import {
  loadInlineEdition,
  oneAfterCommitHook,
  resetEditionState,
} from "@matchwire/edition/testing";

/**
 * The seam's test double for the five outermost writers' announcements
 * (`announcePairMilestone`): a fake EE module that registers its metadata and
 * the given hooks on the pair-milestone after-commit bundle. The lane boots
 * community (`edition-setup.ts`); a test that registers here restores that
 * boot with {@link restoreCommunityEdition} when it is done.
 */
export async function registerPairMilestoneHooks(
  hooks: readonly AfterCommitHook<PairMilestone>[],
): Promise<void> {
  await loadInlineEdition((registry) => {
    registry.register(editionMetadataSlot, { name: "test-ee", version: "0.0.0" });
    registry.register(pairMilestoneAfterCommitSlot, hooks);
  });
}

/** One recording hook, registered alone: `calls` lists every announced milestone in order. */
export async function recordPairMilestones(): Promise<{
  readonly calls: readonly PairMilestone[];
}> {
  const hook = oneAfterCommitHook<PairMilestone>();
  await registerPairMilestoneHooks([hook]);
  return hook;
}

/** Record the internal facts from the same writers that the Web and MCP tests exercise. */
export async function recordSelectionCommits(
  onTestFinished: (restore: () => Promise<void>) => void,
  options: {
    milestone?: AfterCommitHook<PairMilestone>;
    after?: AfterCommitHook<SelectionCommit>;
  } = {},
) {
  const hook = oneAfterCommitHook<SelectionCommit>();
  onTestFinished(restoreCommunityEdition);
  await loadInlineEdition((registry) => {
    registry.register(editionMetadataSlot, { name: "test-ee", version: "0.0.0" });
    registry.register(selectionAfterCommitSlot, options.after ? [hook, options.after] : [hook]);
    if (options.milestone) registry.register(pairMilestoneAfterCommitSlot, [options.milestone]);
  });
  return hook.calls;
}

/** Back to the lane's decided edition: community, pinned with an empty env. */
export async function restoreCommunityEdition(): Promise<void> {
  resetEditionState();
  await loadEdition({ env: {} });
}
