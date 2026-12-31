# 0280 — The app decides the address of a request once

Status: Accepted (2026-12-27)

## Context

Several limits count by the address a request came from: the auth library's
limit on sign-in and single sign-on, org signup's two limits, and the
backend's budget for requests without a valid credential (ADR-0277, ADR-0268).
Behind a proxy the connection's own address is the proxy's, so the client's
arrives in a header.

Proxies do not agree on that header. Some write the client's address in
`X-Real-IP` themselves, over whatever was there. Others append to
`X-Forwarded-For`, which can then hold text the sender wrote, the client's
address and the addresses of further proxies. Which entry is the client's
depends on how many proxies there are, and that is known to the operator and
not to the code.

The readers differ too. The auth library takes `X-Forwarded-For` only when it
holds exactly one address, and it also reads requests that the app built from
the one it received. The backend is an Express app, the web app a framework
behind one. A rule kept in each reader is a rule that can differ in each.

The auth library also hands the address over with each new session, to be
stored on the session's row.

## Decision

**One function finds the address of a request, by one setting,
`MW_TRUST_PROXY`, in the web app and in the backend. The web app calls it once,
at the door of its server, and what stands behind the door reads the result.
No session record keeps an address.**

- **The setting names where the address is.** `x-real-ip` reads that header,
  for a proxy that writes it itself. A number of proxies, `true`, `false` and a
  list of addresses and subnets mean what they mean to Express, and are read
  by the package Express reads them with. Unset, it is `x-real-ip` on Railway,
  whose documentation names that header for the client's address, and one proxy
  everywhere else.
- **An address is exactly one valid IP address.** Anything else (two headers
  joined, an address with a port, a word) is a request without a known address.
  Such requests share one count, so an address that cannot be read never loosens
  a limit.
- **An address has one spelling.** An IPv4 address written as IPv6 is counted
  as IPv4, and an IPv6 address in its short form. The auth library then counts
  IPv6 addresses by their /64 network, which is its own default.
- **A setting that cannot be read stops the process as it starts**, and the
  error names the setting. A limit that counts by the wrong address looks like
  one that works.
- **The web server replaces `X-Forwarded-For` with the address found**, before
  anything else reads the request, or removes the header when there is none.
  The auth library's default rule, org signup and a request built from the
  received one then all read one value. Code that builds such a request copies
  the header.
- **The web server leaves Express's own `trust proxy` off.** The framework's
  request handler reads that setting too, and would take the app's own URL from
  `X-Forwarded-Host` and `X-Forwarded-Proto`.
- **The function is an entry of its own in the cache package**, beside the
  limiters that count by it. What it loads imports no module of Node's, because
  the web server loads it before the error-monitoring SDK has instrumented
  `node:http` (ADR-0032).
- **A new session's address is stored as null, in both realms.** No feature
  reads it, and a session lives for up to thirty days. The column stays,
  because the auth library's schema names it.

## Alternatives considered

- **The auth library's own list of trusted proxies** — it takes addresses and
  subnets, not a number of proxies, and a hosting platform does not always
  publish the addresses of its edge. The other readers would keep rules of
  their own.
- **A number of proxies as the default everywhere** — right only while the
  number is right. A platform that puts one more machine in the chain moves
  the client's entry, and nothing reports it.
- **A setting for each reader** — an operator describes one proxy chain, and
  two settings can describe it in two ways.
- **Express's `trust proxy` in the web server** — see above; it decides more
  than the address.
- **Turning the library's reading of addresses off** — it turns the limits off
  as well.
- **Keeping the address on the session, for a list of a person's sessions** —
  there is no such list. A feature that needs it can store it when it exists,
  with its purpose stated to the person.

## Consequences

- An operator behind a proxy describes it once, for sign-in, org signup, MCP
  and the API.
- An installation outside Railway that sets nothing keeps its default of one
  proxy. An installation with no proxy sets `0`.
- The auth library and org signup follow the setting as the backend does. Under
  a setting that reads `X-Forwarded-For` they count by the address it selects,
  and without the header, or under `0`, by the connection's address.
- Under `x-real-ip`, a request without that header has no known address. If a
  platform stops sending it, all requests share one count and the auth library
  writes a warning. The setting changes that without a release.
- A proxy that writes ports into `X-Forwarded-For` gives no readable address.
  Its operator uses `x-real-ip` or has the proxy leave the port out.
- `react-router dev` does not run the server, so nothing decides the address
  there. The auth library's limits are off in development.
