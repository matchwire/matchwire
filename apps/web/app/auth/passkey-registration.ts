/**
 * What the server and the security tab share about a candidate's passkey
 * registration (docs/decisions/0273). A registration is let through only for
 * a session whose person proved who they are a moment ago; the realm's
 * before-hook refuses the rest with the code below, and the settings read
 * tells the tab which face to draw.
 */

/**
 * How a passkey registration by the request's session stands: `ready` lets it
 * through now, `password` asks a password holder for the current password
 * first, and `signInAgain` tells a person with no password to sign in again.
 */
export type PasskeyRegistration = "ready" | "password" | "signInAgain";

/** The code a registration endpoint answers a session that is not recent with. */
export const SESSION_NOT_RECENTLY_VERIFIED_CODE = "SESSION_NOT_RECENTLY_VERIFIED";
