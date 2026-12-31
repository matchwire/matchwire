# LLM ops runbook: degradation monitors & alerting

Operational companion to ADR-0086 (how alerts are read and filed) and ADR-0020
(LLM observability).

In this file a **monitor** is a rule over the data in Langfuse: what to read,
over which window, and when to alert. Langfuse has a feature of its own for
this, which its UI lists under **Alerts**. A deployment can use that feature on
Langfuse Cloud or on a self-hosted Langfuse of version 4 or later. The compose
stack runs Langfuse 3, which does not have it.

**Who this guide is for.** It serves a contributor who adds or changes an LLM
call, and the operator of a deployment that sends its traces to a Langfuse
project of their own. Every step here can be followed with this repository and
that project. The hosted service keeps the same monitors in code and evaluates
them with a scheduled poll (ADR-0086). The steps for operating that poll are
kept privately with it.

## Monitor inventory

The table below describes the monitors. It does not state the warning and alert
thresholds of M1, M2 and M3, because each operator chooses them for their own
traffic and budget. Record the thresholds you choose where you keep your
operational configuration. The monitors assume near-zero traffic: count-based
thresholds and long windows, per the SRE guidance that rate-based alerts break
down at low volume. Latency is in **ms**.

The window says how far back one reading looks. It does not say how often a
monitor is evaluated. That depends on what evaluates the monitors (see "Setup
checklist"). The long windows of M3 and M5 soften the effect of one slow hour
or one flaky nightly. Langfuse's own alerts take their interval from the
window's length, and it is much shorter than the window: in version 4.105,
every minute for a window under a day, every 30 minutes for a window from a day
up to a week, and every 48 hours for a week or longer.

| #   | Monitor            | Data                               | Window | Warn                                     | Alert                                    | Filters                                                                            |
| --- | ------------------ | ---------------------------------- | ------ | ---------------------------------------- | ---------------------------------------- | ---------------------------------------------------------------------------------- |
| M1  | Cost spike         | Observations / Total Cost / Sum    | 1h     | operator-set (see "Threshold rationale") | operator-set (see "Threshold rationale") | Environment any of `prod`                                                          |
| M2  | Error count        | Observations / level=ERROR / Count | 1h     | operator-set (see "Threshold rationale") | operator-set (see "Threshold rationale") | Environment any of `prod`                                                          |
| M3  | Latency p95        | Observations / Latency / p95       | 1 day  | operator-set (see "Threshold rationale") | operator-set (see "Threshold rationale") | Environment any of `prod`, and Observation Name none of `mw.reaction_lane_latency` |
| M5  | Quality: pass rate | Score `promptfoo.pass_rate` / Avg  | 2 days | —                                        | <0.7                                     | (score name only)                                                                  |

**Environment tags.** Use `LANGFUSE_TRACING_ENVIRONMENT` to separate
deployments that share a Langfuse project. Set it to `prod` on the
production deployment and to another value, such as `dev`, on every other
deployment, a preview of a pull request included. Local self-host tags as
`local` (`.env.example`); the nightly eval write-back sets `ci` in code. A
`prod` filter on M1–M3 is what keeps dev/PR traffic out of the prod-traffic
monitors — a filter of "none of `ci`" would let dev/PR traffic count toward
them.

**Call sites.** The July 19, 2026 inventory listed six runtime calls with
`telemetrySettings()`. The job occupation classifier retired on
September 12, 2026. The other five covered field rewrites, search query
interpretation, application text and the two import paths. For the current
list, see `packages/observability/src/telemetry-coverage.ts`. The check
covers registered functions that pass telemetry through to the SDK and
calls that use `telemetrySettings()` directly.

Threshold rationale:

- **M1** — a budget guard that the owner drafts. Set the alert about an order
  of magnitude above the spend you expect in an hour, so that it means a
  runaway and not a busy hour. Set the warning between the expected spend and
  the alert.
- **M2** — at low traffic every error is notable. Set the warning at a small
  count, and the alert at a burst within the hour that one bad request cannot
  produce, which means a systemic fault. Counts, not rates: at 10 req/h a
  single failure is already a 10% "error rate".
- **M3** — p95 over 24h of the latency of every observation an LLM call
  writes: the call as a whole (type `SPAN`), each model round trip inside it
  (`GENERATION`) and each tool execution (`TOOL`). Set the alert far enough
  above the slowest healthy call that crossing it indicates hung/looping
  generations rather than model latency jitter, and set the warning above the
  usual p95. A tool loop shows on the
  call as a whole, which is why the filter is not on the type. The
  reaction-lane latency records (see "Reaction-lane latency" below) are
  observations of the same environment whose duration is the wait from an
  event to its outcome — minutes to days — and on the local stack six of them
  beside forty LLM observations took the unfiltered p95 from 7s to 3000s, so
  the `Observation Name` filter excludes `mw.reaction_lane_latency`.
  The filter knows that name and no other: the Langfuse branch exports every
  span `@matchwire/observability` starts, so a change that makes the package
  start another span that is not an LLM call's owes that span's name to the
  table, and each operator adds it to the M3 filter that they run.
- **M5** — a floor on the aggregate pass rate of the public evaluation suite,
  so that a sustained regression on `main` becomes an operational alert. The
  floor is a setting of the monitor only. The CI gate has no aggregate
  threshold: it fails on any failed case (ADR-0019,
  `packages/evals/src/eval-floor.ts`).
  `promptfoo.pass_rate` aggregates the **seventeen shipped-prompt lanes** (rewrite,
  classify-private-condition, read-availability-note, classify-job-condition,
  interpret-search-query, draft-interest-note, draft-profile-summary,
  draft-conversation-reply, detect-asked-profile-facts,
  derive-job-criteria, judge-job-fit, brief-guide, propose-brief-revision,
  extract-import-fragment, extract-company-import, extract-job-import,
  normalize-occupations). M5 alerts on the aggregate. If it drops, check
  the run for provider outages and judge errors first. Both lower the
  pass rate. Compare any available `promptfoo.pass_rate.<task>` scores
  to narrow the search. Use the exact `vars.task` value for each score,
  such as `promptfoo.pass_rate.extract_import_fragment`.
  The suite dropped its old match rationale prompt
  because the product builds that text deterministically. Unit tests,
  the golden retrieval suite (ADR-0104) and the nightly `retrieval-live` lane
  cover `buildMatchRationale`. M5 excludes that lane. No monitor reads
  its `golden-live.*` scores, and the `eval` job's write-back
  keeps M5 fed on a night `retrieval-live` fails. A red `retrieval-live` job
  reaches the tracker through the daily reading of the red jobs of the
  schedule runs, which files the one no issue names (ADR-0262).
- **A window with no data** reads as 0. For M1, M2 and M3 that is normal at
  near-zero traffic and raises nothing. For M5 it is below the floor, so M5
  alerts once its 48h window is empty: the nightly write-back (below) normally
  lands daily, so a two-day gap means the score pipeline itself is broken. This
  is the self-monitoring of the write-back path — which is deliberately
  non-fatal in CI. The M5 score-name filter doesn't need an environment clause
  — that score name only ever comes from the `ci` write-back.

**Worked example.** The figures in this paragraph are an illustration for an
invented deployment and are not the hosted service's settings. The invented
deployment expects to spend about $3 in an hour and serves a few dozen LLM
calls in that hour. Its usual p95 is about 15 seconds and its slowest healthy
call takes about 25 seconds. Its operator sets M1 to warn at $12 and to alert
at $30, an order of magnitude above the spend it expects in an hour. M2 warns above 3 errors in an hour and alerts above
15 errors. M3 warns when the p95 is above 45000ms and alerts when it is above
150000ms. Derive your own figures the same way from your own dashboards.

## New LLM call-site ship checklist

Span emission is per-call-site opt-in (ADR-0020): a call site that omits the
wiring is silently invisible in Langfuse, and no monitor notices (M1–M3 alert
on data that exists, not on data that is missing — an alert on missing data at
near-zero traffic would false-alarm nightly, so there deliberately isn't
one). When traces stop arriving from a process that was sending them, read
that process's stderr: `@matchwire/observability` writes
`[observability] span export is failing: <reason>` once when its exports
start failing and `[observability] span export recovered after dropping <n>
spans` once when they deliver again (the two lines and their vocabulary are
in the [package README](../packages/observability/README.md)). When you ship
a new (or change an existing) AI SDK call site:

1. **Pass `telemetrySettings("<functionId>")`** as `experimental_telemetry`
   or inject it through `telemetry` or `deps.telemetry`. A handwritten
   `experimental_telemetry` object can bypass the default that keeps
   prompt and output recording off (ADR-0020). During `pnpm test`,
   `packages/observability/src/telemetry-coverage.test.ts` checks
   production files for named AI SDK imports and calls to registered
   functions. It checks each file as a whole. If one call has telemetry
   and a second call lacks it, the file can still pass.
2. **After deploy, confirm the trace exists**: open your Langfuse project →
   Traces, filter environment `prod` and the new `functionId`, and exercise
   the feature once. A missing trace means a
   wiring leak the sweep could not see (e.g. the caller passes `undefined`,
   or `startObservability()` is not reached on that service) — treat it as a
   bug, not a shrug.
3. **Evaluate the prompt that ships.** Add or update the call site's
   Promptfoo lane over a golden dataset — the prompt imported from its single
   source of truth in `@matchwire/prompts`, the cases in a
   `packages/evals/src/golden-<lane>.json` wired through
   `promptfoo/tests.mjs` — or record a deliberate exception here. Conversely,
   a prompt that loses its last production consumer loses its lane (and its
   dead prompt export) **in the same PR**: `promptfoo/prompt.mjs` throws on an
   unknown `vars.task`, so an orphan lane cannot linger silently. To judge
   the changed lane before merge, run the gate locally with your own key,
   as the [evals README](../packages/evals/README.md#run) shows:
   `pnpm --filter @matchwire/evals eval:ci`. After the merge you may start the
   live eval on `main`, the only branch it runs on:
   `gh workflow run eval.yml --ref main`.
   For example, the task `extract_import_fragment` evaluates the prompt
   that `process-import-source.ts` uses. The tasks `extract_company_import`
   and `extract_job_import` evaluate the two prompts that
   `process-org-import-source.ts` uses.

## Quality-score write-back (how M5 gets data)

The nightly eval workflow (`.github/workflows/eval.yml`) runs
`pnpm --filter @matchwire/evals eval:report` after the Promptfoo gate. The
reporter (`packages/evals/src/eval-score-reporter.ts`) posts the aggregate
`promptfoo.pass_rate` score to Langfuse under `environment: "ci"`. It adds
`promptfoo.pass_rate.<task>` scores when it can group test results by
`vars.task`. If the individual results are missing or unreadable, the
reporter can still send the aggregate alone. It sends `score-create`
events only — the ingestion endpoint keeps accepting scores while every other
event type moved to OTLP, and a mixed batch comes back as a partial failure —
so a run creates no trace of its own. Every score of one run shares a
`traceId` that is the run's key (nothing is at the other end of it), and each
score carries the Actions run URL as `comment` (shown in the Scores view) and
`metadata.runUrl`. The live golden retrieval lane
(`packages/rag/src/testing/golden-retrieval/report-live-scores.ts`) writes its
`golden-live.*` scores the same way, adding `metadata.embeddingModel` and
`metadata.commit`.

- Nightly health check from the CLI:
  `gh run list --workflow=eval.yml --event schedule` — the `--event schedule`
  filter leaves out the runs started by hand.
- Soft-gated: without `LANGFUSE_PUBLIC_KEY`/`LANGFUSE_SECRET_KEY` secrets it
  skips and exits 0.
- Non-fatal: an ingestion failure warns and exits 0 — the eval gate must not
  fail because the alerting plane is down. M5 reads a sustained gap as 0 and
  alerts.
- The workflow runs on `main` only, because its environment `llm-eval` refuses
  every other ref. A refused run writes no score.
- The `ci` environment keeps these scores clearly separated
  from runtime traffic (`prod`/`dev`/`local`, see "Environment tags" above);
  the M1–M3 `prod` filter excludes them from the prod-traffic monitors.

## Setup checklist

Prerequisites, in order:

0. **`ANTHROPIC_API_KEY` in matchwire's `llm-eval` environment** — the whole
   nightly eval job (and therefore the score write-back) soft-skips without it (ADR-0007/
   0019). M5 depends on it: while the eval lane is unarmed, M5 finds no score,
   reads 0 and alerts — technically correct self-monitoring, practically a
   false alarm. Arm the key first (or defer M5 until it is armed).
1. **Secrets of the same environment** (for the write-back): `LANGFUSE_PUBLIC_KEY`,
   `LANGFUSE_SECRET_KEY`, `LANGFUSE_BASE_URL` — the API keys and the address of
   your Langfuse project. Secrets are not exposed to fork PRs, and the
   reporting step only runs on schedule/dispatch.
2. **Choose what evaluates the monitors.** Take M1–M3 and M5 from the inventory
   table, every filter of a row included, and set your own thresholds. Both
   ways below need Langfuse Cloud or a self-hosted Langfuse of version 4 or
   later.
   - **Langfuse's own alerts** (under **Alerts** in the project). Langfuse
     Cloud limits how many alerts a plan can have, so read its
     [alerts page](https://langfuse.com/docs/metrics/features/monitors) first.
     The environment dropdown offers only environments that have sent a trace,
     so `prod` appears after the first `prod` trace. An `Observation Name` the
     dropdown does not offer is typed in as a custom value; reopen the saved
     alert and read its filters back. For M5 keep the
     default that treats missing data as 0. Send the alerts to a target that
     needs no write access to your code, such as Slack. Langfuse disables a
     target after 5 failed deliveries in a row, so check during the monthly
     review that it is still enabled.
   - **A poll of your own**, as the hosted service does. Langfuse's public API
     answers M1, M2 and M3 at `/api/public/v2/metrics` and M5 at
     `/api/public/v3/scores`. Langfuse Cloud limits the metric queries of each
     plan, so check
     [its API limits](https://langfuse.com/faq/all/api-limits) before you
     choose the interval.

## Responding to an alert

Where an alert arrives depends on what evaluates the monitors: the target of
your Langfuse alerts, or the place where your own poll files (see "Setup
checklist"). The response per monitor is the same.

- **M1 Cost spike**: open the Langfuse dashboard → Cost, group by model /
  trace name. Look for a runaway loop (same trace name repeating), an
  unexpected model (check `modelFor` roles / `MW_MODEL_*` overrides), or a
  legitimate traffic increase (→ raise the threshold via the review cycle).
  An alert does not stop a runaway spend. The limit set in the provider's
  console can (ADR-0199).
- **M2 Error count**: filter Observations by `level=ERROR`, read the error
  payloads. Provider outages and rate limits show up here — check the
  provider status page before touching code. App-side stack traces belong to
  Sentry (ADR-0032); Langfuse errors are LLM-call-shaped. To find the Sentry
  event for a Langfuse error (or vice versa), see "Error⇔trace
  cross-referencing" below.
- **M3 Latency p95**: inspect the slowest generations. Hung tool loops and
  missing abort signals are the usual suspects (`AbortSignal.timeout` is the
  house pattern). The Observations list also holds the records named
  `mw.reaction_lane_latency`, which run to minutes and days and which M3 does
  not count: read past them when sorting by latency.
- **M5 Quality**: in Langfuse → Scores, filter by name `promptfoo.pass_rate`
  and environment `ci`, take the first bad score and open the Actions run
  from its `comment` (the run URL; `metadata.runUrl` holds the same). The
  score's `traceId` is the run's key; no trace is written under it. The same
  reading from the API:
  `curl -s -u "$LANGFUSE_PUBLIC_KEY:$LANGFUSE_SECRET_KEY" "$LANGFUSE_BASE_URL/api/public/v3/scores?name=promptfoo.pass_rate&environment=ci&fields=core,details&limit=20" | jq -r '.data[] | [.timestamp, .value, .comment] | @tsv'`.
  Diff `main` since the last good run. The live eval runs on `main` only, so a
  regression can land through a PR whose author did not run the lane locally.
  Reproduce it locally with
  `pnpm --filter @matchwire/evals eval:ci`.
- **M5 with a worst value of 0**: most likely no score arrived for two days,
  because an empty window reads as 0. The write-back pipeline is then broken.
  Check the nightly eval run logs for the "Report eval scores" step (skipped =
  missing secrets; warned = ingestion failure), then Langfuse status.
  It says nothing about `retrieval-live`: that job's own write-back is
  skipped when it fails, and M5 never read it.
- **Provider credit exhaustion**: every environment's keys belong to one
  Anthropic organization and one OpenAI organization, so local, dev and prod
  fail together. Generation symptoms (imports
  “Import failed. Wait a moment and try again”,
  rewrite, query interpretation) are Anthropic. The first sign is usually one
  Sentry event, `model call refused by the provider` at level `error`, from the
  web server or the backend: it comes from every model call the provider
  refused for good — a revoked key, exhausted credit, a request it will not
  accept, a success status with no answer in it — whichever feature made the
  call. Its tags hold the word below (`provider_failure`) and the model role
  (`model_role`); its `provider_refusal` context holds `suppressed`, the number
  of the same word's refusals in that process held back since the last event.
  Each process sends one event per word per hour, so a steady count of events
  means the refusals have not stopped. Busy, rate-limited, unreachable and
  timed-out calls send none. Read what the provider answered
  first: every attempt of a model call that the provider failed, or that
  never reached it, writes one line to its process's log, `model_call_failed { cause, role }`, and the same word on
  the attempt's span in the trace backend as `mw.provider_failure` (the span
  named `….doGenerate`, beneath the call that names the function).
  `provider_<status>` is the provider's HTTP status — `provider_401` a key it
  refuses, `provider_429` and `provider_529` its rate limit and overload;
  `provider_unreachable` is the network; `degraded_response` is a success
  status whose body is not the model's answer. Exhausted Anthropic credit is
  `provider_400`, the word a request the provider will not accept for any
  other reason also gets — the word cannot tell the two apart, so confirm
  with the minimal request below. A call that timed out writes no line.
  An import whose model call failed says the same word while a retry
  remains: the worker's `Failed task … (profile_import:process_source …)` or
  `(org_import:process_source …)` line and Graphile's `last_error` read
  `import source: extraction unavailable (<word>)`. A refusal no retry helps —
  `provider_401`, `provider_400` — fails no job: the import row turns `failed`
  on the first attempt, so its word is on the `model_call_failed` line alone.
  The provider's own wording is written in none of these.
  Search and indexing symptoms
  (“Free-word search is currently unavailable. Browsing still works.”, `ReindexEmbeddingUnavailableError`)
  are OpenAI embeddings. The same embedding symptoms appear when the key is
  missing, refused or invalidated by the provider, or the provider cannot be
  reached, so read the cause before assuming credit: the worker's
  `Failed task … (rag:reindex_job …)` line and Graphile's `last_error` carry
  it in parentheses — `re-index embedding unavailable (<cause>)`.
  A search has no queue behind it, so a search whose query could not be
  embedded writes one line to the log of the process that served it:
  `query_embedding_failed { cause: '<cause>' }`. That process is the web
  server for the job search page and the occupation field, and the process
  that serves the MCP entrance for a tool. Count the lines by cause there.
  One line is one failed call to the provider, however many attempts the SDK
  made, and it holds the word and nothing else of the failure. An answer
  that the provider gave and a search then refuses, with no vector or a
  vector of the wrong width, writes no line.
  `provider_429_insufficient_quota` is exhausted credit;
  `provider_401_invalid_api_key` is a key the provider refuses (replace the
  key — a purchase does not help); `key_missing` is a key absent from that
  service's wiring; `provider_unreachable` is the network; `timeout` is a
  provider that did not answer a search within eight seconds; a bare
  `provider_<status>` is the provider's HTTP error status; `degraded_response`
  is an answer that cannot be used (a wrong vector count or width, or a body
  that is no embeddings response); `unknown` is a failure none of these
  describes. The word is all the worker log, `last_error` and the
  `query_embedding_failed` line hold of the
  cause — the provider's own wording is never written there. The nightly
  `retrieval-live` job names the same word on its red line,
  `live golden lane: embedding failed (<cause>)`, and prints nothing else of
  the failure (ADR-0019). When no index task
  has failed, confirm with a minimal request to `/v1/messages` or
  `/v1/embeddings` using that service's own key (web owns rewrite and search,
  the worker owns imports and reindexing — a 502 in one service can also be a
  key missing from its wiring). Recovery from exhausted credit is a purchase
  or auto-reload in the provider's billing console.
- **A model the provider retired**: the provider answers a model id it no
  longer serves with a 404, and no retry helps. Nothing watches the
  provider's model list, so a retirement surfaces only where the model is
  called: in the nightly eval workflow and in the product's own calls. The
  product calls only the `fast` role. When the `fast` model is gone, the
  `smoke:live` step turns red: every seam prints
  `REJECTED <seam> — provider_404`, and the `::error` line says that the
  provider refuses the schema, but the word `provider_404` on it means the
  model is gone. A product call to the `fast` role sends Sentry
  `model call refused by the provider` with `provider_failure` `provider_404`
  and `model_role` `fast`, and the process log writes
  `model_call_failed { cause: 'provider_404', role: 'fast' }`. The Promptfoo
  step generates through `modelFor("fast")` and grades with the `reasoning`
  id written into `packages/evals/promptfooconfig.yaml`, so a retired
  `fast` or `reasoning` model also turns that step red through cases that
  error. To recover, change the role's entry in
  `DEFAULT_MODEL_IDS` in `packages/agent/src/model.ts`, for `reasoning` also
  the id in `promptfooconfig.yaml` (`promptfoo-config.test.ts` fails while the
  two differ), and run the evals on the new model the way ADR-0144 describes
  before the change merges. Setting `MW_MODEL_FAST` in an environment serves
  that environment's product calls as a stopgap, but the eval workflow passes
  no `MW_MODEL_*` to either step, so `smoke:live` and the Promptfoo step stay
  red until the ids change.

## Reaction-lane latency

Reaction health is the elapsed time from an event to its written outcome
(ADR-0199). Three lanes record it, each once, at the first outcome only:

| Lane (`mw.reaction_lane`)        | From                            | To                                       |
| -------------------------------- | ------------------------------- | ---------------------------------------- |
| `application_to_fit_judgement`   | the application                 | the pair's first fit judgement           |
| `slot_proposal_to_response`      | the interview slot proposal     | the first response to it                 |
| `onboarding_to_first_assessment` | the person finishing onboarding | the first assessment the person receives |

Each record is one span named `mw.reaction_lane_latency` in a trace of its own.
It starts at the event and ends at the outcome, so its duration is the elapsed
time, and the application puts two attributes on it: `mw.reaction_lane` and
`mw.latency_ms`. No person, job or slot is on it.

**In Langfuse** the record is an observation of type SPAN named
`mw.reaction_lane_latency`; its latency is the elapsed time, and its start
time — and its trace's timestamp — is the event's, not the outcome's, so a
time filter selects by when the event happened. M3 does not count it — the
monitor's `Observation Name` filter leaves the name out (see "Monitor
inventory" above), so a slow lane raises no alert and is read here — and M3's
one-day window, like any time filter, takes an observation by its start time
(measured on the local stack and read in Langfuse's source, not watched on
Cloud).
The lane is under
the span's attributes, which by Langfuse's documentation the UI's filters do
not reach, so the per-lane reading goes through the public API
(`GET /api/public/v2/observations`, the one Langfuse Cloud serves after its
v4 cut-over):

```sh
# LANGFUSE_BASE_URL, LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY of the project;
# ENVIRONMENT is prod, dev or local; FROM is an ISO-8601 time. For the next
# page, append `&cursor=<the cursor the previous call printed>`.
curl -s -u "$LANGFUSE_PUBLIC_KEY:$LANGFUSE_SECRET_KEY" \
  "$LANGFUSE_BASE_URL/api/public/v2/observations?name=mw.reaction_lane_latency&environment=$ENVIRONMENT&fromStartTime=$FROM&fields=core,basic,metadata&limit=100" \
  | jq -r 'def attr($k): (.metadata[("attributes." + $k)] // .metadata.attributes[$k]);
    (.data
      | group_by(attr("mw.reaction_lane"))[]
      | (map(attr("mw.latency_ms") | tonumber) | sort) as $ms
      | [(.[0] | attr("mw.reaction_lane")), ($ms | length), $ms[($ms | length) * 0.95 | ceil - 1], $ms[-1]]
      | @tsv),
    "next cursor: \(.meta.cursor // "none")"'
```

Each line is a lane, its number of records, and the p95 and the maximum of the
elapsed milliseconds; the last line is the cursor of the next page, or `none`
on the last one. The numbers are per page: to summarise more than one page,
collect the pages first. `metadata` comes back only when `fields` names it,
and in two shapes, both of which the `attr` reader accepts: a record written
through the v4 path is flattened to `metadata["attributes.mw.reaction_lane"]`
(with `mw.latency_ms` as a number), while a record carried over from the v3
tables keeps the nested `metadata.attributes["mw.reaction_lane"]` (with the
milliseconds as a string). The local compose Langfuse (`langfuse/langfuse:3`,
legacy write mode) answers only the old `GET /api/public/observations`, with
the nested shape; the v2 shape above was measured on that same 3.225.5 image
switched to the v4 write mode (`LANGFUSE_MIGRATION_V4_WRITE_MODE=events_only`
with the opt-in flag and Langfuse's own `dev-tables.sh` tables), not on a
Cloud response.

**On an OTLP backend** (`OTEL_EXPORTER_OTLP_ENDPOINT`) it is the span of the
same name, with the same two attributes — query by span name and group by
`mw.reaction_lane` in that backend's own terms.

**With no trace backend configured** the record is not kept anywhere: it goes
to no log, no table and not to Sentry.

## Error⇔trace cross-referencing (Sentry ⇄ Langfuse)

**Sentry events and Langfuse traces have no shared trace ID.** Match them
manually using **environment**, **time window**, **functionId** and
**release**. ADR-0020 explains when to revisit this procedure in
"Error and trace correlation".

**Sentry → Langfuse** (you have an error event, you want the LLM trace):

1. From the Sentry event, note `environment`, the event timestamp, and the
   `release` (`v<version>`).
2. Find the LLM call in the stack trace. Follow its telemetry settings
   back to `telemetrySettings("<functionId>")` and note the `functionId`.
   If the call has no telemetry settings, check the wiring before
   searching for a trace.
3. In the Traces view of your Langfuse project, filter by the same
   environment (`prod` or `dev`), release (`v<version>`) and functionId.
   Search a few minutes on either side of the Sentry event.

**Langfuse → Sentry** (you have a trace/observation, you want the error
event):

1. Note the trace's environment, release (`v<version>`, the same tag
   Sentry uses), observation timestamp and functionId.
2. Map the functionId back to its call-site code location (search for
   `telemetrySettings("<functionId>")`).
3. In Sentry, filter issues/events by the matching `environment`, the trace's
   `release`, and the same ± few-minutes window; the call-site file/function
   narrows the stack-trace match.

Known limits:

- Older Langfuse traces predate release tagging. If the trace has no
  release, use the environment, time window and functionId.
- Concurrent requests hitting the same functionId in the same time window are
  **not reliably distinguishable** — the four keys narrow candidates, they do
  not prove identity. Treat a match as probable, and corroborate with error
  payload contents (provider error codes, model ids) before acting on it.

## Threshold review cycle

The first thresholds of a near-zero-traffic system are placeholders. Review
**monthly** (or after any marked traffic change):

1. Open the Langfuse dashboards and compare your recorded thresholds against
   the actual distributions (daily cost, p50/p95 latency, error counts, score
   trends), and the inventory table against the definitions that you run.
2. On false positives: widen the window first, relax the threshold second.
3. Change a threshold, a window or a filter where your monitors are evaluated,
   and record it in your own operational configuration, because Langfuse's UI
   has no history.
   Change the inventory table in this file, as a PR, only when a window, a
   filter, a monitor or the M5 floor changes.
4. Review the Sentry trace sample rate. By default the web app samples
   100% of traces (`tracesSampleRate` 1.0). Once traffic grows, reduce the
   rates in the deployment environment. Set `SENTRY_TRACES_SAMPLE_RATE`
   on the server and redeploy. Set `VITE_SENTRY_TRACES_SAMPLE_RATE` on
   the client and rebuild. Neither change needs a PR.
   Each rate decides its own requests (ADR-0020,
   "Error and trace correlation"): the server's rate decides a request that
   brings no trace (a document request, a caller that is not the page) and the
   page's own requests while that page load's trace is current; the client's
   rate decides an in-app navigation and the requests made during it, and the
   server follows that decision. Lowering one alone leaves the other's share
   of the server's transactions where it was — lower both. The server
   continues only a trace whose `baggage` names the organisation in its own
   DSN, so another party's `sentry-trace` neither adds nor removes a
   transaction (under a DSN whose host carries no organisation id, a
   self-hosted Sentry, it is the other way round: a caller that names no
   organisation is continued, as before). Neither rate is a ceiling against a caller who means to raise
   the volume — the organisation id and the browser's DSN are both public;
   that ceiling is the quota and rate limits set in Sentry itself.
5. Review the LLM provider data terms. Follow the triggers in
   `docs/llm-provider-data-terms.md` §6, including changes to provider
   terms, SDKs and model defaults.

## Trace retention & PII

Exported spans omit prompts and outputs by default (ADR-0020, "PII posture").
The opt-in (`MW_TELEMETRY_RECORD_IO=true`) is set only in local `.env`
(self-host compose Langfuse — no third-party egress). **Do not set it in
prod/dev on Railway (IaC)** while the trace backend is third-party (Langfuse
Cloud): recorded content there is outside consent and `erasePerson` reach.
Flipping that rule is a maintainer decision that requires a consent/erasure
path to the trace store first, recorded in ADR-0020.

Retention is an operational (UI/backend) setting, not code:

- **Langfuse Cloud**: set the project's data retention to **30 days**. For an
  erasure request that cannot wait for the window, delete the matching traces
  manually in the UI (filter by functionId / metadata, e.g. `candidateId`).
  A trace older than the rule that keeps only an error's type on a span may
  hold a provider's wording on a failed call's span; the same window ages it
  out.
- **Self-host compose Langfuse (local)**: developer's own machine, full-content
  traces by design; `just down` / volume removal is the eraser. No policy.
- **Generic OTLP backend** (`OTEL_EXPORTER_OTLP_ENDPOINT`, e.g. Phoenix): apply
  the same 30-day intent with that backend's own retention mechanism before
  pointing prod at it.

During the monthly threshold review, also confirm that the retention setting of
your backend still matches this section (the UI has no history; this file is
the record).

## Future work (revisit when prod traffic exists)

- **Online LLM-as-a-Judge** on prod traces (managed evaluators, sampled):
  complements the offline `ci` scores with a live quality signal. Deferred:
  per-assessment cost ($0.01–0.10) and judge-quality management are not worth
  it at zero traffic.
- **Token throughput monitor**: add when there is a baseline to alert against.
