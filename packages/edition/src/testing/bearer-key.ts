import type {
  BearerKeyExtension,
  BearerKeyPublicationAuthority,
  BearerKeyPublicationQuestion,
  BearerKeyQuestion,
  BearerKeyResolution,
} from "../slots/bearer-key";

/** The fake's shape: the extension, plus each question it was asked, in order, per question. */
export type OneBearerKeyExtension = BearerKeyExtension & {
  readonly calls: readonly BearerKeyQuestion[];
  readonly publicationCalls: readonly BearerKeyPublicationQuestion[];
};

/**
 * One Bearer key extension to register on `bearerKeyExtensionSlot`. `resolve`
 * is the test's own function over one key question — the resolution of a
 * secret it knows, `null` for one it does not — and `confirmPublicationAuthority`
 * the test's own over one publication question, `null` (refuse every key)
 * when left out; either may be asynchronous. Every key question asked is
 * pushed to `calls` and every publication question to `publicationCalls`, in
 * call order. Each call of this function returns a new plain object with its
 * own logs.
 */
export function oneBearerKeyExtension(
  resolve: (
    question: BearerKeyQuestion,
  ) => BearerKeyResolution | null | Promise<BearerKeyResolution | null>,
  confirmPublicationAuthority: (
    question: BearerKeyPublicationQuestion,
  ) => BearerKeyPublicationAuthority | null | Promise<BearerKeyPublicationAuthority | null> = () =>
    null,
): OneBearerKeyExtension {
  const calls: BearerKeyQuestion[] = [];
  const publicationCalls: BearerKeyPublicationQuestion[] = [];
  return {
    resolve: async (question) => {
      calls.push(question);
      return await resolve(question);
    },
    confirmPublicationAuthority: async (question) => {
      publicationCalls.push(question);
      return await confirmPublicationAuthority(question);
    },
    calls,
    publicationCalls,
  };
}
