# 0050 — Object storage backends: an S3-compatible server (self-host) + Railway Buckets (managed)

Status: Accepted (2026-06-27), amended 2026-11-13 — the self-host half named one
server, MinIO, which ended free container distribution; the half that was ever a
decision is "any S3-compatible server", and the dev stack's concrete choice is
SeaweedFS (ADR-0192)

## Context

Object storage is behind an S3-compatible API for portability and
self-hostability (ADR-0030). This ADR pins the concrete backends — managed and
self-host — that sit behind that API.

## Decision

Use **S3-compatible object storage** for resume PDFs and attachments, via the
standard S3 API (`@aws-sdk/client-s3`) in `@matchwire/storage`. The S3 API is the
portable lingua franca, so the same client/code works everywhere:

- **Self-host**: any S3-compatible server the operator runs. The self-host
  release stack (`docker/compose.yaml`) bundles none — the operator points
  `S3_*` at a server they already have, and storage is feature-gated off while
  those values are unset. The development stack (`compose.yaml`, ADR-0055) does
  bundle one, so `just up` gives a contributor a working store and the VRT lane
  a real server to shoot the configured faces against; which server that is
  follows from availability rather than from this decision, and the pin is
  ruled by ADR-0192.
- **Managed**: **Railway Buckets** — Railway's native, S3-compatible object store
  (GA 2025-09). It keeps storage on the same platform as the rest of the stack
  (ADR-0047), isolates per environment, and bills $0.015/GB-month with free S3
  operations and egress (attractive for repeatedly-served resume PDFs). Because the
  app speaks the plain S3 API, switching to Cloudflare R2 / Backblaze B2 / AWS S3
  later is a config change (endpoint + credentials), not a code change.

A store call that fails — a read, a write, a delete or a listing — throws one
error type, `StorageError`, whose sentence is the operation and a closed word:
`storage get failed (store_404, NoSuchKey)`. The word is `store_<status>`,
followed by the store's error name when that is letters and digits alone;
`store_unreachable` with the runtime's error code or `timeout` when no answer
came or the body was cut; `store_no_body`; or `store_unknown`. The error
carries nothing of what the client threw, as a message, a field or a cause: a
store writes its own sentence into the error it answers with and may name the
bucket and the key there, the key names a person's or organization's id and
the original file name, and a caller's log line, a queue row and the error
report copy an exception's message as written (ADR-0020). A caller that needs
to tell failures apart reads `operation` and `word`; the key it still holds.

## Alternatives considered

- **Naming one self-host server in this decision**: what this ADR can promise is
  the API, not a vendor. A server named here becomes a second place to correct
  when that vendor changes how it distributes, which is exactly what happened.
- **Cloudflare R2 / Backblaze B2 / AWS S3**: valid S3-compatible managed stores,
  kept as drop-in fallbacks. Railway Buckets wins on platform consolidation
  (ADR-0047) and free egress; R2 / B2 also offer free egress if we leave Railway.
- **Railway volumes**: block storage, not an object store with signed URLs.
- **Provider-locked SDKs**: would fork managed vs self-host; the S3 API avoids that.

## Consequences

- `@matchwire/storage` uses an S3 client (`@aws-sdk/client-s3`); the env surface
  is S3 endpoint + bucket + access key/secret.
- One portable storage abstraction across self-host and managed.
- Managed storage is **Railway Buckets**, swappable for R2 / B2 / S3 via the S3 API
  if its durability track record (new as of 2025-09) ever proves insufficient.
- `@matchwire/storage` is wired: the import tray uploads candidate resume
  documents under `imports/<personId>/…` (objects created before the switch
  to person-scoped storage keep their `imports/<organizationId>/<personId>/…`
  keys) and the employer import uploads company/job documents
  (`imports/org/…`);
  the jobs workers re-read by key, and `erasePerson`'s non-DB erasure edge
  deletes a person's stored objects on erasure (ADR-0092). When staff remove a
  document from the employer's tray, the server deletes the row and then its
  file; the nightly run of ADR-0092 deletes a file that no row names, a
  company's included. `uploadFile` takes the column that will hold the key, one
  of `STORED_FILE_COLUMNS`, which is the list that the nightly run reads. Every
  file importing the package must be a declared writer in
  `NON_DB_PII_STORE_CLASSIFICATION` (the repo-scan PR gate). An earlier audit found no consumers. Both import flows now use the package.
