/** Only a mixed request offers a choice. Keep identity and renewal if requested. */
export function consentOptions(eligible: readonly string[]) {
  const read =
    eligible.some((scope) => scope.endsWith(":read")) &&
    eligible.some((scope) => scope.endsWith(":write"))
      ? eligible.filter(
          (scope) =>
            scope.endsWith(":read") ||
            ["openid", "profile", "email", "offline_access"].includes(scope),
        )
      : null;
  return { full: eligible, read };
}

/**
 * The checkbox that adds the acts to an approval. A cleared checkbox sends
 * nothing, so an approval without this field grants the views alone.
 */
export const CONSENT_ACT_FIELD = "act";
