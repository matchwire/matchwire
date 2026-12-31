// Deployment identity on the e2e lanes (docs/decisions/0094, 0125).
//
// The web app decides per DEPLOYMENT whether every response carries
// `X-Robots-Tag: noindex` (apps/web/app/deployment-indexing.ts). With no
// explicit value it falls back to NODE_ENV, so a lane that does not pin the
// deployment would read the production indexing policy on the built bundle
// and the non-production one on the dev server — the same spec, two answers,
// decided by how the server was started. The specs assert the PUBLIC
// contract (a listed job's 200 carries no robots header; private routes do),
// so every lane of `playwright.config.ts` pins the production deployment,
// whichever server it boots.
//
// `RAILWAY_ENVIRONMENT_NAME` is read BEFORE `MW_DEPLOYMENT_ENV`, so it is
// pinned empty (empty reads as unset): a value exported by the machine's
// shell or its .env must not outrank the pin.
//
// One definition, and scripts/e2e-deployment-pins.test.mjs holds every lane
// to it structurally: a lane without the spread is red.
export const E2E_DEPLOYMENT_PRODUCTION = {
  MW_DEPLOYMENT_ENV: "production",
  RAILWAY_ENVIRONMENT_NAME: "",
} as const;
