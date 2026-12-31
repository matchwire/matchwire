# 0192 — Container image pins are ruled by blast radius, not by directory

Status: Accepted (2026-08-24), amended 2026-08-25 — the update mechanism is
running again, and the reasoning below that read a missing pull request as a
stopped Renovate was wrong on its own terms; amended
2026-09-01 — the claim that infra still lacked update PRs proved false.
Amended 2026-09-01 — class 1a is a digest to its last reference, and its floor is now
its target; amended 2026-09-05 — the workflow-contract test suites retired (ADR-0220) — the ruling on classes stands, Renovate
moves the pins, and a reviewer classifies a new image reference; amended
2026-12-05 — the release-age residue under 1d was the wrong way round: no digest
update could pass its wait at all, and the configuration now lets one pass after
14 quiet days on its tag; revised in place 2026-12-13 — the retired
sweeps' description shortened;
revised in place 2026-12-14 — the development stack is `compose.yaml`'s
services alone; revised in place 2026-12-25 — an operator builds our own images

## Context

The check for downloads in workflow `run:` steps (ADR-0040) missed all
seven workflow image references. Each appeared in a service definition
outside the shell commands. That check retired with the other workflow
contract tests on 2026-09-05 (ADR-0220).

The 2026-08-24 review counted **29 image references across 10 files** in
three product Dockerfiles, two Compose files and five workflows. The
parsers counted each use of an image. The initial estimate of 10 lines in
four files missed two kinds of references.

- **`# syntax=docker/dockerfile:1`** in all three product Dockerfiles. BuildKit
  fetches that image and _executes_ it as the frontend that interprets the
  Dockerfile, so it decides what the production image contains. It is the
  highest-privilege image the review found without a digest.
- **The seven workflow service containers.**

The development stack in `compose.yaml` had 11 references because
`text-embeddings-inference` appeared twice. The production stack in
`docker/compose.yaml` had `paradedb` alongside four references to our
own images. Of the 29 references, one had a digest, two had **no tag at
all** (`minio/minio`, `minio/mc`) and four used `${MW_IMAGE_TAG:-latest}`.

The `config:best-practices` preset in `renovate.json` includes
`docker:pinDigests`. It enables `pinDigests` for the `docker` datasource
except in four managers we do not use. When we reviewed the image references
we still needed a policy for each class, a way to check the pins offline and
evidence that Renovate could update them.

The last Renovate pull request we had seen was the ClickHouse update on
2026-06-28. The Dependency Dashboard had also stopped changing that day.
Eight weeks later, after the repository moved to an organization, we still found
no branches under `refs/heads/renovate/*`.

Only the dashboard gave us a useful signal. At the time, `renovate.json`
scheduled updates `before 9am on monday`. On Tuesday 2026-08-25, between
11:27Z and 14:33Z, a healthy Renovate had 89 updates under
`## Awaiting Schedule` and no open branches or pull requests. ADR-0193
explains how we now check when Renovate last edited the dashboard.

The GitHub App had been installed across the organization since 2026-07-02.
Mend ran the jobs in Silent mode until we completed onboarding on 2026-08-24
(ADR-0006, Manual setup). We then checked that updates resumed in both
repositories. A manual request released the Mailpit update from the queue
on 2026-08-25. Renovate rewrote the infrastructure dashboard at
2026-08-29T08:02:36Z, three seconds after it opened an update in that
repository. We confirmed that second result on 2026-09-01
(ADR-0193, Consequences).

## Decision

**1. Two classes, split by blast radius × reviewability — never by directory.**

- **1a — ships, or guards `main` (14 references): digest.** The three
  `FROM node:22-alpine`, the three `# syntax=` frontends, `paradedb` in
  `docker/compose.yaml` (the self-host production database), and the seven
  workflow service containers, which the gates that protect `main` run their
  verdicts on.
- **1b — the development stack (11 references): a version tag.** The 11
  services in `compose.yaml`. Untagged is refused and `latest` is
  refused; a digest is welcome and one already there is never lowered to the
  floor (`axllent/mailpit` stays pinned by digest). A broken image here
  can prevent a developer from starting the stack. We estimated that
  requiring digests could add eleven pull requests a month for this risk.
  On 2026-08-31 Renovate pinned nine of the eleven references anyway.
  `axllent/mailpit` already had a digest, bringing the total to ten.
  A version tag remains the minimum for this class.
- **1c — the order was "update mechanism, then pin", and both halves have
  run.** Digests written by hand into a tree nothing updates are a **freeze**
  rather than a pin: they stop receiving base-OS fixes, and `supply-chain.yml`
  scans the workspace rather than any image, so CI cannot see that either. Same
  trade as ADR-0040 records for `apt` (a signature buys provenance,
  not currency). But that is a statement about a STOPPED mechanism, not about a
  hand-written digest, and the condition was released on 2026-08-25.
  The Mailpit update to `v1.31.0` replaced a digest we had written by
  hand. This showed that Renovate could maintain an existing pin.
  On 2026-08-31 Renovate pinned **seven of the fourteen** class 1a
  references itself. It pinned three `node` base images, three
  `# syntax=` frontends and `pgvector/pgvector` in the `pg18` lane.
  It skipped `paradedb/paradedb`. On 2026-09-01 we pinned all seven
  references to that image in a single change, covering six workflow
  service containers and the `db` service in `docker/compose.yaml`.
  **The polarity flipped in the same diff**, because writing the pins and
  keeping the escape open would leave the next 1a reference free to arrive
  unpinned with a note. Class 1a's floor is now its target, so a 1a reference
  without a digest is red and nothing written beside it helps; before, such a
  reference was green as long as it said why. The escape stays for the gap it
  was built for — class 1b's, between a version-tag target and the digests that
  sit above it.
- **1d — digest updates ride the automerge path, and the volume is counted per
  dependency.** The automerge rules set a 14-day wait for `patch` and
  `digest` updates. The `pin` and `pinDigest` rules have no wait. We
  considered both the number of updates and how reviewers handle them.

  (i) Seven references to ParadeDB add a single dependency. On 2026-08-31
  one branch pinned eleven images across five files. A separate branch
  carried another group of pins that morning. Three Dockerfiles used
  `node` and all three pins traveled together. That observation covers
  initial pins. At the time of the measurement we had yet to merge a
  digest update, so our estimate for subsequent updates uses Renovate's
  default of one branch per dependency.

  (ii) The existing rules already covered seven class 1a and nine class 1b
  references from the August sweep, plus the earlier Mailpit update. Adding
  all seven ParadeDB references extended that coverage by one dependency.

  (iii) An unpinned tag can resolve to a different image on every job
  without a branch, a diff or a review. Pinning makes that change a pull
  request that cannot merge until CI is green.

  (iv) If CI fails, the maintainer can fix the update on the branch
  and use the usual merge process (ADR-0209). The two automatic repair
  paths in ADR-0207 and ADR-0208 retired on 2026-12-13.

  **Residue: a digest update waits 14 quiet days on its tag, and then merges.**
  Before the change on 2026-12-05 we thought a digest update could
  bypass the wait as soon as someone pushed its tag again.
  On 2026-12-04 we found that no digest update had ever merged here.
  Four digest pull requests (`node:22-alpine`,
  `langfuse/langfuse:3`, `langfuse/langfuse-worker:3`, `postgres:16-alpine`)
  sat with `renovate/stability-days` pending although three of their tags had
  not moved for 22 to 24 days, and they held four of the ten concurrent
  pull-request slots. Renovate checks the age in two places. The lookup counts
  a digest update from the time its tag was last pushed, which Docker Hub
  reports, so a tag re-pushed within 14 days keeps the update off any branch.
  The branch status check reads a release time that Renovate attaches to
  version updates only; a digest or pinDigest update reaches it with none, and
  under the default `minimumReleaseAgeBehaviour: timestamp-required` an update
  with no time is pending for ever, whatever the age. That is an open upstream
  defect (renovatebot/renovate#45236, fix proposed in
  renovatebot/renovate#46645). The maintainer
  kept the 14 days and ruled that the check must not be able to stick, so
  `renovate.json` gives digest updates `timestamp-optional`. A Docker Hub
  image's digest now merges once its tag has been quiet for 14 days and CI is
  green; a tag re-pushed more often than that never opens a pull request and
  stays on the Dependency Dashboard, and a digest pull request already open
  keeps its slot until its tag has been quiet for 14 days. An image from a
  registry that reports no push time (GHCR, MCR) merges without a wait, and
  Renovate logs a warning once per run. In this tree that is the dev-only
  `ghcr.io/huggingface/text-embeddings-inference` today, and, once its
  pinDigest update merges, `zizmor` (GHCR,
  `ghcr.io/zizmorcore/zizmor`, which Renovate reads from `zizmor-action`'s
  `version:` input in the workflow lint). The setting reaches every digest update, not
  only images: a GitHub Action whose exact version tag is re-pointed now merges
  after 14 days counted from the tag's own date, as 0040 already expects of
  action digest bumps. pinDigest moved into the `pin` rule with
  no wait, on that rule's own ground: the tag is re-resolved by every job until
  it is pinned (iii), so writing today's digest down ships nothing new. When
  upstream fixes the branch check, it will read the tag's time too and
  `timestamp-optional` will reach only the registries without one; the setting
  does not need to come out. If a digest pull request whose tag has been quiet
  for 14 days still sits pending two days after this change merges, the hosted
  Renovate is not behaving as its source reads, and the fallback is to drop
  the wait for digest updates (`minimumReleaseAge: null`) and rewrite this
  paragraph to say so.

**2. `docker/compose.yaml`'s own-image default is the current release, not
`latest`.** The supply-chain argument does not reach here — those images are
ours, built on the operator's machine from this repository (ADR-0036), and every
change is reviewed here. The argument that does reach is **upgrade
semantics**. Compose keeps a local image that exists, so with `latest` a newer
checkout would start the image of the older one, `migrate` included. With the
release as the tag, a new checkout builds its own images and keeps those of the
release before it. (Until 2026-12-25 the images came from ghcr.io, and
a pull of `latest` could carry `migrate` across a **major**.) The form is
`${MW_IMAGE_TAG:-<current release tag>}` — a pinned default rather than
`${MW_IMAGE_TAG:?…}` — so the quickstart stays one command and existing
`.env` files keep working. The tag literal lives only in the two files
`release-please-config.json` lists under `extra-files`; prose does not carry it,
because prose is not on that bump path and would rot at the next release.
`release-please-config.json`'s `extra-files` moves the compose default and the
`docker/.env.example` recommendation with `.release-please-manifest.json["."]`;
the sweep that once asserted their identity retired with ADR-0220.

**3. No sweep reads the tree's image references.** Renovate moves the pins
(1c, 1d), and a reviewer places a new image reference in class 1a or 1b by the
ruling above. The sweep that compared every reference in the tree to a
registry by identity retired with the other workflow-contract suites on
2026-09-05 (ADR-0220).

## Alternatives considered

- **Widen the install sweep's roots** — the seven targets were already inside
  its walk; the boundary was the detector, not the directory.
- **Raise zizmor's persona to `pedantic`/`auditor`** — its `unpinned-images`
  audit independently counts the same seven, which is a second instrument with
  a different failure mode agreeing. But buying those seven costs **93
  unrelated findings** (33 `anonymous-definition`, 26 `secrets-outside-env`, 12
  `undocumented-permissions`, …). `zizmor` has no flag to enable one audit.
  A second configuration that disables every other audit does run one alone, as
  ADR-0060 does for `secrets-outside-env`. This decision did not weigh that
  form for image pins.
- **`stacklok/frizbee`** — the only off-the-shelf tool that reads Dockerfiles,
  compose and workflows together, and it does not see `# syntax=` at all. Its
  action is at 5 stars, last pushed 2026-05-29, and pulls its own image by a
  moving tag.
- **`sethvargo/ratchet`** — no Dockerfile parser (its `parser/` covers actions,
  circleci, cloudbuild, drone, gitlabci, tekton).
- **`hadolint`** — no rule requires a digest. `DL3006` accepts a tag **or** a
  digest, `DL3007` forbids only `latest`, and hadolint#773 ("Always tag the
  DIGEST") has been open since 2022.
- **Reuse Renovate's own extractor as the gate** — its `docker-compose`
  extractor drops all four `${MW_IMAGE_TAG:-…}` lines (variable interpolation
  is not a dep), which are exactly the lines verdict 2 is about. It also brings
  580 packages, which `pnpm check` cannot carry.
- **Write the 14 digests immediately (2026-08-24)** — deferred rather than
  rejected, on the order in verdict 1c. Both halves of that order have since
  run.
- **`${MW_IMAGE_TAG:?…}`** — breaks the one-command quickstart and every
  existing `.env` to buy what a pinned default already buys.
- **Regular expressions alone** — 60% false positives, measured (ADR-0190).

## Consequences

- A reviewer classifies a new image reference; the sweep that held it red
  until it was classified, by each reference's name and pin shape, retired with
  ADR-0220.
- **A pin says nothing about whether the image is still distributed, and the
  dev stack's object store proved it.** MinIO ended free container
  distribution: the Docker Hub repositories that served its server and its
  client answer 404, and the Quay mirror refuses an anonymous manifest with 401. Both references were digest-pinned here and both digests were
  unresolvable, so a fresh machine could not start the development stack and
  the visual-regression lane could not boot its storage. The red was invisible
  for weeks because the cache-backed runners kept serving the same layers;
  moving to hosted runners is what surfaced it. A pin
  guarantees that what you get is what you reviewed — never that you can get
  it. The replacement is SeaweedFS for the server and the official AWS CLI
  image for the one-shot bucket creation, two class 1b references that both
  carry a digest; the pin shape and the class are unchanged, and the only
  reason either server is named anywhere is availability, which is why
  ADR-0050 names none. The instrument this residue wants is a reachability
  probe over the tree's references, not another pin; nothing here provides
  one, and the loss mode is a dev stack and a non-blocking lane rather than
  anything that ships.
- **Residue: `supply-chain.yml` does not scan images.** Syft/Grype run with
  `path: .`, so they produce an SBOM of the workspace and never of a base OS.
  A CVE in `node:22-alpine` is invisible to CI today. Not closed here.
- **Residue: whether the mechanism maintains `paradedb/paradedb` is
  unmeasured.** Renovate pinned eleven images on 2026-08-31 and skipped
  this one. Its lookup succeeds and the Dependency Dashboard reports no failure for it. The
  only structural difference found is an upstream move to `v`-prefixed tags,
  which is not a cause — the cause is unknown. If digest
  updates never arrive for it, the seven pins written under 1c ARE the freeze
  that verdict warned about. 0193's dashboard-freshness instrument answers "is
  the mechanism alive", never "is THIS dependency maintained". Watch for a
  digest update on it, and file the per-dependency instrument if none comes.
  On 2026-12-04 the Dependency Dashboard listed a pinDigest for it under
  Pending Status Checks. The branch check described in 1d held it there.
  Since 2026-12-05 the `pin` rule has covered `pinDigest`.
- **Residue: release-please's YAML updater is one edit away from eating the
  annotations.** `docker/compose.yaml` goes through `GenericYaml('$.version')`
  before the generic updater; it has no top-level `version:` key, so that pass
  is a no-op. Add one and release-please re-serializes the document, dropping
  every comment in it — including the `x-release-please-version` annotations
  that carry the tag through a release. The compose spec deprecated `version:` anyway.
