# 0030 — Object storage: S3-compatible API

Status: Accepted (2026-06-27)

## Context

Resume PDFs and attachments need durable object storage. matchwire is
self-hostable (the AGPL self-host thesis), so the storage layer has to work
identically in the managed deployment and in a self-hosted stack, with no
provider lock-in that the managed track can keep but a self-hoster can't.

## Decision

**Store resume PDFs and attachments behind an S3-compatible API.** The S3 API is
the portable lingua franca for object storage, so the same client and code paths
work everywhere — managed and self-host — and the concrete backend becomes a
configuration choice (endpoint + credentials), not a code change. Signed
upload/serve URLs come from the S3 API, so access control stays portable too.

The concrete managed and self-host backends are pinned in ADR-0050.

## Alternatives considered

- **A provider-proprietary blob store**: first-party convenience on one
  platform, but it is not portable or self-hostable — a self-hoster can't run
  it, which forks managed vs self-host.
- **Local disk on the app container**: simplest, but it breaks the moment there
  is more than one instance (no shared state) and isn't durable across
  redeploys.
- **Supabase Storage**: only sensible if Supabase were the DB; we use Neon
  (ADR-0029).

## Consequences

- One portable storage abstraction across self-host and managed; switching the
  concrete store is a config change, not a rewrite.
- Access control is app-level over signed URLs (hand the URL only to authorized
  users, or proxy the download behind an auth check).
- The concrete backend (managed + self-host) is decided in ADR-0050.
