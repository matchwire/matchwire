import {
  type AnonymousProfileReturn,
  announceAnonymousProfileReturn,
  anonymousProfileReturnSlot,
  hasExtension,
} from "@matchwire/edition";

type Detail = Omit<Extract<AnonymousProfileReturn, { channel: "web" }>, "occurredAt" | "channel">;

// Loaders share a router context, even when the framework clones their Request.
const pending = new WeakMap<object, Detail>();

export function stageAnonymousDetail(
  context: object,
  detail: Detail,
  body: { work: readonly unknown[]; skills: readonly unknown[] },
) {
  if (body.work.length || body.skills.length) pending.set(context, detail);
}

/** A parallel loader can redirect or fail. Only a completed 200 body counts. */
export async function anonymousProfileResponse(
  { context, request }: { context: object; request: Request },
  next: () => Promise<Response>,
) {
  const response = await next();
  const detail = pending.get(context);
  if (
    !detail ||
    request.method === "HEAD" ||
    request.headers.has("Sec-GPC") ||
    request.signal.aborted ||
    response.status !== 200 ||
    response.headers.has("Location") ||
    !response.body ||
    !hasExtension(anonymousProfileReturnSlot)
  )
    return response;
  let written = false;
  const stream = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        if (chunk.byteLength) written = true;
        controller.enqueue(chunk);
      },
      flush() {
        if (written && !request.signal.aborted)
          announceAnonymousProfileReturn({
            ...detail,
            channel: "web",
            occurredAt: new Date().toISOString(),
          });
      },
    }),
  );
  return new Response(stream, response);
}
