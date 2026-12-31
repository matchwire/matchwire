import { ensureWorkerSchema } from "@matchwire/jobs";
import { shutdownObservability, startObservability } from "@matchwire/observability";
import { createApp } from "./app";
import { bootEdition } from "./edition-boot";
import { stopOnSigterm } from "./server-stop";

// LLM tracing (ADR-0020): register the OTel span processor before any
// LLM call site can run. No-op without Langfuse/OTLP env, so dev and CI are
// untouched.
startObservability();

// DB write choke points enqueue via raw SQL `graphile_worker.add_job` in
// their own transaction, so guarantee the queue schema before the first
// write (this process serves the HTTP MCP transport). Idempotent; the
// worker migrates again via run(). Skipped when no database is
// configured — features degrade gracefully in dev.
if (process.env.DATABASE_URL) {
  await ensureWorkerSchema();
}

// Edition resolution precedes listen (ADR-0131): the `/mcp` route's
// per-request `createMcpServer` reads the process's decided edition and
// hard-errors on an undecided state — never a silent community fallback.
await bootEdition();

// Railway (and most hosts) inject PORT; default to 8080 locally. Dev uses the
// namespaced MW_BACKEND_PORT because generic PORT is also read by sibling dev
// servers (Next.js docs) and would be stolen under `turbo run dev`.
const port = Number(process.env.MW_BACKEND_PORT ?? process.env.PORT ?? 8080);
// Every address unless HOST names one; a test that starts this process names
// 127.0.0.1 (docs/decisions/0178).
const host = process.env.HOST || undefined;

// Sentry's error capture (ADR-0032) is seated INSIDE `createApp`, ahead of
// the terminal envelope handler — added here instead, it would sit
// after a handler that ends the chain and never run.
const app = createApp();
// The line carries the port the kernel chose when the configured one is 0 —
// a test that starts this process reads it there (docs/decisions/0178).
const onListen = () => {
  const address = server.address();
  const bound = address !== null && typeof address === "object" ? address.port : port;
  console.log(`[backend] listening on http://${host ?? "localhost"}:${bound}`);
};
const server = host ? app.listen(port, host, onListen) : app.listen(port, onListen);

// Railway sends SIGTERM on redeploy. The requests already taken are answered
// and the listener closed first (./server-stop.ts); then the buffered spans
// are flushed. The flush never rejects and resolves within two seconds, so
// from there this exits 0 inside that bound whatever the trace backend does.
stopOnSigterm(server, () => {
  void shutdownObservability().finally(() => process.exit(0));
});
