import type { ConnectorFetchFn } from "./http";

/** One scripted answer; `body` is JSON-stringified unless it is already a string or bytes. */
export interface FakeConnectorResponse {
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
  bytes?: Uint8Array;
}

/**
 * A recording fake fetch answering per-URL scripted responses (the worker
 * tests' `fakeFetch` shape, widened with `arrayBuffer`). Script keys match on
 * the exact URL, or as a prefix when they end with `*`.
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
    const headers = new Map(
      Object.entries(scripted.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value]),
    );
    const text =
      typeof scripted.body === "string" ? scripted.body : JSON.stringify(scripted.body ?? {});
    return {
      status: scripted.status,
      headers: { get: (name: string) => headers.get(name.toLowerCase()) ?? null },
      text: async () => text,
      arrayBuffer: async () => {
        const bytes = scripted.bytes ?? new TextEncoder().encode(text);
        return bytes.buffer.slice(
          bytes.byteOffset,
          bytes.byteOffset + bytes.byteLength,
        ) as ArrayBuffer;
      },
    };
  };
  return { impl, calls };
}
