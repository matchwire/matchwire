const FULL_COMMIT = /^[0-9a-f]{40}$/;

/**
 * The commit this process was deployed from, or `null` when the deployment
 * does not say. `MW_DEPLOYED_COMMIT` wins when it is set at all — even empty,
 * which is how an operator withholds the value — and Railway's own
 * `RAILWAY_GIT_COMMIT_SHA` is read only when it is absent. Anything but a full
 * lowercase SHA-1 is `null`: an environment value never reaches a response
 * as-is, and a malformed first variable does not fall through to the second.
 */
export function deployedCommit(env: Record<string, string | undefined>): string | null {
  const value = env.MW_DEPLOYED_COMMIT ?? env.RAILWAY_GIT_COMMIT_SHA;
  return value !== undefined && FULL_COMMIT.test(value) ? value : null;
}

type HealthAnswer = { status: number; headers: Record<string, string>; body: string };

/** The path the server answers itself, before Next sees the request. */
export function isHealthRequest(url: string | undefined): boolean {
  return (url ?? "").split("?", 1)[0] === "/api/health";
}

/**
 * The deployment's identity, kept out of caches and search indexes in every
 * environment. HEAD carries the GET headers; the caller drops the body.
 */
export function healthAnswer(method: string | undefined, commit: string | null): HealthAnswer {
  const headers = { "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex" };
  if (method !== "GET" && method !== "HEAD")
    return { status: 405, headers: { ...headers, Allow: "GET, HEAD" }, body: "" };
  return {
    status: 200,
    headers: { ...headers, "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({ status: "ok", commit }),
  };
}
