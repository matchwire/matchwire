const SECOND_MS = 1000;

/** In its own file so that neither Google connector imports the other. */
export function expiryFrom(expiresIn: number | undefined): Date | null {
  return expiresIn === undefined ? null : new Date(Date.now() + expiresIn * SECOND_MS);
}
