/**
 * The hosts a browser reaches this deployment on, read at BUILD time for
 * React Router's `allowedActionOrigins`.
 *
 * Every deployed environment sits behind a TLS-terminating proxy (Railway)
 * and the app's server (server.ts) carries no proxy trust, so it sees each
 * request as `http://<host>` while the browser's Origin header says
 * `https://<host>`. React Router compares the two ORIGINS, scheme included,
 * before running any UI-route action and refuses a mismatch as a forged
 * submission — 400 on every form, sign-in first — unless the Origin's HOST is
 * allowed. The host match is the substance (the better-auth realms hold the
 * same posture in `app/auth/request-origin.server.ts`), so the allowlist is
 * the deployment's OWN public hosts and nothing wider: never a shared
 * platform wildcard, which would trust every tenant of that platform.
 *
 * The hosts come from the pins a deployment already states:
 * `BETTER_AUTH_URL` / `MW_PUBLIC_WEB_URL` (the public web origin, set by
 * matchwire-infra and by self-hosters behind a proxy) and Railway's own
 * `RAILWAY_PUBLIC_DOMAIN` (the host of THIS environment — the one pin a PR
 * environment holds, since it clones dev's `BETTER_AUTH_URL`). Railway
 * passes service variables into Docker builds only through declared ARGs
 * (`docker/Dockerfile`), and turbo hashes them (`apps/web/turbo.json`). With
 * none set — most CI builds, self-host builds without a proxy — the list is
 * empty and the framework keeps its strict same-origin rule, which is exactly
 * right for a server that is reached directly. (CI's db-int build pins one
 * placeholder origin so its integration test has a host to exercise.)
 */

/** `host[:port]` — DNS names, IPv4, or bracketed IPv6; nothing else. */
const HOST_PATTERN =
  /^(?:[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?|\[[0-9a-fA-F:]+\])(?::\d{1,5})?$/;
/** The highest TCP port; `HOST_PATTERN` alone admits up to 99999. */
const MAX_TCP_PORT = 65535;

const ORIGIN_VARIABLES = ["BETTER_AUTH_URL", "MW_PUBLIC_WEB_URL"] as const;
const HOST_VARIABLES = ["RAILWAY_PUBLIC_DOMAIN"] as const;

function hostOfOrigin(value: string | undefined): string | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    return url.host.toLowerCase();
  } catch {
    return undefined;
  }
}

function hostOfHost(value: string | undefined): string | undefined {
  const host = value?.trim().toLowerCase();
  if (host === undefined || host === "" || !HOST_PATTERN.test(host)) return undefined;
  const port = /:(\d{1,5})$/.exec(host)?.[1];
  if (port !== undefined && Number(port) > MAX_TCP_PORT) return undefined;
  return host;
}

/**
 * The deduplicated public hosts stated by `env`, in a stable order
 * (origin pins first, then the platform host). Malformed values are dropped
 * rather than thrown: a build must never mint an allowlist entry out of
 * garbage, and never fail over one.
 */
export function actionOriginHosts(env: Record<string, string | undefined>): string[] {
  const hosts: string[] = [];
  for (const name of ORIGIN_VARIABLES) {
    const host = hostOfOrigin(env[name]);
    if (host !== undefined && !hosts.includes(host)) hosts.push(host);
  }
  for (const name of HOST_VARIABLES) {
    const host = hostOfHost(env[name]);
    if (host !== undefined && !hosts.includes(host)) hosts.push(host);
  }
  return hosts;
}
