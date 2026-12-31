# 0018 — Model routing, caching & cost: AI SDK roles with exposure-safe cache boundaries

Status: Accepted (2026-06-23, revised 2026-07-20)

## Context

matchwire calls language models for tasks with different latency, cost, and
quality needs. Concrete model ids must not spread across call sites, and cost
controls must not violate the matching engine's exposure-or-fail contract
(ADR-0072). A separate gateway is operationally expensive while the product
uses one provider, but the architecture needs an explicit adoption seam.

## Decision

Route every model call by logical role through the AI SDK provider abstraction.
`@matchwire/agent` exposes `modelFor(role)` over two roles:

- `fast` for low-latency classification, extraction and generation;
- `reasoning` for deep reasoning work and evaluation.

Each role is overridable through `MW_MODEL_<ROLE>`. `modelFor` is the single
place where a role becomes a provider/model id. Production call sites name a
role and never a concrete id. Being the one place every call passes, it is
also where a failed attempt names what the provider answered: the model it
returns writes one word of a closed vocabulary on the attempt's span and one
`model_call_failed` line, and throws the same error on (ADR-0020).

**Which concrete model and effort each role gets is written policy, not a
per-release debate: ADR-0144.** Each role optimizes its own binding constraint,
an effort step is bought only when the gain is outside measurement noise, and
third-party indices are priors while this repo's eval gate (ADR-0019) is the
arbiter — the rules and their derivations live there, not here. This ADR holds the rule for
the seam; ADR-0144 holds the rule for how the seam is filled.

Use the cheapest cost controls before adding a gateway:

- **Provider prompt caching:** pass
  `providerOptions.anthropic.cacheControl` on the AI SDK call and keep
  stable system/tool prefixes first.
- **Budget estimation/kill switches:** add a pricing-aware estimator when
  per-organization budgets become a product requirement. It remains outside the
  hot path until that trigger exists.

### Cache boundary

Search and match result sets are never cached: not ranked results from the
candidate's job search (`searchJobsForViewer`), `matchJobsForPerson`, or
`matchPersonsForJob`, and not their REST/MCP envelopes. ADR-0072 makes
returning results inseparable from `recordImpressions`. Serving a cached set
without a new impression loses an exposure; pre-logging a cache hit can record
a set the caller never receives.
Any future reuse must remain behind the same return-boundary choke point and
record impressions for every actual serve.

A read surface may cache a result for redisplay only when the system
has already recorded the exposure or explicitly exempts that surface.
The cache must never bypass the impression check.

A free-word query's embedding is an input to the search, not a result set: the
web tier may keep it inside its own process for minutes, per person and per
embedding model, under a digest and never the words themselves, while the
search and its impression write run on every read.

### Gateway trigger

Do not run a model gateway while one provider and simple env overrides satisfy
the product. Introduce one only when at least one of these needs is real:

- multiple providers behind one endpoint;
- hard per-key or per-organization budgets;
- automatic provider failover for rate limits/outages;
- virtual-key issuance and rotation.

The gateway replaces only the provider construction behind `modelFor`; roles
and call sites remain unchanged, and the naming of a failed attempt stays in
`modelFor`, around whichever provider is behind it. Prefer a TypeScript-native Portkey gateway or
a small Go gateway such as Bifrost. LiteLLM remains the choice when its
per-key budget features outweigh the Python sidecar. Any gateway release is
exactly pinned and supply-chain verified before deployment.

## Alternatives considered

- **Hard-code model ids at call sites** — makes every quality/cost retune a
  cross-repository edit and removes the gateway seam.
- **Adopt LiteLLM or another gateway immediately** — adds a service, key store,
  and failure surface before multi-provider routing or budgets need them.
- **Cache search/match responses** — breaks the logged-exposure equivalence
  even when the cached ranking itself is correct.
- **Reuse complete model responses** — a repeated prompt can need a fresh
  answer when its context changes. We removed `responseCacheMiddleware`,
  `withCache` and their Redis client `getRedis` because no feature used them.
- **Cache streaming responses** — complicates partial delivery and replay;
  streaming remains direct.

## Consequences

- Model retuning is configuration or role selection, not model-id churn.
- The provider can reuse stable prompt prefixes. Each model call still
  asks the provider to generate an answer.
- Every matching exposure still passes through `recordImpressions`, so cost
  optimization cannot silently corrupt learning/audit data.
- A future gateway migration is contained to `modelFor` and has explicit
  product triggers rather than a calendar phase.
