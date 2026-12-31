// Object storage on the Playwright lanes (docs/decisions/0125).
//
// The repo-root .env is maintainer-owned and its contents are whatever that
// machine's operator put there. The web dev server folds it into process.env
// with `??=` (apps/web/vite.config.ts), so a lane that does not pin the
// storage variables inherits the machine's posture — an operator's real
// S3 credentials would flip `isStorageConfigured()` and move faces the
// specs pin, and CI (which has no .env) would never see it. So every lane
// pins, and the posture belongs to the CONFIG, never to the machine:
//
// - `playwright.config.ts` (e2e: PRs + manual dispatch) spreads E2E_STORAGE_UNSET
//   on every lane — the three gating keys pinned EMPTY, which reads exactly
//   like unset (packages/storage). Those specs assert the S3-absent faces:
//   the import tray's PDF degradation, the JSON synchronous fallback, the
//   plain-text ① material row.
// - `playwright.vrt.config.ts` (VRT + the axe lane that imports it) spreads
//   VRT_STORAGE_S3 on every lane — the dev object store's real values, the
//   same image and credentials compose.yaml gives `just up` and the ci.yml vrt
//   job boots through compose. The visual baselines are the configured product's
//   faces (thumbnail previews, download links, the avatar block, document
//   accept on the dropzones), and the VRT seed puts the fixtures those faces
//   render (helpers/vrt-storage.ts). The endpoint is loopback by contract —
//   the lane must never reach a real bucket.
//
// One definition per posture, and scripts/e2e-storage-pins.test.mjs holds
// each config to its posture structurally: a lane carrying the other
// config's pin, or none, is red.
export const E2E_STORAGE_UNSET = {
  S3_BUCKET: "",
  S3_ACCESS_KEY_ID: "",
  S3_SECRET_ACCESS_KEY: "",
} as const;

// compose.yaml's `objectstore` service: the committed dev identity
// `minio` / `miniosecret` (a throwaway pair, kept across the server swap so
// no operator's maintainer-owned .env has to change), S3 API on host port
// 9000. The bucket is the VRT lane's own — the seed creates it (never the dev
// `matchwire` bucket), so a local run leaves the operator's data alone. Path
// style: the dev server needs it.
export const VRT_STORAGE_S3 = {
  S3_ENDPOINT: "http://localhost:9000",
  S3_REGION: "auto",
  S3_BUCKET: "mw-vrt",
  S3_ACCESS_KEY_ID: "minio",
  S3_SECRET_ACCESS_KEY: "miniosecret",
  S3_FORCE_PATH_STYLE: "true",
} as const;
