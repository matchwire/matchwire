#!/usr/bin/env node
// Prints the auth base-URL pin `just dev` should export for this checkout, or
// an empty line when none is needed.
//
// better-auth resolves its base URL ONCE at init: with no pin it stays empty
// and every absolute URL it builds — the OAuth `redirect_uri` above all —
// comes out as a bare path, which providers reject (Google answers
// `Error 400: invalid_request`). Request-derived trust (requestOriginTrust)
// covers the CSRF check, not this. So the pin is required exactly when a
// social provider is configured; without one the pinless path stays the
// daily local walk, the way zero-config deploys run it.
//
// It reads only the process environment: the justfile's `dotenv-load` has
// already put the repo-root `.env` there, with shell-set variables winning.
import { fileURLToPath } from "node:url";

const OAUTH_PAIR = /^MW_OAUTH_([A-Z0-9]+)_CLIENT_(ID|SECRET)$/;

/** Providers whose id AND secret are both non-empty — the app's own env gate. */
export function configuredProviders(env) {
  const halves = new Map();
  for (const [key, value] of Object.entries(env)) {
    const match = OAUTH_PAIR.exec(key);
    if (match === null || value === "") continue;
    const [, provider, half] = match;
    halves.set(provider, (halves.get(provider) ?? new Set()).add(half));
  }
  return [...halves]
    .filter(([, set]) => set.has("ID") && set.has("SECRET"))
    .map(([provider]) => provider)
    .sort();
}

/**
 * The pin, or `""` to leave the base URL unpinned. An explicit
 * `BETTER_AUTH_URL` always wins — the operator has already answered the
 * question, including with a tunnel or proxy origin that is not localhost.
 * The pin is echoed back, not dropped: the recipe exports this output
 * unconditionally, and an explicitly-empty shell variable would shadow the
 * dev servers' own `.env` folding and erase the pin.
 */
export function devAuthBaseUrl(env, port) {
  const pinned = env.BETTER_AUTH_URL ?? "";
  if (pinned !== "") return pinned;
  if (configuredProviders(env).length === 0) return "";
  return `http://localhost:${port}`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = process.argv[2];
  if (port === undefined || !/^\d{1,5}$/.test(port)) {
    console.error("usage: dev-auth-base-url.mjs <web-port>");
    process.exit(2);
  }
  console.log(devAuthBaseUrl(process.env, port));
}
