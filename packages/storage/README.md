# @matchwire/storage

[Package map](../README.md) · [Development](../../docs/development/README.md)

Private object storage through an S3-compatible API, used for uploaded source
materials and files. Local development can use the Compose object-store service.

## Configuration and access

Set `S3_BUCKET`, `S3_ACCESS_KEY_ID`, and `S3_SECRET_ACCESS_KEY`. Use `S3_ENDPOINT`
for a non-AWS provider and `S3_REGION` when required by the deployment.
`isStorageConfigured()` lets applications hide unavailable upload capabilities.
The exact client defaults live in [s3.ts](src/s3.ts).

**One bucket belongs to one database.** The worker's nightly
`storage:sweep_unnamed_files` ([jobs](../jobs/README.md)) deletes the photos and
documents of people and companies that its own database does not name 24 hours
after their upload, so two deployments on one bucket would delete each other's
files.
Development checkouts share the local bucket and may use different databases;
the task therefore deletes nothing unless `NODE_ENV` is `production`. Do not
set that for a worker on a shared bucket.

**Name the column that will hold the key.** `uploadFile(key, body, contentType,
column)` takes one of `STORED_FILE_COLUMNS`
([stored-file-columns.ts](src/stored-file-columns.ts)), the columns that the
nightly task reads. To store a file in a new column, add the column to that list
first. The task deletes a file that only an undeclared column names.

The [public API](src/index.ts) includes upload, delete, listing (each file's key
and the time it was stored), byte/text reads, and presigned download URLs.
Objects remain private. **The caller must authorize the viewer before reading a
file or issuing a download URL**; possession of an object key is not permission.
Caller-side upload validation and domain records remain outside this package.

A store call that fails throws `StorageError`: its message is the operation and
a closed word (`storage get failed (store_404, NoSuchKey)`), never the store's
own sentence and never the key. Read its `operation` and `word` to tell
failures apart.

## Checks

From the repository root:

```bash
pnpm --filter @matchwire/storage test
pnpm --filter @matchwire/storage typecheck
```

For a real upload walkthrough, configure storage on the web app and verify
both upload and authorized retrieval; unit tests alone do not validate a
provider's bucket policy or endpoint configuration.
