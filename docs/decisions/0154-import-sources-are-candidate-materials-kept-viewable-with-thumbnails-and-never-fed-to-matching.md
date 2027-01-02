# 0154 — Import sources are candidate materials: kept viewable with thumbnails, never fed to matching

Status: Accepted (2026-08-06)

## Context

Sources a candidate imports (resume PDFs, portfolio URLs) were treated as
spent fuel: after extraction grew a draft, the row degraded to a
label+status line with a delete control — no preview, no re-open, no
download — while the original object stayed in storage. Deleting the row
deleted only the DB row and left the S3 object behind. Yet the material's real form holds information the
structured profile cannot carry — layout, typography, the craft of
presentation — which is exactly what candidates in presentation-driven
professions (designers, writers, researchers) are judged on, and what
recruiters ask to see.

## Decision

Import sources are the candidate's **materials** (Materials) — durable viewing
assets, not extraction fuel:

1. **A materials shelf, with worker-rendered thumbnails.** The candidate
   face lists sources as cards (thumbnail + name + import date + status);
   the owner can re-open and download the original any time. Thumbnails are
   grown by a second, independent queue lane (`profile_import:render_thumbnail`,
   `thumbnail_ref`/`thumbnail_status` on `profile_import_sources`, written
   only by the choke): PDFs render page 1 via the already-bundled unpdf +
   `@napi-rs/canvas`; URLs are screenshotted by playwright-core driving an
   image-bundled Chromium (apk `chromium` + `font-noto-cjk` in the worker
   image — self-hosted, never an external screenshot service, ADR-0050)
   whose only way out is a network gate of the capture's own (a loopback
   forward proxy, `packages/jobs/src/thumbnail-browser-network.ts`): every
   connection the browser opens — the navigation, each redirect hop,
   subresources — is checked there by `assertFetchableUrl`, its name is
   resolved once, every resolved address passes the same rules, and the
   connection goes to a checked address. The browser resolves no name itself
   and sends no WebRTC UDP around the gate. The capture's context also aborts
   a request whose written form the guard refuses, and closes outright the
   lanes its routing does not see (Service Workers disabled, WebSocket
   connections blocked, downloads refused). A
   thumbnail is decoration: `failed` falls back to a file-kind icon and the
   shelf keeps working storage-less.
2. **Materials never feed matching.** The original object, the thumbnail,
   and the extracted full text are permanently excluded from matching,
   embeddings, RAG, and judging inputs. Matching reads the profile only;
   extraction at import time proposes drafts for human review and nothing
   else. This is a trust boundary stated in the product UI, not an
   implementation accident.
3. **Deletion is object-first and fail-closed.** Deleting a material
   deletes its stored objects (original + thumbnail) BEFORE the row; an
   object-delete failure keeps the row and surfaces a retryable error —
   never a silent orphan (the `erasePerson` edge posture, which now also
   collects `thumbnail_ref`). The worker's nightly
   `storage:sweep_unnamed_files` (ADR-0092) deletes a file that still ends up
   on no row.

4. **Keep a selected file private when registering it.** A candidate can
   keep the original through a connected client. The client sends one file
   using standard Base64. The server checks its format, assigns a fresh
   storage key and keeps the supplied name only as a label. A URL or paste
   cannot preserve the original. A signed upload link would grant access
   outside the connection. Never put file bytes in a job or database row.
   If a write fails before commit, delete the new object. A lost commit
   response could mean the row exists, so leave cleanup to the sweep in
   that case. Without storage, only JSON Resume can become a draft directly.

Registration grants no access. Candidates control disclosure separately
under ADR-0159.

## Consequences

- The worker image grows by a bundled Chromium + CJK font (~130 MB); the
  cost is confined to `apps/backend/Dockerfile`, and an unstable alpine
  Chromium can swap to a debian base without touching job code (the
  executable path is env-driven).
- `getDownloadUrl` gains its first consumer, establishing the authorized
  presigned-GET pattern (owner-scoped resource route, short TTL) that the
  follow-up disclosure phase will reuse for the employer viewer.
- The materials shelf becomes the candidate face of the import tray; the
  employer trays keep the plain rail (different table, different value).
