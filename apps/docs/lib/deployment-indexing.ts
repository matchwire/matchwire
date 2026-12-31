/** Deployment identity is independent of authentication and request authority. */
export function deploymentNoindex(env: Record<string, string | undefined>): boolean {
  if (env.RAILWAY_ENVIRONMENT_NAME && env.RAILWAY_ENVIRONMENT_NAME !== "production") return true;
  if (env.MW_DEPLOYMENT_ENV) return env.MW_DEPLOYMENT_ENV !== "production";
  // Missing values preserve existing production builds and self-hosted installs.
  return env.NODE_ENV === "development";
}
