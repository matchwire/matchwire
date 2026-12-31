# 0252 — The docs host's change notification runs at the release boundary and reads the deployed host: a page's version is a digest of its body's source, the key is a secret checked against the host, and what IndexNow accepted lives on a branch of its own

Status: Accepted (2026-11-12)

## Context

The documentation host publishes a sitemap, and discovery through it waits
for a crawler to come back. IndexNow lets a host ask for a fetch when a page
appears, changes or goes away. The app host already notifies it for public
job pages from its worker and database (ADR-0251); the wire rules are one
dependency-free module both can read.

The documentation site has neither a worker nor a database. It is a static
build served by a small Node server, redeployed only by a release that touches
its watch paths; a failed deploy leaves the previous one answering. Nothing in
it says when a page last changed — the image is built without history — and
nothing remembers what a search engine was last told. A release commit says
what was meant to ship, not what is being served.

IndexNow's own guidance shapes the rest: do not submit a whole site when the
key is first placed, submit only what changed, honour `Retry-After` on a 429,
and read 200 or 202 as "received" — never as fetched or indexed.

Whoever holds a host's key can announce that host's URLs in its name, and the
protocol proves the key by a file the host serves. A key file at one fixed
path hands the key to anyone who asks for that path.

## Decision

1. **The deployed host is the truth, and the run sits behind the release.**
   One job at the end of the production release workflow reads the documentation
   host itself: the commit it names, the version of every page it serves, and
   whether it serves the key the run holds. It takes no release ref as input. A deploy that was skipped, a deploy
   that failed, and an old run started again all reduce to the same two cases —
   the served versions equal the recorded ones, or they differ — with no branch
   of their own.
2. **A page's version is a digest of what its body is written from.** The site
   publishes, for every sitemap URL and from the same page table, a SHA-256
   over the page's own source: its MDX file; for a page that draws generated
   content, also that content's input; for a generated page, its contract.
   Shared layout, components, build output and the other languages are not
   inputs. The version therefore moves when the page's own content does and
   stays put across builds.
3. **The key is a secret, served under its own name and checked before it is
   used.** The host reads its key from one variable of its own at start and
   answers it at `/<key>.txt` — the one spelling, on a production deployment
   only — so nobody who does not hold the key can read it or learn where it
   is; the fixed `/indexnow-key.txt` answers 404 whatever the key. The
   notifier is handed the same value as a secret of the release workflow,
   given to the one step that runs it. Before it sends, one request for
   `/<key>.txt` must return that key: the key a submission carries is then one
   a search engine will find at the location the submission names. Two holders
   can disagree — the secret changes at once and the host is rebuilt minutes
   later — and that state has its own answer: a host that does not serve the
   given key yet ends the run green, with a warning and nothing sent, and the
   difference waits for the next run. A run with no key sends nothing and
   reads nothing: the feature is off until an operator places a key, and off
   again when it is removed. The key is in that one request's URL and the
   submission's body, and in no log line, record or commit. A key belongs to
   one host; the documentation host's variable is not the app's.
4. **What was accepted lives on a branch of its own.** One JSON file per host
   on a dedicated branch of this repository records the version of each page as
   IndexNow last accepted it, the last accepted submission, and — only while a
   submission stays unaccepted — since when and why. The release job writes it
   with the workflow's own token, conditional on the file it read, and the
   branch's commits are its history. The vocabulary is the wire rules' own
   answers: nothing in the record says a page was fetched or indexed.
5. **Only the difference is sent, and only what was seen.** The first run
   after a key is placed records what is served and sends nothing. Later runs
   send the URLs whose version differs from the record, plus recorded URLs no
   longer served — each only after one anonymous request showed it in the state
   being announced (an update answers 200 without `noindex`; a removal answers
   404, 410, 301 or 308). The record moves only for what was both seen and
   accepted, so anything else is in the next run's difference again, once, at
   whatever version is current then.
6. **A run goes red for what a person must fix, not for IndexNow's weather.**
   A value that is no key a host may serve, a key file that answers anything
   but the given key or a 404, a page list the notifier refuses, a refusal
   of the request or the key, a page not in the announced state, an unreadable
   record and a lost write fail the release run, which the existing watcher of
   that workflow files. A server error is retried briefly and a 429 is obeyed;
   both leave the run green and only become a failure after a day unaccepted.
   Recovery is re-running the failed job: it reads the present, so it sends the
   present difference.

## Alternatives considered

- **`lastmod` in the sitemap as the version.** There is no trustworthy
  per-page timestamp, and a date that moves with every build teaches a search
  engine to ignore it.
- **Map the release's `git diff` to URLs.** It needs a second implementation of
  the site's path-to-URL rule outside the site, and it describes the intended
  release, not the deployment that is answering.
- **A digest of the rendered HTML.** Every build renames its scripts and any
  layout change touches every page, so every release would announce the whole
  site.
- **Keep the record in a repository variable, a cache or an artifact.** The
  workflow token cannot write variables; caches and artifacts expire, and an
  expired record silently becomes a new baseline.
- **Run it from the app's worker and database.** That ties a static site to the
  product's database and hands the documentation host's key to the app,
  against one key per host.
- **A key file at the fixed `/indexnow-key.txt`, read by the notifier, with no
  second copy.** One copy cannot disagree with itself, but the fixed path
  gives the key to anyone, and with it the right to announce this host's URLs.
  The two holders' disagreement — what IndexNow would report as 403 — is met
  by the check before sending instead.
- **Fail the run when the host does not serve the given key.** Every enabling
  and every replacement passes through that state for a few minutes, and an
  apply cut short stays in it until it is finished: releases would go red with
  nothing for anyone to fix. The replacement's own read-back reads the same
  line.
- **Keep reading the key from the host and hand the notifier only the file's
  location.** The location is the key.
- **A separate workflow triggered by the release workflow.** Its red would not
  reach the watcher that reads the release workflow.
- **Submit every page on the first run.** IndexNow asks hosts not to; the
  pages are already discoverable through the sitemap.
- **Fail the release run on every unaccepted submission.** An outage at the
  endpoint would turn releases red with nothing for anyone to fix.

## Consequences

- A change that is not in a page's version inputs is not announced: shared
  components, a translation appearing beside a page, the target of a link. A
  new component that draws generated content into a body must declare its
  input, and the site's tests fail until it does.
- A notification that was not accepted waits for the next release or a manual
  re-run; discovery through the sitemap continues meanwhile.
- Deleting the record's branch or file makes the next run a baseline: changes
  not yet announced at that moment are never announced.
- A deployment that changes while a run is reading it sends nothing in that
  run.
- The release job holds `contents: write` for the record branch, and its
  notify step holds the key as a secret.
- Between a new key reaching the workflow and the host being redeployed with
  it, runs send nothing; what changed meanwhile is in the next run's
  difference.
- A key that was ever served at the fixed path is replaced, not moved.
- Placing the first key, wiring it to production and keeping the evidence of
  the first accepted submission are an operator's act outside this decision.
