# @matchwire/cache

[Package map](../README.md) · [Development](../../docs/development/README.md)

Shared rate limits on Redis, local counters and the address a limit counts by.
Applications choose where to apply limits; this package does not cache searches
or match result sets.

## Configuration and use

Set both `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` for the hosted
Redis HTTP client. A plain Redis TCP service, including the local Compose
Redis, does not provide that API.

- `isCacheEnabled()` checks for both settings. `getRateLimitRedis()` throws
  when either is missing.
  Optional callers must check before accessing Redis.
- `createRateLimiter` uses Upstash for a shared limit across processes. When
  the store cannot count, `limit` throws a `RateLimitStoreError` whose message
  is `rate limit store failed: <kind>` — the name of what the client threw,
  and a system error code such as `(ECONNREFUSED)` when there is one; a name
  or a code that is not shaped like one is not copied. It never holds the client's own message, which quotes the counted key, and has
  no `cause` (`docs/decisions/0267`). When the store does not answer within
  `RATE_LIMIT_STORE_WAIT_MS` (one second), `limit` resolves with
  `success: true` and `reason: "timeout"`: nothing was counted, and `limit`,
  `remaining` and `reset` say nothing.
- `remaining(identifier)` on the same limiter reads what is left of a budget
  without counting a request, so a caller can refuse an identifier that is
  out of budget before doing the work its count comes after. It throws the
  same `RateLimitStoreError` and stops waiting after the same second, with
  `reason: "timeout"`. `createMemoryRateLimiter` answers it from its own log.
  The type of a limiter that has it is `RateLimitGate`; `RateLimiter` stays
  the type of one that only counts.
- `getRateLimitRedis()` supplies one client for all counters.
  The client retries twice. With those retries, it gives up on a refused
  connection in about a fifth of a second. A caller stops waiting after
  `RATE_LIMIT_STORE_WAIT_MS`. The client cancels each outstanding request
  after twice that interval to close the connection (ADR-0269).
  `createRateLimiter` bounds the wait for you. If you use the client
  directly, bound the wait yourself.
- `createRateLimitFailOpenRecorder(errorLines, captureException?)` is the
  record a caller keeps when it lets a request through because the limiter
  threw or timed out: `storeFailed(error)`, `storeTimedOut()` and
  `storeAnswered()` write `rate limit fail-open: <cause> passed=<n>` and
  `rate limit fail-open ended passed=<n>` on stderr, at most once per five
  minutes each, and hand the error to the capture given. `errorLines` is the
  process's fold of an error into log lines (`errorLogLines` in
  [db](../db/README.md)); this package cannot depend on it. One recorder
  holds one count: the backend makes one per app, the web app one per process
  (`docs/decisions/0267`, `0268`).
- `rateLimitStoreError(thrown)` makes the same kind-only error from whatever
  a store client threw, for a caller that counts on the store directly.
- `createMemoryRateLimiter` is process-local. It loses state on restart and
  cannot enforce a shared limit across replicas.

## The address of a request

`@matchwire/cache/client-address` finds the address a request came from, for
the web app and the backend alike (`docs/decisions/0280`). Nothing else in the
product reads `MW_TRUST_PROXY` or picks an address out of a header.

- `clientAddressRule(env)` reads the setting once, as a process starts, and
  throws an error that names it when it cannot be read.
- `clientAddress(req, rule)` answers the one address, or `null` when there is
  no text that is exactly one IP address. A caller counts requests without an
  address under one shared key.

| `MW_TRUST_PROXY`                                       | The address                                               |
| ------------------------------------------------------ | --------------------------------------------------------- |
| `x-real-ip`                                            | the one value of `X-Real-IP`                              |
| a number, `true`, `false`, a list of addresses/subnets | as Express reads it: `X-Forwarded-For` and the connection |
| unset, `RAILWAY_ENVIRONMENT_NAME` set                  | as `x-real-ip`                                            |
| unset, elsewhere                                       | as `1`                                                    |

The entry is apart from the index and loads no module of Node's: the web
server imports it before its error-monitoring SDK has instrumented `node:http`.

Never cache search or match results. Each request must check disclosure and
eligibility for the current viewer.

## Source and checks

Start with [the public exports](src/index.ts), [Redis configuration](src/redis.ts),
[the shared limiter](src/ratelimit.ts), [the address](src/client-address.ts) and
[the fail-open record](src/ratelimit-fail-open.ts).

```bash
pnpm --filter @matchwire/cache test
pnpm --filter @matchwire/cache typecheck
```

Run these commands from the repository root.
