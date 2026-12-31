import { PassThrough } from "node:stream";
import { createReadableStreamFromReadable } from "@react-router/node";
import * as Sentry from "@sentry/react-router";
import type { ReactNode } from "react";
import { renderToPipeableStream } from "react-dom/server";
import { type EntryContext, ServerRouter } from "react-router";
import { logServerError } from "./error-log.server";

/**
 * How a page is rendered into its response: streamed from the shell on, or
 * held until everything is rendered for a crawler, and cut off after
 * `streamTimeout` with what is still pending left as its fallback.
 *
 * The timer that cuts a render off belongs to that render and is cleared with
 * it: when the body has gone out, when nobody reads it any more, when the body
 * is torn down with an error, and when the shell fails. A timer left running
 * keeps the process alive for the rest of its five seconds, which is what a
 * stopping server would then wait for after its last answer.
 * `Sentry.createSentryHandleRequest` renders the same way and never clears its
 * timer, so this file is that function written out, and the entry wraps it
 * with the parts of Sentry that name the span and add the trace meta tags.
 */

/**
 * The user agents that get the whole page in one piece.
 *
 * Copied from `@sentry/react-router` (MIT licence, Copyright (c) Functional
 * Software, Inc. dba Sentry): the default `botRegex` of
 * `createSentryHandleRequest`, in `build/esm/server/createSentryHandleRequest.js`.
 * See `./sentry-react-router-MIT.txt` for the full licence.
 * A copy does not follow the package, so `document-response.server.test.tsx`
 * reads the installed package and fails when the two differ.
 */
export const BOT_USER_AGENT =
  /bot|crawler|spider|googlebot|chrome-lighthouse|baidu|bing|google|yahoo|lighthouse/i;

export interface DocumentRender {
  request: Request;
  status: number;
  headers: Headers;
  /** Single-page-app mode has no stream to hydrate from: the whole page, as for a crawler. */
  isSpaMode: boolean;
  /** Milliseconds a render is given before what is still pending is abandoned. */
  streamTimeout: number;
}

/** Render `page` and settle with its response, or reject when its shell cannot be rendered. */
export function renderDocument(page: ReactNode, render: DocumentRender): Promise<Response> {
  return new Promise((resolve, reject) => {
    let status = render.status;
    let shellRendered = false;
    let unread = false;
    const userAgent = render.request.headers.get("user-agent");
    const whole = render.isSpaMode || (userAgent !== null && BOT_USER_AGENT.test(userAgent));

    // Set once the render has started; every way the render ends clears it.
    let timer: ReturnType<typeof setTimeout> | undefined;

    const respond = () => {
      shellRendered = true;
      const body = new PassThrough();
      body.once("close", () => {
        clearTimeout(timer);
        if (body.writableFinished) return;
        // Nobody reads on. The meta-tag transform sits between React and
        // this stream, so React does not see it close and would render on
        // until the timer: stop it here.
        unread = true;
        abort();
      });
      // The writer of the response cancels the body with its error when the
      // response fails, and the stream bridge then destroys this stream with
      // that error and stops listening. Nobody else records it, and with no
      // listener it would be thrown at the process. `close` follows and ends
      // the render.
      body.on("error", logServerError);
      render.headers.set("Content-Type", "text/html");
      resolve(
        new Response(createReadableStreamFromReadable(body), { headers: render.headers, status }),
      );
      pipe(Sentry.getMetaTagTransformer(body));
      // React Router answers HEAD with this response's head and drops its
      // body, neither read nor cancelled: nobody is going to read it.
      if (render.request.method === "HEAD") body.destroy();
    };

    const { pipe, abort } = renderToPipeableStream(page, {
      [whole ? "onAllReady" : "onShellReady"]: respond,
      onShellError(error: unknown) {
        clearTimeout(timer);
        reject(error);
      },
      onError(error: unknown) {
        // Reaches the response only while its head is unwritten.
        status = 500;
        // Before the shell, the rejection above carries the error to
        // `handleError`. What the render of an unread body is stopped with
        // is not a failure.
        if (shellRendered && !unread) logServerError(error);
      },
    });
    timer = setTimeout(abort, render.streamTimeout);
  });
}

/** The entry's `handleRequest` for a `streamTimeout`, before Sentry wraps it. */
export function documentRequestHandler(streamTimeout: number) {
  return function handleRequest(
    request: Request,
    responseStatusCode: number,
    responseHeaders: Headers,
    routerContext: EntryContext,
  ): Promise<Response> {
    return renderDocument(<ServerRouter context={routerContext} url={request.url} />, {
      request,
      status: responseStatusCode,
      headers: responseHeaders,
      isSpaMode: routerContext.isSpaMode,
      streamTimeout,
    });
  };
}
