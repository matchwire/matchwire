# 0040 — Supply chain: SBOM (Syft) + scan (Grype) + pinned Actions

Status: Accepted (2026-06-27; revised 2026-07-25 — Grype gate turned on;
revised 2026-12-07 — who carries the bump for an advisory;
revised in place 2026-12-13 — the retired mirrorlist history shortened;
revised in place 2026-12-14 — what a `run:` step fetches is pinned;
revised in place 2026-12-25 — no image is published, so none is signed)

## Context

We want a software bill of materials and dependency vulnerability scanning —
without depending on a tool that has itself become a
supply-chain risk. CI itself is an attack surface for an AI-built, soon-public
repo: a compromised Action tag, or prompt-injection-via-issue against `@bot`
automation (the 2025 "PwnedRabbit" / "Poisoning Claude Code" incidents), can run
code with our secrets.

## Decision

- **SBOM + scan (every PR/push)**: `.github/workflows/supply-chain.yml` runs
  **Syft** to produce a CycloneDX SBOM of the workspace and **Grype** to scan it.
  The scan is a hard gate (`fail-build: true`, `severity-cutoff: high`,
  `only-fixed: true` — enabled once the baseline was cleaned): a
  High+ finding with a published fix fails the job unless it is listed in the
  repo-root **`.grype.yaml` suppression ledger**. Ledger entries are allowed
  only when the fix is not semver-compatible for the dependent (major bump, or
  a parent pins a lower range); each entry carries a reason, a follow-up
  issue, and the date added, and is deleted as soon as the finding is fixed
  (shrink-only). The same holds when a parent's range admits the fix but the
  dependent's own source depends on an API the fix removed, so the bump fails
  typecheck or test: the follow-up is then the migration issue, and the entry
  leaves when it merges (better-auth 1.6.23 → 1.7.7 on 2026-10-28: `^1.6.23`
  admitted the fix, both realms' authorization servers imported the `mcp`
  plugin that 1.7 removes, so we recorded the three advisories until
  the migration merged in PR #5762 and removed those entries). Fix-less findings
  stay visible in the table output but do not fail — they auto-promote to
  failing the moment a fix is published.
  **Unblocking a PR redded by a newly disclosed CVE** (expected behavior, same
  acceptance as the format hard gate, ADR-0113): bump the dependency if the fix
  is semver-compatible and the tree stays green; otherwise add a `.grype.yaml`
  entry with a reason and file the follow-up issue. Who carries the bump
  depends on whether the flagged version is the one a manifest's own entry
  resolves to:
  1. The version Grype's table prints is the one that a manifest's own entry
     resolves to, an entry in a `package.json`, in a `pnpm-workspace.yaml`
     catalog or in its `overrides`: Renovate's vulnerability pull request
     carries it (`renovate.json` lets it open at any time, with no
     release-age wait). Look at that pull request; when there is none, or it
     is red, make the same bump on an ordinary branch. When a manifest names
     the package but its own entry already resolves to a fixed version, the
     flagged copy is transitive, and Renovate's pull request for that name is
     not the repair: it moves the manifest's entry, which the advisory does
     not need. Go to step 3. Step 2's command would route that manifest's
     entry through the catalog (ADR-0228); for `vite` it also left the copy
     in place, as measured below.
  2. No manifest names it — a transitive dependency that exists only in
     `pnpm-lock.yaml`: Renovate opens nothing, so do not wait for it. On an
     ordinary branch (`feature/gh-<repositoryId>-<number>` of the issue, never
     a `renovate/*` one) run
     `pnpm update -r --depth 99 <name>… --lockfile-only` and commit
     `pnpm-lock.yaml` alone.
  3. The old version is still in the lockfile after step 2, or step 1 sent
     the reader here. Add a floor scoped to the parent that holds the old
     copy to `overrides` in `pnpm-workspace.yaml`, written like the floors
     already there, and regenerate the lockfile with
     `pnpm install --lockfile-only`. Renovate tracks an `overrides` name from
     then on.
  4. Typecheck or a test fails on the bump: ledger it in `.grype.yaml` with the
     reason, the follow-up issue and the date, as above.

  A repair that is step 2 and nothing else is a one-sentence diff and ships
  without a spec (`docs/spec-driven-development.md`). The same four steps are
  in the workflow's header comment, which is what a reader of the red job
  opens first.
  Evidence for step 2, measured on 2026-12-07 against the parent of PR #6823
  (its lockfile held cross-spawn 7.0.6,
  GHSA-ghv9-86vm-4v8m, and ws 8.21.0, GHSA-37g9-w4hg-h9qr, neither named in
  any manifest):
  - **Renovate cannot be configured to open that pull request.** Its
    documentation says OSV alerts cover direct dependencies only, with
    `pep621` the one exception. In Renovate 45.17.1 the only manager that
    declares `supportsTransitiveRemediation` is `pep621`; the npm manager,
    which also reads pnpm's lockfile, does not, and `transitiveRemediation` is
    a removed option that the config migration strips. A local run
    (`--platform=local --dry-run=lookup`) on that commit matched OSV
    advisories for six packages, every one named in a manifest, and its log
    never mentions cross-spawn or either advisory id. Not tested: alerts that
    arrive through GitHub's Dependabot alerts run only on the hosted Renovate;
    on 2026-12-02 that path was live and opened no pull request for the two.
  - **The command writes no orphan catalog row.** On that commit
    `pnpm update -r --depth 99 cross-spawn ws --lockfile-only` (pnpm 11.25.0)
    changed `pnpm-lock.yaml` alone, +15/−14 lines (the fifteenth is a
    `deprecated` note the registry had added to an unrelated package): both
    old versions left the lockfile and its `catalogs` section came out
    byte-identical. The orphan row ADR-0228 closed comes from `pnpm update`
    on a name some manifest carries; a name no manifest carries has no
    catalog row to write.
  - **How often it applies.** Of the 17 commits on `main` between 2026-07-26
    and 2026-12-02 that moved the lockfile, the workspace manifest or the
    ledger for an advisory, four moved `pnpm-lock.yaml` alone (PRs #1926,
    #3396, #4849, #6823) and a fifth moved it together with the graphify pip
    lock (#1810). The other twelve bumped a manifest, added an `overrides`
    floor or wrote a ledger entry, which is why steps 3 and 4 exist and why
    no lane opens these pull requests automatically.
  - Not measured: step 2 when the fixed version is less than a day old. pnpm
    11 prefers versions older than a day by default, so the old version may
    stay in the lockfile then; running step 2 again a day later is the first
    thing to try before a floor. The one time that default was met, it was
    the other way round: #1926 (pnpm 11.9.0, `pnpm update -r js-yaml` without
    `--lockfile-only`) pulled in a postcss release under a day old alongside
    the fix, CI's install refused it with
    `ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION`, and the repair waited the day
    out.

  What step 1's exception rests on, measured on 2026-12-17 against `main` at
  `20234b2dc`. That lockfile held `vite` 8.1.6, Critical
  GHSA-p4f5-76q4-ffq7 fixed in 8.1.7, in three package entries, each reached
  through `vitest` 4.1.12 in every package but `apps/web`; `apps/docs`, which
  has no `vitest`, reached the same copy through `fumadocs-mdx`'s optional
  `vite` peer and moves with it. `apps/web`'s
  `package.json` names `vite` at exactly 7.3.8, the fixed release of the 7.x
  line, and its own `vitest` resolved that copy. `vitest` declares `vite` as
  a dependency and as a peer, both `^6.0.0 || ^7.0.0 || ^8.0.0`, so its range
  admitted the fix. With pnpm 11.25.0:
  - `pnpm update -r --depth 99 vite --lockfile-only` left every `vite@8.1.6`
    in place. Despite `--lockfile-only` it rewrote `apps/web`'s `vite` from
    `7.3.8` to `catalog:` and added a `vite: 7.3.8` catalog row to
    `pnpm-workspace.yaml` and the lockfile: the catalog write ADR-0228
    records for a name some manifest carries.
  - The same command with `--filter '!@matchwire/web'`, and again with the
    name written as `vite@^8.1.7`, changed nothing. The peer declaration is
    the likely reason; the measurement did not prove it.
  - The floor `"vitest@4.1.12>vite": ^8.1.7` in `overrides`, followed by
    `pnpm install --lockfile-only`, removed every `vite@8.1.6`, resolved
    `vite` 8.4.4 for `vitest` outside `apps/web`, left `apps/web` on 7.3.8
    and changed no other manifest; the whole gate stayed green on it. The
    floor also narrows that `vitest`'s `vite` peer to `^8.1.7`, so
    `pnpm peers check`, clean before, reports `apps/web`'s 7.3.8 as an unmet
    peer; `vitest` supports 7.x and `apps/web`'s tests pass on it. A floor
    that also admits 7.x, `^7.3.8 || ^8.1.7`, regenerated from the same
    lockfile, clears that report but moves every `vitest` down to 7.3.8 and
    leaves `apps/docs` on 8.1.6, so the scan stays red. Renovate's
    vulnerability pull request for `vite` (#7669) moved `apps/web`'s own
    entry to the 8.x major instead, and its checks were red.

- **No release image to sign.** Core publishes no container image (ADR-0036), so
  no workflow attaches an SBOM or provenance to one or signs one, and no
  `docker.yml` job holds `packages: write` or `id-token: write`. Until 2026-12-25
  `docker.yml` pushed both images on a version tag, with BuildKit's SBOM and SLSA
  provenance attestations and a **Cosign** keyless signature. A return to
  published images brings those steps back with it.
- **CI / Actions hardening**: every GitHub Action is pinned to a full commit SHA
  (not a moving tag) so a hijacked tag can't inject code into CI; Renovate keeps
  the digests current (ADR-0006), and zizmor's workflow lint holds the same
  pins. Everything else a workflow fetches is pinned
  too: a `run:` package install by exact version or lockfile (`pkg@1.2.3`,
  `pnpm install --frozen-lockfile`; a dist-tag such as `@latest` or `@stable`
  is a channel, not a pin), and a downloaded archive by a checksum verified in
  the same step (`sha256sum -c`). The `--with-deps` installs in
  `harness-tests.yml` are the recorded exception: apt authenticates what they
  fetch, and neither job holds `contents: write`. Issue/PR text is treated as
  untrusted input to any `@bot` automation. Adding `anthropics/claude-code-security-review` as a PR
  step is recommended — deferred pending the per-PR token-cost decision.
- **Review receipts**: the existing PR review job adds only actions: read beside
  contents: read and pull-requests: write. The existing pinned uploader writes
  only a strict identity/verdict receipt, never SDK transcripts or private model
  output. The native artifact-ID endpoint supplies an HTTPS redirect; follow it
  without the API credential, bound download size/time and verify SHA-256 against
  native metadata. Require native run/attempt/job/upload attribution as well as
  the receipt shape. Comment markers are not authority. Trusted receipts independently bind default-branch execution and native DCO
  subject identity; legacy PR-trigger receipts are rejected by the receipt parser
  (ADR-0004). No new token, secret,
  signing key, write scope or publisher is introduced.
- **Avoid Trivy.** In March 2026 Trivy was compromised twice in two weeks via a
  coordinated supply-chain attack that cascaded to downstream projects (e.g.
  litellm); tooling such as sbomify dropped it for Syft/cdxgen. matchwire also
  lists LiteLLM as a future candidate, so the blast radius overlaps. We use
  Syft + Grype (Anchore, Apache-2.0), which separate generation from scanning.
- **Ubuntu packages on the browser lanes**: the four browser jobs (`check-rest`
  and `vrt` in `ci.yml`, `e2e` and `fixed-quality` in `e2e.yml`) call no apt.
  `playwright install` runs without `--with-deps`, because the runner image
  already carries every library Chromium needs (on image
  `ubuntu24-full-x64-081926` the 21 that Playwright 1.61.1 lists were all
  present; apt only upgraded five). A library a future image or Playwright
  version lacks stops Chromium at launch and the error names the
  library; the repair is that one package.
  The lanes do need two font packages. `fonts-noto-cjk` is the font the VRT
  baselines were rendered with, at the version `VRT_FONT_CONTRACT` pins
  (ADR-0097), so the two pins move together. `fonts-wqy-zenhei` is the CJK font
  Chromium falls back to for Japanese inside monospace text, and, outside the
  VRT fontconfig, in the sans-serif stack: without it 20 VRT pictures moved and
  an `e2e` width fell to 91 under its floor of 94, and with it the
  fallback is the same as with all five font packages `--with-deps` used to add
  (the other four were X bitmap-font support).
  `.github/actions/noto-cjk-font` installs both with `dpkg -i`, each `.deb`
  restored from the Actions cache or downloaded from the Ubuntu pool, after
  `sha256sum -c` against the checksum written in the action. A cached file is
  data until that checksum, which comes from the checked-out tree, matches: a
  wrong file costs a download and is never installed.
  Routing APT was not enough. A rewritten mirrorlist with fallbacks turned a failed first connection into a per-file crawl that cut 41
  jobs at their time limit in eight days, so these lanes stopped using the rewrite. The commercial edition
  followed, and we removed the rewrite once no callers remained.

## Alternatives considered

- **Trivy**: common all-in-one, but see the 2026 compromise above — avoided.
- **Snyk**: strong, but commercial/closed for the useful tiers.
- **Repeat timed-out jobs, extend their budgets or add a mirror**: none removes
  the fetch that stalls; rejected. Changing runners or browser images would also
  change the rendering environment (ADR-0097). Caching every package apt would
  install would keep some thirty files with nothing but a signed index to check
  them, and reading that index is the fetch being removed.
- **A CI lane that opens the named lockfile-only pull request when
  `sbom-scan` reds**: rejected for now. It needs a parser for
  Grype's findings with its tests, a new workflow, a write token that can open
  a pull request CI runs on, and a rule for who judges that pull request; it
  could have carried at most five of those seventeen commits. The loop already
  files a red `supply-chain.yml` on `main` at the head of each iteration
  (`LOOP.md` step 1). Revisit when these repairs become frequent or the time
  `main` stays red becomes the problem.
- **Gate hard from day one**: a transitive critical would block every PR before a
  baseline exists; start in report-mode and tighten.

## Consequences

- Every PR builds an SBOM and gets a Grype report on it; the SBOM is not kept
  as an artifact, since any commit reproduces it. An operator who builds an image
  gets no signature or attestation from us: the release tag of the source is
  what they check out and build.
- The Grype gate is enforcing: a fixable High+ finding turns `sbom-scan` red
  until it is fixed or ledgered with a tracked follow-up issue. `sbom-scan` is
  not a required check, so a red one stops the automatic merge of a stack but not
  GitHub's auto-merge of a pull request in no stack (ADR-0007). That was accepted
  by name on 2026-12-12. The cost is that a newly disclosed CVE can red
  unrelated PRs until someone burns it down or ledgers it.
- `only-fixed: true` means a fix-less Critical/High passes (visible in the
  table only) until a fix is published.
- Actions are SHA-pinned; Renovate automerges digest bumps once CI is green, so
  pinning doesn't add manual upkeep.
