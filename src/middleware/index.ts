/**
 * `@rudderstack/ai/middleware`: request-wide AI context from the RudderStack JavaScript SDK cookies,
 * so server-side AI events join the browser's `anonymousId` and session. No framework imports.
 *
 * @packageDocumentation
 */
import { aiContext } from '../core/context.js';
import type { RequestLike } from '../core/cookies.js';

/**
 * Express / Connect middleware: every interaction, adapter call and `trackAction` in the request
 * takes `anonymousId`, `context.sessionId` and a fallback `userId` from the browser SDK's cookies.
 *
 * @example
 * ```ts
 * app.use(aiContextMiddleware());
 * ```
 */
export function aiContextMiddleware(): (
  req: RequestLike,
  res: unknown,
  next: (err?: unknown) => void,
) => void {
  return (req, res, next) => {
    // A response closed before it finished: the client went away (`client_disconnected`).
    let gone = false;
    const r = res as {
      once?: (event: string, fn: () => void) => unknown;
      writableFinished?: boolean;
    } | null;
    if (typeof r?.once === 'function')
      r.once('close', () => {
        if (r.writableFinished === false) gone = true;
      });
    aiContext({ request: req, disconnected: () => gone }, () => next());
  };
}

/**
 * Wraps a Fetch-style handler (Next.js App Router route handler, Hono `app.fetch`, Bun, Deno) so
 * everything it runs, including a streamed response, uses the request's browser SDK cookies.
 *
 * @example
 * ```ts
 * export const POST = withAiContext(async (request: Request) => { ... });
 * ```
 */
export function withAiContext<Req extends Request, A extends unknown[], R>(
  handler: (request: Req, ...rest: A) => R,
): (request: Req, ...rest: A) => R {
  return (request, ...rest) =>
    aiContext(
      // The runtime aborts the request's signal when the client goes away.
      { request, disconnected: () => request.signal.aborted },
      () => handler(request, ...rest),
    );
}
