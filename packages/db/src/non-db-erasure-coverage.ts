import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

/**
 * DB-external counterpart of `erasure-coverage.ts` (ADR-0092): person data
 * also lives OUTSIDE `schema.ts` — stored resume objects in S3,
 * rate-limit counters in Redis, operational telemetry — and erasure
 * completeness must be structural there too. Every DB-external store gets a
 * posture in {@link NON_DB_PII_STORE_CLASSIFICATION}, and the repo-scan gate
 * (`findNonDbWriterGaps` over `scanNonDbStoreWriters`, run as a DB-free unit
 * test on every PR) fails any source file that imports a scanned store
 * client without being declared as one of a store's writers — a new
 * DB-external write path cannot merge without its posture argued in review.
 */

const NON_DB_PII_STORE_POSTURES = [
  /** `erasePerson` reaches the store synchronously through a `NonDbErasureEdges` edge, inside the erasure transaction. */
  "erased_in_erase_person",
  /**
   * The erasure transaction enqueues the deletion and the worker runs it after the commit:
   * tried again until it succeeds, and counted every morning once its attempts are spent.
   */
  "erased_by_queued_job",
  /** Person-adjacent residue exists but every entry carries a short TTL and is not addressable per person — it expires, never accumulates. */
  "ttl_bounded_residual",
  /** The client code exists but has zero production callers; the FIRST wiring PR must reclassify the store (the gate forces the edit). */
  "unwired_no_writes",
  /** Data leaves for an operational backend (telemetry, embeddings API, backups) — deletion is a retention/DPA/runbook matter, not a code edge. */
  "operational_retention",
  /** The store holds organization/business data with no person reference. */
  "no_person_data",
] as const;

export type NonDbPiiStorePosture = (typeof NON_DB_PII_STORE_POSTURES)[number];

export interface NonDbPiiStoreClassification {
  posture: NonDbPiiStorePosture;
  /** What the store physically is and where person data can appear in it. */
  store: string;
  /** Why the posture is honest: the erasure edge, the TTL bound, the DPA/runbook, or the absent person axis. */
  rationale: string;
  /**
   * Repo-relative source files allowed to import a scanned store client
   * ({@link SCANNED_CLIENT_MODULE_PATTERN}). The gate diffs the real repo
   * scan against the union of these lists — a file may appear under
   * several stores (one module can write more than one). Operational stores
   * whose clients the scanner cannot see declare none.
   */
  writers: readonly string[];
}

/**
 * Every known DB-external store that can hold person data, by stable name.
 * A new store (or the first production wiring of an `unwired_no_writes`
 * one) must be added/reclassified here — with its posture argued in review —
 * before the writing file can merge (the repo-scan gate enforces it).
 */
export const NON_DB_PII_STORE_CLASSIFICATION: Record<string, NonDbPiiStoreClassification> = {
  // The import tray uploads candidate resume documents under
  // `imports/<personId>/<name>` — objects stored before the tray dropped its
  // organization axis keep their older `imports/<organizationId>/<personId>/`
  // keys. The row's `ref` is the key canon, and shelf thumbnails
  // live under the same prefix's `thumbnails/` segment with `thumbnail_ref`
  // as their canon. erasePerson's
  // deleteStoredObjects edge deletes every stored object named by the
  // person's `profile_import_sources` refs inside the erasure transaction
  // (fail-closed). The extraction worker only re-reads by key.
  s3_import_objects: {
    posture: "erased_in_erase_person",
    store:
      "S3 objects holding candidate-uploaded resume documents + shelf thumbnails (import tray)",
    rationale:
      "deleted via the NonDbErasureEdges.deleteStoredObjects edge, ref-driven, in-transaction",
    writers: [
      "apps/web/app/erasure-edges.server.ts",
      "apps/web/app/import-tray.server.ts",
      "packages/jobs/src/register-material-file.ts",
      // Employer-side READ of the same store (ADR-0159): the room's
      // recorded material open route presigns stored originals — key-driven
      // off the rows the erasure edge already deletes; writes no objects.
      "apps/web/app/candidates.server.ts",
      // The self-export archive streams the stored originals' bytes into the
      // candidate's own zip — same store, read-only, key-driven.
      "apps/web/app/export-archive.server.ts",
      // Reads only the store client's error type, to name a failed read-back
      // in the worker's own sentence; reads and writes no object.
      "packages/jobs/src/import-source-shared.ts",
      "packages/jobs/src/process-import-source.ts",
      // Renders + uploads the row's thumbnail object (and deletes it again
      // when the settle loses to a concurrent row delete) — same store.
      "packages/jobs/src/render-import-thumbnail.ts",
      // The nightly run: deletes the originals and thumbnails that no column
      // names 24 hours after their upload — left by a failed delete, a failed
      // save or a dead process, an erased person's included. A new column that
      // names a person's file joins `STORED_FILE_COLUMNS` beside the erasure's
      // collection.
      "packages/jobs/src/stored-file-sweep.ts",
    ],
  },
  // The avatar store holds TWO objects per person under
  // `avatars/<personId>/<name>`: the candidate-uploaded original
  // (`persons.avatar_ref` is its key canon — delivered back to its owner
  // only, ADR-0157) and the worker-rendered employer-display raster
  // (`persons.avatar_display_ref`, the only object employer surfaces
  // presign, ADR-0158). NULL = the initials chip. erasePerson's
  // deleteStoredObjects edge deletes both ref-named objects inside the
  // erasure transaction (fail-closed); replaced objects and rasters that lost
  // the settle race are best-effort-deleted at swap/settle time, and the
  // nightly run deletes the ones that stay.
  s3_avatar_objects: {
    posture: "erased_in_erase_person",
    store:
      "S3 objects holding candidate avatar images (self-display originals + employer-display rasters)",
    rationale:
      "deleted via the NonDbErasureEdges.deleteStoredObjects edge, ref-driven, in-transaction",
    writers: [
      "apps/web/app/avatar.server.ts",
      // Reads only the isStorageConfigured feature gate (the account tab's
      // upload UI degrade); declared because the gate is
      // file-granular on purpose (the job-new.tsx posture).
      "apps/web/app/routes/api-settings-account.tsx",
      // The staff twin: the same feature-gate read for the staff
      // account tab's degrade flag — the avatar writes themselves go
      // through avatar.server.ts's person-scope chokes.
      "apps/web/app/routes/api-org-settings-account.tsx",
      "apps/web/app/erasure-edges.server.ts",
      // Renders + uploads the employer-display raster (and deletes it again
      // when the settle loses to a concurrent swap/erasure) — same store.
      "packages/jobs/src/render-avatar-display.ts",
      // The same nightly run: deletes the `avatars/` objects that neither
      // `persons.avatar_ref` nor `avatar_display_ref` names.
      "packages/jobs/src/stored-file-sweep.ts",
    ],
  },
  // Employer import uploads live under `imports/org/<organizationId>/…` with
  // NO person identifier in key or content addressing — organization-owned
  // working material about the company/job (the organization_import_sources
  // DB posture, deliberately not generalized with the person tray).
  s3_org_import_objects: {
    posture: "no_person_data",
    store: "S3 objects holding employer-uploaded company/job documents (org import tray)",
    rationale:
      "org-owned keys (`imports/org/…`), no person identifier; mirrors organization_import_sources' no_person_data",
    writers: [
      "apps/web/app/company-import.server.ts",
      // Reads only the isStorageConfigured feature gate (upload UI degrade);
      // declared because the gate is file-granular on purpose.
      "apps/web/app/routes/job-new.tsx",
      // The same error-type read as on the candidate tray's store above.
      "packages/jobs/src/import-source-shared.ts",
      "packages/jobs/src/process-org-import-source.ts",
      // The same nightly run: deletes the documents that
      // `organization_import_sources.ref` does not name 24 hours after their
      // upload.
      "packages/jobs/src/stored-file-sweep.ts",
    ],
  },
  // better-auth's built-in limiter counters (`rateLimit.customStorage`):
  // IP/route-keyed, short fixed windows, not addressable per person.
  redis_auth_rate_limit: {
    posture: "ttl_bounded_residual",
    store: "Upstash Redis better-auth rate-limit counters (both realms)",
    rationale: "IP/route-keyed short-TTL counters; no per-person address to erase",
    writers: ["apps/web/app/auth/secondary-storage.server.ts"],
  },
  // Application-tier limiters via `createRateLimiter` (ADR-0031): keys are
  // IP addresses, coarse route buckets or, on the backend's bearer routes, a
  // digest of a presented credential (`cred:` + 32 characters of a prefixed
  // SHA-256, ADR-0277), all with sliding-window TTLs. The digest is not the
  // hash the credential store keeps and names no person, so no counter can
  // be found from a person. The web app's feature limiters are all built in
  // rate-limit-fail-open.server.ts.
  redis_app_rate_limit: {
    posture: "ttl_bounded_residual",
    store:
      "Upstash Redis application rate-limit counters (web feature limiters + backend API limiter)",
    rationale:
      "IP-, route- or credential-digest-keyed sliding-window counters with short TTLs; no per-person address to erase",
    writers: [
      "apps/backend/src/ratelimit.ts",
      "apps/web/app/auth/org-signup.server.ts",
      "apps/web/app/rate-limit-fail-open.server.ts",
    ],
  },
  // Keep prompt and output recording opt-in and out of production with third-party
  // tracing. Redact content before export and follow the operations runbook for manual
  // deletion.
  langfuse_otlp_traces: {
    posture: "operational_retention",
    store: "Langfuse/OTLP trace backend (gen_ai spans via @matchwire/observability)",
    rationale:
      "Telemetry redacts content by default. Recording inputs and outputs requires opt-in. See docs/llm-ops-runbook.md for manual deletion.",
    writers: [],
  },
  // Sentry events: every init wires the fail-closed hooks of
  // `@matchwire/observability/scrub-hooks` as beforeSend,
  // beforeSendTransaction and beforeEnvelope, which run
  // `scrubSentryEvent` / `scrubSentryEnvelope`: request-derived content is
  // reduced to an allow-list, every URL to scheme, host and path — a path
  // segment that carries a secret replaced by its name in the route pattern,
  // record ids kept — the record of a call to another host (webhook, push,
  // storage, import) to the destination's scheme and host with no path, the
  // text of a failed statement to the statement
  // without its arguments, a model call's error and every exception chained
  // beneath it to type and stack without their text (the provider's wording,
  // or a copy of its answer), the string written for an element of the page
  // to its tag, id and classes, without its attributes, and the trace record
  // of a server's envelope header to the init's own values and the received
  // values whose shape is closed. An event the scrub
  // throws on is dropped and one report of constants is sent instead, and the
  // event the SDK substitutes when its own processing of an event throws is
  // scrubbed at the envelope exit, so no unscrubbed event leaves; retention is
  // the Sentry project's rolling window.
  sentry_events: {
    posture: "operational_retention",
    store: "Sentry error events (web/backend/mcp projects)",
    rationale:
      "beforeSend and beforeSendTransaction call scrubSentryEvent. If scrubbing fails, they drop the event and report only constants. beforeEnvelope scrubs SDK replacements again. Paths retain record IDs, but external calls retain only the destination scheme and host. AI_* exceptions and their causes keep types and stacks without provider text. The provider applies rolling retention.",
    writers: [],
  },
  // Inference requests can carry profile, job, conversation and import text. Track
  // provider imports as external writers even when the send happens behind `modelFor`. A
  // new provider or a direct SDK import must receive its own erasure review (ADR-0018).
  anthropic_messages_api: {
    posture: "operational_retention",
    store:
      "Anthropic Messages API (LLM inference via @ai-sdk/anthropic; role→model routing through modelFor, ADR-0018)",
    rationale:
      "sent inference inputs — profile, job posting, job brief, message bodies, private conditions (undisclosed terms), imported-document extraction text, search query text — are not retroactively deletable; provider terms commit API inputs/outputs are not used for training, and deletion is governed by the provider DPA/data-usage terms (privacy policy art. 6 backing)",
    writers: ["packages/agent/src/model.ts"],
  },
  // Embedding requests can carry resume text. The provider offers no retrieval path for
  // past inputs, so rely on the provider's data handling terms. Revisit this
  // classification if the embedding path changes.
  openai_embeddings_api: {
    posture: "operational_retention",
    store: "OpenAI embeddings API (chunk texts sent for text-embedding-3-large)",
    rationale:
      "sent chunks are not retroactively deletable; governed by provider DPA/data-usage terms",
    writers: ["packages/rag/src/embed.ts"],
  },
  // The SMS tap (ADR-0213), first wired by phone verification: on
  // every real send the destination E.164 number and the message body (a
  // short-lived 6-digit code, or a reminder line with a start time) leave for the provider's
  // own message log. Twilio's documents
  // (read 2026-12-15) give an API that deletes one message by its id
  // (https://www.twilio.com/docs/messaging/api/message-resource) and no date
  // by which a record is gone on its own: one older than 13 months leaves the
  // log but can still be exported
  // (https://www.twilio.com/en-us/changelog/messaging-data-availability-updated-to-13-months).
  // The API refuses a message Twilio is still processing
  // (https://www.twilio.com/docs/api/errors/20009), so an erasure that called
  // it would fail for a person who has just received a code. Instead the
  // erasure, and the closing of a candidate account, enqueue one
  // `sms:delete_provider_record` job per message in their own transaction
  // (`enqueueSmsRecordDeletions`), from the ids in `sms_deliveries` and
  // `sms_code_sends` and from nothing else. What no job reaches: the copy of
  // a deleted body in Twilio's backups, up to 30 days; a message the
  // recipient sent back, whose id this side never had; a sent message
  // whose id is on no row when the erasure reads them (accepted just as the
  // erasure committed, or its answer or its receipt lost); and a job whose
  // attempts are spent, until an operator reschedules it.
  twilio_messages_api: {
    posture: "erased_by_queued_job",
    store: "Twilio Messages API (SMS delivery via @matchwire/sms, plain fetch — ADR-0213)",
    rationale:
      "erasure and the closing of a candidate account enqueue one sms:delete_provider_record job per message id this database holds, and the worker deletes the provider's record of that message (destination number and body); not reached: the provider's backups (up to 30 days), messages the recipient sent back, a sent message whose id is on no row when the erasure reads them, and a job whose attempts are spent until an operator reschedules it",
    writers: [
      "apps/web/app/auth/candidate-two-factor-sms.server.ts",
      "apps/web/app/phone.server.ts",
      // sms-channel.ts and the MCP tools import ONLY the
      // configured-predicate (`isSmsConfigured`) to hide/show the
      // capability; deliver-sms.ts is the reminder's real send surface — destination numbers
      // and reminder bodies leave through
      // it. Declared here because the sweep's unit is the value-import.
      "packages/db/src/sms-channel.ts",
      // The delivery-status ledger writer imports ONLY the pure
      // status vocabulary and its rank from the tap — no send surface, no
      // number — and is declared for the same value-import reason.
      "packages/db/src/sms-delivery.ts",
      // The backend mounts the receiver at the tap's route constant and the
      // receiver reads the tap's pure parse/auth helpers — value-imports
      // with no send surface, declared for the same reason.
      "apps/backend/src/app.ts",
      "apps/backend/src/twilio-sms-status-webhook.ts",
      "packages/jobs/src/deliver-sms.ts",
      // Deletes one message's record by its id; sends nothing.
      "packages/jobs/src/delete-sms-record.ts",
      "packages/mcp/src/notification-preference-tools.ts",
    ],
  },
  // Every mail matchwire sends — auth mail from the web server, notification
  // mail from the worker — leaves through nodemailer for the service
  // `MW_SMTP_URL` names. The operator chooses that service, so the entry
  // names none. What one such service states, Resend (read 2026-12-15): the
  // mail and its log are kept 30 days on every plan but Enterprise, backups
  // 7 days, and no API or dashboard setting deletes one sent mail — support
  // does, for an erasure request that lists the mail ids
  // (https://resend.com/security/gdpr). Its suppression list is a second
  // place: it holds a refused address in plain form until someone removes it
  // (https://resend.com/docs/dashboard/emails/email-suppressions).
  // Erasure removes this side's way in: `email_deliveries.message_id` and
  // `smtp_response` are set to NULL.
  smtp_provider_mail_log: {
    posture: "operational_retention",
    store:
      "Delivery log of the mail service MW_SMTP_URL names (recipient address, subject, body — an auth mail's body carries a one-time link), and the suppression list that service keeps",
    rationale:
      "kept under the mail service's own retention and contract; erasure deletes nothing there — it clears the receipt (Message-ID, SMTP reply) that names the mail's log entry from the rows this database keeps",
    writers: ["apps/web/app/auth/mailer.server.ts", "packages/jobs/src/deliver-email.ts"],
  },
  // A Web Push goes to the relay the browser's vendor runs, at the endpoint
  // the browser handed over. The text is encrypted to the device's key, so
  // the relay holds ciphertext, for at most the message's TTL — web-push's
  // default, four weeks, as deliver-push.ts sets none. The subscription rows
  // go with the person (CASCADE), so nothing is sent after erasure.
  web_push_services: {
    posture: "operational_retention",
    store:
      "Browser vendors' Web Push relays (the subscription endpoint and the encrypted notification payload, until the device takes it)",
    rationale:
      "a payload encrypted to the device's key waits at the relay for at most its TTL (four weeks) under the vendor's terms, with no deletion edge; erasure removes the subscription, so no later push reaches the endpoint",
    writers: ["packages/jobs/src/deliver-push.ts"],
  },
  // TEI uses the OpenAI-compatible client with a self-hosted base URL. Reassess retention
  // when production calls it. Adding a caller may not add a provider import, so import
  // scanning alone cannot detect that change.
  tei_self_hosted_inference: {
    posture: "unwired_no_writes",
    store:
      "Self-hosted TEI inference server (OpenAI-compatible /v1/embeddings + /rerank endpoints dialed by packages/rag/src/tei.ts, ADR-0024)",
    rationale:
      "The self-hosted inference design has zero production callers. If production starts sending text, reassess this store against the actual send path and verify that no external service retains it.",
    writers: ["packages/rag/src/tei.ts"],
  },
  // Managed Postgres (Neon) backups/PITR hold pre-erasure snapshots until
  // the provider's retention rotation lapses them.
  postgres_backups: {
    posture: "operational_retention",
    store: "Managed Postgres (Neon) backups / point-in-time-restore history",
    rationale:
      "provider retention rotation ages out pre-erasure snapshots; no in-repo deletion edge exists",
    writers: [],
  },
};

/**
 * Include both provider packages and direct clients so an import that bypasses a wrapper
 * cannot hide another external writer. Review the destination as well as the SDK because
 * a compatible client can target different hosts.
 */
const SCANNED_CLIENT_MODULE_PATTERN =
  /^(?:@matchwire\/(?:storage|cache|sms)|@upstash\/redis|@ai-sdk\/(?:anthropic|openai)|nodemailer|web-push)(?:\/|$)/;

/**
 * Entries of the client packages that reach no client, each by its exact name.
 * `client-address` finds the address of a request and stores nothing;
 * `packages/cache/client-address-dist.test.ts` holds what its build imports.
 */
const CLIENTLESS_ENTRIES: ReadonlySet<string> = new Set(["@matchwire/cache/client-address"]);

/**
 * The client packages themselves — they ARE the scanned surface, not
 * writers through it (and `packages/cache` necessarily imports
 * `@upstash/redis`).
 */
const CLIENT_PACKAGE_DIRS = ["packages/storage", "packages/cache", "packages/sms"];

/**
 * Whether one source file references a scanned store client. Type-only
 * imports are ignored (they cannot reach a client at runtime); value
 * imports, re-exports, dynamic `import()`, and `require()` all count.
 */
export function referencesNonDbStoreClient(source: string): boolean {
  const valueOnly = source.replace(/\b(?:import|export)\s+type\s[^;]*?from\s*["'][^"']+["']/g, "");
  const specifierPattern =
    /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)["']([^"']+)["']/g;
  for (const match of valueOnly.matchAll(specifierPattern)) {
    const specifier = match[1];
    if (specifier === undefined || CLIENTLESS_ENTRIES.has(specifier)) continue;
    if (SCANNED_CLIENT_MODULE_PATTERN.test(specifier)) return true;
  }
  return false;
}

function isScannableSource(name: string): boolean {
  if (!/\.tsx?$/.test(name) || name.endsWith(".d.ts")) return false;
  return !/\.test\.tsx?$/.test(name);
}

/**
 * Walk `apps/` + `packages/` under `repoRoot` and return the repo-relative
 * paths (POSIX separators) of every non-test source file that references a
 * scanned store client — the production inputs to {@link findNonDbWriterGaps}.
 * `generated` are the names the walk leaves alone. The caller hands them in
 * because they are read from a checkout's `turbo.json`, which a built package
 * does not sit beside (docs/decisions/0062).
 */
export function scanNonDbStoreWriters(
  repoRoot: string,
  generated: { readonly directories: ReadonlySet<string>; readonly files: ReadonlySet<string> },
): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const repoRelative = relative(repoRoot, path).split(sep).join("/");
      if (entry.isDirectory()) {
        if (generated.directories.has(entry.name)) continue;
        if (CLIENT_PACKAGE_DIRS.some((pkg) => repoRelative === pkg)) continue;
        walk(path);
      } else if (
        entry.isFile() &&
        !generated.files.has(entry.name) &&
        isScannableSource(entry.name) &&
        referencesNonDbStoreClient(readFileSync(path, "utf-8"))
      )
        found.push(repoRelative);
    }
  };
  for (const root of ["apps", "packages"]) walk(join(repoRoot, root));
  return found.sort();
}

export interface NonDbWriterGap {
  file: string;
  kind: "undeclared_writer" | "stale_writer";
  detail: string;
}

/**
 * Diff a repo scan against the classification's declared writers. Empty
 * result = every DB-external client import is classified, and every
 * declared writer still exists as one (no rot in either direction).
 */
export function findNonDbWriterGaps(
  scannedWriters: readonly string[],
  classification: Record<string, NonDbPiiStoreClassification> = NON_DB_PII_STORE_CLASSIFICATION,
): NonDbWriterGap[] {
  const declared = new Map<string, string[]>();
  for (const [store, entry] of Object.entries(classification)) {
    for (const writer of entry.writers) {
      const stores = declared.get(writer) ?? [];
      stores.push(store);
      declared.set(writer, stores);
    }
  }
  const scanned = new Set(scannedWriters);
  const gaps: NonDbWriterGap[] = [];
  for (const file of [...scanned].sort()) {
    if (!declared.has(file)) {
      gaps.push({
        file,
        kind: "undeclared_writer",
        detail:
          "imports a DB-external store client but is not declared as any store's writer — " +
          "classify it in NON_DB_PII_STORE_CLASSIFICATION " +
          "(packages/db/src/non-db-erasure-coverage.ts, ADR-0092) before merging",
      });
    }
  }
  for (const [file, stores] of [...declared.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (!scanned.has(file)) {
      gaps.push({
        file,
        kind: "stale_writer",
        detail: `declared as a writer of ${stores.join(", ")} but no longer imports a scanned store client — remove the stale declaration`,
      });
    }
  }
  return gaps;
}
