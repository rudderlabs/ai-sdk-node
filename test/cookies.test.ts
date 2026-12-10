import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import {
  cookieHeader,
  decodeCookieValue,
  identityFromCookies,
  type CookieInput,
} from '../src/core/cookies.ts';
import {
  aiContext,
  aiInteraction,
  aiTask,
  configure,
  startInteraction,
  trackAction,
} from '../src/index.ts';
import { aiContextMiddleware, withAiContext } from '../src/middleware/index.ts';
import { setup } from './helpers.ts';

interface Fixture {
  values: Array<{ name: string; raw: string; decoded: unknown }>;
  identities: Array<{
    name: string;
    cookies: CookieInput;
    expected: { anonymous_id?: string; user_id?: string; session_id?: number };
  }>;
}
const fixture = JSON.parse(
  readFileSync(new URL('../spec/fixtures/cookies-v3.json', import.meta.url), 'utf8'),
) as Fixture;

const value = (name: string) => fixture.values.find((v) => v.name === name)!.raw;
const ANONYMOUS_ID = '9f7e1c2a-4b3d-4e5f-8a6b-7c8d9e0f1a2b';
const SESSION_ID = 1760342400123;
const HEADER = `rl_anonymous_id=${value('anonymous_id')}; rl_user_id=${value('user_id_unicode')}; rl_session=${value('session_auto')}`;

describe('cookies-v3 fixture', () => {
  it.each(fixture.values.map((v) => [v.name, v] as const))('decodes %s', (_name, v) => {
    expect(decodeCookieValue(v.raw)).toEqual(v.decoded);
  });

  it.each(fixture.identities.map((c) => [c.name, c] as const))('reads %s', (_name, c) => {
    const { anonymousId, userId, sessionId } = identityFromCookies(c.cookies);
    expect({
      ...(anonymousId !== undefined && { anonymous_id: anonymousId }),
      ...(userId !== undefined && { user_id: userId }),
      ...(sessionId !== undefined && { session_id: sessionId }),
    }).toEqual(c.expected);
  });
});

describe('cookieHeader', () => {
  it('reads Fetch, Node and plain header objects', () => {
    expect(cookieHeader(new Request('http://x', { headers: { cookie: 'a=1' } }))).toBe('a=1');
    expect(cookieHeader({ headers: { cookie: 'a=1' } })).toBe('a=1');
    expect(cookieHeader({ headers: { Cookie: 'a=1' } })).toBe('a=1');
    expect(cookieHeader({ headers: { cookie: ['a=1', 'b=2'] } })).toBe('a=1; b=2');
    expect(cookieHeader({ headers: {} })).toBeUndefined();
    expect(cookieHeader(new Request('http://x'))).toBeUndefined();
    expect(cookieHeader(undefined)).toBeUndefined();
  });

  it('never throws', () => {
    const headers = {
      get() {
        throw new Error('boom');
      },
    };
    expect(cookieHeader({ headers })).toBeUndefined();
  });
});

describe('identity from cookies', () => {
  const request = new Request('http://x', { headers: { cookie: HEADER } });

  it('sets anonymousId, the fallback userId and context.sessionId on every event', async () => {
    const analytics = setup({ emitLlmCalls: true });
    await aiInteraction({ request, conversationId: 'c1' }, (interaction) => {
      interaction.recordCall({ provider: 'openai', model: 'gpt-4.1-mini', inputTokens: 1 });
      trackAction({ actionType: 'copied_response', interactionId: interaction.id });
    });
    expect(analytics.names()).toEqual([
      'ai_user_prompt_created',
      'ai_llm_response_received',
      'ai_user_action',
      'ai_response_received',
    ]);
    for (const e of analytics.events) {
      expect(e.anonymousId).toBe(ANONYMOUS_ID);
      expect(e.userId).toBe('usér_42 ✓');
      expect(e.context.sessionId).toBe(SESSION_ID);
      expect(e.context).not.toHaveProperty('sessionStart');
    }
  });

  it('explicit options win over aiContext values, which win over cookies', async () => {
    const analytics = setup();
    await aiContext({ request, userId: 'ctx_user' }, async () => {
      await aiInteraction({ conversationId: 'c1' }, () => {});
      await aiInteraction({ conversationId: 'c2', userId: 'u1', anonymousId: 'a1' }, () => {});
      await aiInteraction(
        {
          conversationId: 'c3',
          context: { sessionId: 7 },
          cookies: { rl_session: value('session_manual') },
        },
        () => {},
      );
    });
    const [first, , second, , third] = analytics.events;
    expect(first).toMatchObject({ userId: 'ctx_user', anonymousId: ANONYMOUS_ID });
    expect(first!.context.sessionId).toBe(SESSION_ID);
    expect(second).toMatchObject({ userId: 'u1', anonymousId: 'a1' });
    expect(third!.context.sessionId).toBe(7);
  });

  it('startInteraction and new contexts take request and cookies too', () => {
    setup();
    expect(startInteraction({ cookies: HEADER, emitPrompt: false }).anonymousId).toBe(ANONYMOUS_ID);
    const inner = aiContext({ cookies: { rl_anonymous_id: value('anonymous_id') } }, () =>
      startInteraction({ emitPrompt: false }),
    );
    expect(inner.anonymousId).toBe(ANONYMOUS_ID);
  });

  it('identityFromCookies: false globally or per interaction ignores cookies', async () => {
    const analytics = setup({ identityFromCookies: false });
    await aiInteraction({ request, conversationId: 'c1' }, () => {});
    await aiInteraction({ request, conversationId: 'c2', identityFromCookies: true }, () => {});
    configure({ identityFromCookies: true });
    await aiInteraction({ request, conversationId: 'c3', identityFromCookies: false }, (i) =>
      trackAction({ actionType: 'shared', interactionId: i.id }),
    );
    const anonymousIds = analytics.events.map((e) => e.anonymousId);
    expect(anonymousIds).toEqual([
      'ai_system',
      'ai_system',
      ANONYMOUS_ID,
      ANONYMOUS_ID,
      'ai_system',
      'ai_system',
      'ai_system',
    ]);
    expect(analytics.events.filter((e) => 'sessionId' in e.context)).toHaveLength(2);
  });

  it('aiTask never reads cookies, even inside a request context', async () => {
    const analytics = setup();
    await aiContext({ request }, () =>
      aiTask('nightly', { cookies: HEADER } as never, (task) =>
        aiInteraction({ conversationId: 'inner' }, () => task.id),
      ),
    );
    for (const e of analytics.events) {
      expect(e.anonymousId).toBe('ai_system');
      expect(e.userId).toBeUndefined();
      expect(e.context).not.toHaveProperty('sessionId');
    }
  });

  it('ignores malformed cookies without throwing', async () => {
    const analytics = setup();
    await aiInteraction(
      { cookies: 'rl_anonymous_id=RS_ENC_v3_%%; rl_session=garbage', conversationId: 'c1' },
      () => {},
    );
    expect(analytics.events[0]).toMatchObject({ anonymousId: 'ai_system' });
  });

  it('reads a header whose cookie names match Object.prototype keys', () => {
    const header = '__proto__=%7B%22a%22%3A1%7D; constructor=x; rl_anonymous_id=%22a1%22';
    expect(identityFromCookies(header)).toEqual({ anonymousId: 'a1' });
    expect(identityFromCookies('constructor=x')).toEqual({});
  });
});

describe('middleware', () => {
  it('aiContextMiddleware gives the whole Node request the cookie identity', async () => {
    const analytics = setup();
    const middleware = aiContextMiddleware();
    const server = createServer((req: IncomingMessage, res) =>
      middleware(req, res, () => {
        setTimeout(() => {
          void aiInteraction({ conversationId: 'c1' }, () => {}).then(() => res.end('ok'));
        }, 5);
      }),
    );
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const { port } = server.address() as AddressInfo;
      await (await fetch(`http://127.0.0.1:${port}/`, { headers: { cookie: HEADER } })).text();
    } finally {
      server.close();
    }
    expect(analytics.events[0]).toMatchObject({ anonymousId: ANONYMOUS_ID, userId: 'usér_42 ✓' });
    expect(analytics.events[0]!.context.sessionId).toBe(SESSION_ID);
  });

  it('withAiContext keeps the request type of the handler (Next.js NextRequest)', async () => {
    class NextRequest extends Request {
      readonly nextUrl = new URL(this.url);
    }
    setup();
    const handler = withAiContext(
      async (req: NextRequest, ctx: { params: Promise<{ id: string }> }) =>
        `${req.nextUrl.pathname}:${(await ctx.params).id}`,
    );
    const result: Promise<string> = handler(new NextRequest('http://x/a'), {
      params: Promise.resolve({ id: '7' }),
    });
    expect(await result).toBe('/a:7');
  });

  it('withAiContext covers a Fetch handler and its streamed body', async () => {
    const analytics = setup();
    const handler = withAiContext(async (_req: Request, tag: string) =>
      aiInteraction({ conversationId: tag }, (interaction) => {
        const body = new ReadableStream({
          async pull(controller) {
            await new Promise((r) => setTimeout(r, 5));
            trackAction({ actionType: 'shared', interactionId: interaction.id });
            controller.close();
          },
        });
        return new Response(body);
      }),
    );
    const response = await handler(new Request('http://x', { headers: { cookie: HEADER } }), 'c1');
    await response.text();
    expect(analytics.names().sort()).toEqual([
      'ai_response_received',
      'ai_user_action',
      'ai_user_prompt_created',
    ]);
    for (const e of analytics.events) {
      expect(e.anonymousId).toBe(ANONYMOUS_ID);
      expect(e.context.sessionId).toBe(SESSION_ID);
    }
  });
});
