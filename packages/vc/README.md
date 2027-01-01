# @matchwire/vc

[Package map](../README.md) · [Domain persistence](../db/README.md)

Stateless verification of external credentials in SD-JWT VC and VC-JWT formats.
It parses the presented credential, resolves issuer keys, verifies JOSE
signatures and selective disclosures, checks validity windows, and reads
Bitstring Status List revocation state.

## Integration boundary

The public entrypoints are `parseCredential` and `verifyCredential`, with
injected fetch/time dependencies for deterministic checks. Supporting modules
cover [issuer keys](src/issuer-keys.ts), [disclosures](src/sd-jwt.ts),
[status lists](src/status-list.ts), and [URL validation](src/url-guard.ts).
See [the exports](src/index.ts) for the refusal types.

`assertFetchableUrl` judges how a fetch target is written. `guardedFetch`
([source](src/guarded-fetch.ts)) is a GET or POST that also judges what the
name resolves to: it resolves the name once, puts every resolved address
through the same rules, connects to a checked address itself with the name as
the TLS server name and `Host`, and returns redirects unfollowed so the caller
checks each hop the same way. A POST sends a string body with its
`Content-Length`. A caller that reads no body can ask for the status only: the
connection closes at the status and headers, and the answer has no body. It
refuses, without resolving or connecting, in a process that sends https through
an environment proxy. The engine's default fetch (`defaultFetch`, for issuer
keys and status lists) is a GET through it, and so is the person-webhook POST
in `@matchwire/jobs`. `createGuardedFetch`
takes the resolver and the trust anchors for tests. The resolving and the
address check are also `resolveFetchableAddresses`, and the environment-proxy
check is `isEnvProxyInEffect`, for a caller that opens its own connection to a
checked address — the thumbnail browser's network gate in `@matchwire/jobs`.

`readBodyCapped` ([source](src/capped-body.ts)) reads the body of such an
answer up to a byte cap and cancels the rest, whatever `Content-Length` says.
The worker's URL imports, the web app's favicon proxy, the requests of
`@matchwire/connectors`, and this package's own fetches read through it. A
credential whose issuer serves key documents over the cap is refused as
`invalid_proof`. One whose status list is over the cap is refused as
`status_unavailable`, and the daily recheck leaves such a claim as it is.

This package does not persist credentials or determine whether an issuer is
accepted by an organization. The database layer's `verifyExternalCredential`
operation checks the organization registry before invoking network verification
and owns promotion into stored claims. A valid signature alone is insufficient
to bypass that registry or change a profile.

## Checks

From the repository root:

```bash
pnpm --filter @matchwire/vc test
pnpm --filter @matchwire/vc typecheck
pnpm --filter @matchwire/vc mutate
```

`mutate` runs Stryker over this package's modules listed in
`stryker.config.json`, locally and in the shared PR mutation job, which measures
this package only when the PR diff reaches it — a file its sandbox copies, a
workspace or external dependency, or the shared Vitest floor, as decided by
`scripts/mutation-affected.mjs` and turbo's dependency graph — in a
repository-root sandbox that includes
the shared Vitest configuration and only this package's tests and mutation
targets. Before Stryker starts, the script stops and names the rebuild when a
workspace dependency's `dist` is missing or older than its `src`, since the
tests read it. HTML and JSON reports stay in `packages/vc/reports/mutation/`; CI
retains successful and failed measurements for seven days
([ADR-0045](../../docs/decisions/0045-testing-ai-generated-code.md)).

Use the database integration lane when changing the surrounding registry,
promotion, or persistence behavior.
