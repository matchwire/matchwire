/** The token columns of an account row that keeps nothing a provider returned. */
export const NULL_TOKEN_COLUMNS = {
  accessToken: null,
  refreshToken: null,
  idToken: null,
  accessTokenExpiresAt: null,
  refreshTokenExpiresAt: null,
  scope: null,
};

/** A value in every token column, as a row from an earlier release can hold. */
export const FILLED_TOKEN_COLUMNS = {
  accessToken: "earlier-access-token",
  refreshToken: "earlier-refresh-token",
  idToken: "earlier-id-token",
  accessTokenExpiresAt: new Date(0),
  refreshTokenExpiresAt: new Date(0),
  scope: "openid",
};
