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
  return (req, _res, next) => aiContext({ request: req }, () => next());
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
  return (request, ...rest) => aiContext({ request }, () => handler(request, ...rest));
}
