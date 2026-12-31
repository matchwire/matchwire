/**
 * What both realms store in the token columns of an account row: nothing
 * (docs/decisions/0098). A provider proves who signed in, and the product
 * never calls it again, so its tokens would be credentials that nobody uses.
 *
 * The account hooks return these nulls as `data`. better-auth merges a hook's
 * `data` over the values it was about to write, so a field left out of the
 * return would still be stored.
 */
export const NO_PROVIDER_TOKENS = {
  accessToken: null,
  refreshToken: null,
  idToken: null,
  accessTokenExpiresAt: null,
  refreshTokenExpiresAt: null,
  scope: null,
};
