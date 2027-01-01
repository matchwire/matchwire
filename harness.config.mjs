// This repository's own values for the shared harness, laid over the defaults
// in packages/harness/src/harness-config.mjs. The other repositories that use
// the harness inherit those defaults and never read this file, so a value that
// only this repository wants is written here (docs/decisions/0250).
export default {
  // The label that takes a bug of the application found by a run scoped to
  // something else (docs/decisions/0239), and the workflow whose failures never
  // become an issue: the issues here are public, and a history of failed
  // production deploys is not (docs/decisions/0115, 0262).
  filing: { bugLabel: "bug", unfiledWorkflows: ["deploy-prod.yml"] },
  schedules: {
    entries: {
      // Each morning, after the nightly integration run has finished, the one
      // reader of the reds of `main` files those no issue names yet
      // (docs/decisions/0262).
      "file-main-reds": {
        prompt: "/file-main-reds https://github.com/matchwire/matchwire/labels/main-red",
        cron: "0 9 * * *",
        model: "claude-opus-5-6",
      },
      // Half an hour later, the loop carries what that run filed: no other
      // loop is scoped to its label. A day with no Todo there ends at the
      // first selection (docs/decisions/0262).
      "loop-main-reds": {
        prompt:
          "/loop-issues https://github.com/matchwire/matchwire/labels/main-red --autonomous --file-as todo --scheduled-run loop-main-reds",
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
      // After the morning's runs, a loop carries the bugs of the application,
      // which no other loop is scoped to. It has no limit on starts: it ends
      // when nothing is ready (docs/decisions/0239).
      "loop-app-bugs": {
        prompt:
          "/loop-issues https://github.com/matchwire/matchwire/labels/bug --autonomous --file-as todo --scheduled-run loop-app-bugs",
        cron: "0 13 * * *",
        model: "claude-opus-5-6",
      },
    },
  },
};
