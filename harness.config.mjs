// This repository's own values for the shared harness, laid over the defaults
// in packages/harness/src/harness-config.mjs. The other repositories that use
// the harness inherit those defaults and never read this file, so a value that
// only this repository wants is written here (docs/decisions/0250).
export default {
  // The issues here are public, and a history of failed production deploys must
  // not be (docs/decisions/0115, 0262).
  mainReds: { unfiledWorkflows: ["deploy-prod.yml"] },
  schedules: {
    entries: {
      // Each morning, one run carries the issues that CI filed about failures of
      // `main`, one after another. A day without such an issue ends at once
      // (docs/decisions/0262).
      "repair-main-reds": {
        cron: "30 9 * * *",
        model: "claude-opus-5-6",
      },
      // After Renovate's own hours (1 to 8), the step without a model carries
      // the open Renovate pull requests: it has the update reader read a head,
      // puts a reader's patch on its branch, or merges on the reader's word
      // inside fixed bounds. By a label each, it also asks Renovate to rebuild
      // a head that is red only because the default branch was, and marks a
      // pull request it cannot move for the maintainer. A repository defines
      // this entry for itself and the package's defaults define none: where
      // no reader's workflow exists the step writes those two labels and
      // nothing else (docs/decisions/0209).
      "apply-update-verdicts": {
        cron: "0 10 * * *",
      },
    },
  },
};
