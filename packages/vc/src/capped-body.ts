/** The part of a `Response` a bounded read uses. */
export interface CappableResponse {
  headers: { get(name: string): string | null };
  body: ReadableStream<Uint8Array> | null;
}

/**
 * Read a body of at most `cap` bytes, or `null` when it is larger. A
 * `Content-Length` over the cap is refused unread; a missing or wrong one
 * cannot carry the read past the cap, because the bytes are counted as they
 * arrive and the rest is cancelled. A read that fails throws what the stream
 * threw.
 */
export async function readBodyCapped(
  response: CappableResponse,
  cap: number,
): Promise<Uint8Array | null> {
  const declared = response.headers.get("content-length");
  if (declared !== null && Number(declared) > cap) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  if (response.body === null) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > cap) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}
