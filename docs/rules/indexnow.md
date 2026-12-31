# The docs host's IndexNow job

- The job runs after a release and reads the deployed host, never the build:
  it reads the page versions that the host serves, and it checks that the
  host serves the key the job holds as a secret, at `/<key>.txt` only
  (ADR-0252).
- Record what IndexNow accepted on the `indexnow-receipts` branch, and never
  read acceptance as indexing: IndexNow answers that it took the list, not
  that a search engine indexed a page (ADR-0252).
