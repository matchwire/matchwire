import type { ConnectorFetchFn } from "./http";

/** One scripted answer: `stream`, else `bytes`, else `body`, JSON-stringified unless a string. */
export interface FakeConnectorResponse {
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
  bytes?: Uint8Array;
  stream?: ReadableStream<Uint8Array>;
}

/**
 * A recording fake fetch answering per-URL scripted responses (the worker
 * tests' `fakeFetch` shape). Script keys match on the exact URL, or as a
 * prefix when they end with `*`.
 */
export function fakeConnectorFetch(script: Record<string, FakeConnectorResponse | Error>) {
  const calls: Array<{
    url: string;
    method: string;
    headers: Record<string, string>;
    body?: string;
  }> = [];
  const impl: ConnectorFetchFn = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body });
    const key = Object.keys(script).find((candidate) =>
      candidate.endsWith("*") ? url.startsWith(candidate.slice(0, -1)) : url === candidate,
    );
    const scripted = key === undefined ? undefined : script[key];
    if (scripted === undefined) throw new Error(`unscripted connector fetch: ${url}`);
    if (scripted instanceof Error) throw scripted;
    const text =
      typeof scripted.body === "string" ? scripted.body : JSON.stringify(scripted.body ?? {});
    const bytes = scripted.bytes && new Uint8Array(scripted.bytes);
    return new Response(scripted.stream ?? bytes ?? text, {
      status: scripted.status,
      headers: scripted.headers,
    });
  };
  return { impl, calls };
}
