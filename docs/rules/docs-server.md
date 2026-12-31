# The docs server

- The docs server reads no request body: in production
  `apps/docs/server.mts` answers 413 to a request that states one, before
  Next sees it (ADR-0254).
- It hands Next only a path asked with `GET` or `HEAD`, and without `Range`,
  `If-Match`, `If-Unmodified-Since` and `x-middleware-prefetch`, because Next
  answers those with a failure or a stand-in body (ADR-0259).
- A docs route that needs a body, another method — `OPTIONS` included — or
  one of those headers starts by changing these rules and the server, not by
  working around them in the route (ADR-0254).
- The docs server writes no file to answer a request, and Next's image
  optimisation stays off (ADR-0256).
- It renders no path that the build does not know: such a path gets the
  build's one 404, which no shared cache may keep (ADR-0258).
