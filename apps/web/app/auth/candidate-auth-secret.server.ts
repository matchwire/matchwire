/**
 * Candidate-realm secret resolution, in its own dependency-free module so a
 * module that only needs the secret (the two-factor challenge cookie,
 * `candidate-two-factor-challenge.server.ts`) can import it without the
 * whole auth instance — `candidate.server.ts` re-exports it, so its public
 * surface is unchanged and no import cycle forms.
 */

export interface CandidateAuthSecretEnv {
  NODE_ENV?: string;
  MW_AUTH_SECRET_CANDIDATE?: string;
}

/**
 * Realm-scoped secret: `MW_AUTH_SECRET_CANDIDATE`, independent from the
 * staff realm's. Production refuses to boot without it; dev/test fall back
 * to a fixed local secret for zero-config local development.
 */
export function resolveCandidateAuthSecret(env: CandidateAuthSecretEnv): string {
  const secret = env.MW_AUTH_SECRET_CANDIDATE;
  if (secret !== undefined && secret !== "") return secret;
  if (env.NODE_ENV === "production") {
    throw new Error(
      "MW_AUTH_SECRET_CANDIDATE is required in production (openssl rand -hex 32) — " +
        "the candidate auth realm refuses a fallback secret outside dev.",
    );
  }
  return "mw-dev-candidate-auth-secret";
}
