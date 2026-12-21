import { readFileSync } from 'node:fs';
import { sdkV1, sdkV2 } from '../src/mcp/adapters.ts';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { configure } from '../src/index.ts';
import {
  agentText,
  argumentsHash,
  canonicalJson,
  cap,
  clientText,
  clientVersion,
  closedList,
  conversationSessionId,
  inactivitySession,
  INACTIVITY_MS,
  type InactivityEntry,
  errorTypeForCode,
  invalidArguments,
  joinIds,
  MAX_LABEL_LENGTH,
  MAX_TEXT_LENGTH,
  requestedFields,
  RESOLVED_TOOL_NAME,
  resolvedToolName,
  resultStats,
  sessionFrom,
  templateMatcher,
  traceIdFromTraceparent,
  trimWhiteSpace,
  USER_AGENT_VERSION,
} from '../src/mcp/util.ts';

const resolvedToolNameFixture = JSON.parse(
  readFileSync(
    new URL('../spec/fixtures/mcp-resolved-tool-name-v0.1.json', import.meta.url),
    'utf8',
  ),
) as {
  pattern: string;
  cases: Array<{ name: string; returned: unknown; expected: string | null }>;
};
const clientInfoFixture = JSON.parse(
  readFileSync(new URL('../spec/fixtures/mcp-client-info-v0.1.json', import.meta.url), 'utf8'),
) as {
  max_chars: number;
  version_pattern: string;
  cases: Array<{
    name: string;
    field: 'client_name' | 'client_title' | 'client_version';
    value: unknown;
    expected: string | null;
  }>;
};

describe('mcp util', () => {
  it('reads the trace-id of a valid traceparent only', () => {
    const id = '4bf92f3577b34da6a3ce929d0e0e4736';
    expect(traceIdFromTraceparent(`00-${id}-00f067aa0ba902b7-01`)).toBe(id);
    expect(traceIdFromTraceparent(`01-${id}-00f067aa0ba902b7-01-extra`)).toBe(id);
    for (const bad of [
      `ff-${id}-00f067aa0ba902b7-01`,
      `00-${id}-0000000000000000-01`,
      `00-${id.toUpperCase()}-00f067aa0ba902b7-01`,
      'garbage',
      42,
    ])
      expect(traceIdFromTraceparent(bad)).toBeUndefined();
  });

  it.each(
    (
      JSON.parse(
        readFileSync(new URL('../spec/fixtures/mcp-session-id-v0.1.json', import.meta.url), 'utf8'),
      ) as {
        cases: Array<{
          name: string;
          issued: string | null;
          header: string | null;
          expected: string | null;
        }>;
      }
    ).cases,
  )('mcp_session_id fixture: $name', ({ issued, header, expected }) => {
    expect(sessionFrom(issued ?? undefined, header ?? undefined)?.id).toBe(expected ?? undefined);
  });

  describe('derived mcp_session_id fixture', () => {
    interface Step {
      at_ms: number;
      server_name: string;
      issued: string | null;
      header: string | null;
      client_name: string | null;
      meta: unknown;
      user_id: string | null;
      anonymous_id: string | null;
      oauth_client_id: string | null;
      account_id: string | null;
      expected_source: string | null;
      expected_session: string | null;
    }
    const fixture = JSON.parse(
      readFileSync(
        new URL('../spec/fixtures/mcp-derived-session-v0.1.json', import.meta.url),
        'utf8',
      ),
    ) as { inactivity_ms: number; cases: Array<{ name: string; steps: Step[] }> };
    const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

    it('uses the fixture window', () => {
      expect(INACTIVITY_MS).toBe(fixture.inactivity_ms);
    });

    it.each(fixture.cases)('$name', ({ steps }) => {
      const windows = new Map<string, InactivityEntry>();
      const labels = new Map<string, string>();
      for (const step of steps) {
        let got: { id: string; source: string } | undefined = sessionFrom(
          step.issued ?? undefined,
          step.header ?? undefined,
        );
        const headerSent = trimWhiteSpace(step.header ?? '') !== '';
        if (!got && !headerSent) {
          const conversation = conversationSessionId(step.client_name, step.meta);
          const user = step.user_id ?? step.anonymous_id ?? '';
          if (conversation) got = { id: conversation, source: 'client_conversation' };
          else if (user || step.oauth_client_id)
            got = {
              id: inactivitySession(
                windows,
                JSON.stringify([
                  step.server_name,
                  step.client_name ?? '',
                  step.oauth_client_id ?? '',
                  user,
                  step.account_id ?? '',
                ]),
                step.at_ms,
              ),
              source: 'inactivity',
            };
        }
        expect(got?.source ?? null).toBe(step.expected_source);
        const expected = step.expected_session;
        if (expected?.startsWith('@')) {
          expect(got?.id).toMatch(UUID_V4);
          const known = labels.get(expected);
          if (known === undefined) {
            expect([...labels.values()]).not.toContain(got?.id);
            labels.set(expected, got?.id ?? '');
          } else expect(got?.id).toBe(known);
        } else expect(got?.id ?? null).toBe(expected);
      }
    });
  });

  it.each(
    (
      JSON.parse(
        readFileSync(
          new URL('../spec/fixtures/mcp-traceparent-v0.1.json', import.meta.url),
          'utf8',
        ),
      ) as {
        cases: Array<{
          name: string;
          meta: unknown;
          expected: { interaction_id?: string; trace_id?: string };
        }>;
      }
    ).cases,
  )('_meta join keys fixture: $name', ({ meta, expected }) => {
    const { interactionId, traceId } = joinIds(meta);
    expect({
      ...(interactionId !== undefined && { interaction_id: interactionId }),
      ...(traceId !== undefined && { trace_id: traceId }),
    }).toEqual(expected);
  });

  it('copies only the RudderStack join keys from _meta', () => {
    const trace = '0af7651916cd43dd8448eb211c80319c';
    expect(joinIds(undefined)).toEqual({});
    expect(joinIds({ 'com.rudderstack/interaction_id': '', other: 'x' })).toEqual({});
    expect(joinIds({ 'com.rudderstack/trace_id': trace })).toEqual({ traceId: trace });
  });

  it('client metadata fixture: limits match', () => {
    expect(MAX_LABEL_LENGTH).toBe(clientInfoFixture.max_chars);
    expect(USER_AGENT_VERSION.source).toBe(clientInfoFixture.version_pattern);
  });

  it.each(clientInfoFixture.cases)(
    'client metadata fixture: $name',
    ({ field, value, expected }) => {
      const read = field === 'client_version' ? clientVersion : clientText;
      expect(read(value) ?? null).toBe(expected);
    },
  );

  it('resolved tool name fixture: pattern matches', () => {
    expect(RESOLVED_TOOL_NAME.source).toBe(resolvedToolNameFixture.pattern);
  });

  it.each(resolvedToolNameFixture.cases)(
    'resolved tool name fixture: $name',
    ({ returned, expected }) => {
      expect(resolvedToolName(returned) ?? null).toBe(expected);
    },
  );

  // call_reason and capability_detail (MAX_TEXT_LENGTH), feedback_text (2000): the text past the cut kept the phone from matching.
  it.each([MAX_TEXT_LENGTH, 2000])('agent text cut at %i never exposes a pattern', (max) => {
    const head = 'x'.repeat(max - 13);
    expect(agentText(`${head} 415-555-0100-9`, max)).toBeUndefined();
    expect(agentText(`${head} 415-555-0100`, max)).toBe(`${head} [phone]`);
  });

  it('names invalid arguments one level deep', () => {
    const schema = {
      type: 'object',
      properties: {
        s: { type: 'string' },
        n: { type: 'number' },
        i: { type: 'integer' },
        b: { type: 'boolean' },
        a: { type: 'array' },
        o: { type: 'object' },
        z: { type: 'null' },
        u: { type: ['string', 'null'] },
        e: { enum: ['x', 'y'] },
        c: { const: 1 },
        any: {},
        custom: { type: 'unknown-type' },
      },
      required: ['s', 'missing'],
      additionalProperties: false,
    };
    const valid = {
      s: 'a',
      n: 1.5,
      i: 2,
      b: true,
      a: [],
      o: {},
      z: null,
      u: null,
      e: 'x',
      c: 1,
      any: 'v',
      custom: 3,
    };
    expect(invalidArguments(schema, valid)).toEqual(['missing']);
    const invalid = {
      s: 1,
      n: Infinity,
      i: 1.5,
      b: 'no',
      a: {},
      o: [],
      z: 0,
      u: 2,
      e: 'q',
      c: 2,
      extra: 1,
    };
    expect(invalidArguments(schema, invalid)).toEqual([
      'missing',
      's',
      'n',
      'i',
      'b',
      'a',
      'o',
      'z',
      'u',
      'e',
      'c',
      'extra',
    ]);
    expect(invalidArguments(undefined, { a: 1 })).toEqual([]);
    expect(invalidArguments({ properties: [], required: 'x' }, 'not-an-object')).toEqual([]);
  });

  it('describes a result without its content', () => {
    expect(
      resultStats({
        content: [{ type: 'image' }, { type: 'text' }, { type: 'image' }, { type: 'bogus' }, null],
        structuredContent: { next_cursor: 'c2' },
      }),
    ).toMatchObject({
      result_content_types: ['image', 'text', 'structured'],
      result_paginated: true,
    });
    expect(resultStats({ nextCursor: '' })).toMatchObject({
      result_content_types: [],
      result_paginated: false,
    });
  });

  it('hashes arguments regardless of key order', () => {
    expect(canonicalJson({ b: [1, { d: 1, c: 2 }], a: undefined })).toBe(
      '{"a":null,"b":[1,{"c":2,"d":1}]}',
    );
    expect(argumentsHash('t', { a: 1, b: 2 })).toBe(argumentsHash('t', { b: 2, a: 1 }));
    expect(argumentsHash('t', undefined)).toBe(argumentsHash('t', {}));
  });

  it('matches URI templates', () => {
    const m = templateMatcher('destinations://{id}/runs{?page}');
    expect(m.test('destinations://d1/runs?page=2')).toBe(true);
    expect(m.test('destinations://d1/other')).toBe(false);
    expect(templateMatcher('file:///{+path}').test('file:///a/b.c')).toBe(true);
    const two = templateMatcher('a/{x}/b/{y}/c');
    expect(two.test('a/1/b/2/c')).toBe(true);
    expect(two.test('a/1/b/b/2/c')).toBe(true);
    expect(two.test('a//b/2/c')).toBe(false);
    expect(two.test('a/1/b//c')).toBe(false);
    expect(templateMatcher('ab{x}ba').test('aba')).toBe(false);
    expect(templateMatcher('plain://x').test('plain://x')).toBe(true);
    for (const terminator of ['\n', '\r', '\u2028', '\u2029']) {
      expect(templateMatcher('file:///{+path}').test(`file:///a${terminator}b`)).toBe(false);
      expect(two.test(`a/1${terminator}/b/2/c`)).toBe(false);
      expect(two.test(`a/1/b/2${terminator}/c`)).toBe(false);
    }
  });

  it('matches URI templates and trims White_Space in linear time', () => {
    const run = ' '.repeat(100_000);
    const started = performance.now();
    expect(trimWhiteSpace(`\u3000a${run}a\n`)).toBe(`a${run}a`);
    expect(templateMatcher('a/{x}/b/{y}/c').test(`a/${'/b/'.repeat(30_000)}x`)).toBe(false);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it('maps JSON-RPC error codes', () => {
    expect(
      [-32700, -32600, -32601, -32602, -32001, -32000, -32603, 'x'].map(errorTypeForCode),
    ).toEqual([
      'invalid_request',
      'invalid_request',
      'invalid_request',
      'invalid_request',
      'timeout',
      'connection_error',
      'api_error',
      'api_error',
    ]);
  });

  it('builds closed lists and caps text by code point', () => {
    expect(closedList(['a', '', 'a', 3, 'other', 'b'])).toEqual(['a', 'other', 'b']);
    expect(closedList(undefined)).toEqual(['other']);
    expect(cap('😀😀😀', 2)).toBe('😀😀');
    expect(cap('abc', 5)).toBe('abc');
  });

  it('trims only Unicode White_Space before dropping blanks and duplicate labels', () => {
    const whitespace =
      '\u0009\u000a\u000b\u000c\u000d\u0020\u0085\u00a0\u1680' +
      '\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a' +
      '\u2028\u2029\u202f\u205f\u3000';
    expect(
      closedList([
        `${whitespace}debug_delivery${whitespace}`,
        ' debug_delivery ',
        whitespace,
        ' other ',
        '\ufeffdebug_delivery\ufeff',
        '\u001cdebug_delivery\u001c',
      ]),
    ).toEqual([
      'debug_delivery',
      'other',
      '\ufeffdebug_delivery\ufeff',
      '\u001cdebug_delivery\u001c',
    ]);
  });
});

// @hono/mcp exposes a Hono-context handleRequest and the MCP transport lifecycle.
class StreamableHTTPTransport {
  sessionIdGenerator = undefined;
  handleRequest(_c: unknown) {
    return Promise.resolve(new Response());
  }
  send(_message: unknown) {
    return Promise.resolve();
  }
  start() {
    return Promise.resolve();
  }
  close() {
    return Promise.resolve();
  }
}

it('detects the @hono/mcp StreamableHTTPTransport without a dependency', () => {
  const transport = new StreamableHTTPTransport();
  expect(sdkV1.transportKind(transport)).toBe('streamable_http');
  expect(sdkV2.transportKind(transport)).toBe('streamable_http');
});

const AGENT_TEXT = JSON.parse(
  readFileSync(new URL('../spec/fixtures/mcp-agent-text-v0.1.json', import.meta.url), 'utf8'),
) as {
  max_chars: Record<string, number>;
  cases: {
    name: string;
    field: string;
    redaction: 'on' | 'off';
    text: string;
    expected: string | null;
  }[];
};

describe('agent-text fixture (mcp-agent-text-v0.1.json)', () => {
  afterEach(() => configure({ redact: true }));

  it('max_chars matches the SDK', () => {
    expect(AGENT_TEXT.max_chars).toEqual({
      call_reason: MAX_TEXT_LENGTH,
      capability_detail: MAX_TEXT_LENGTH,
      feedback_text: 2000,
    });
  });

  it.each(AGENT_TEXT.cases.map((c) => [c.name, c] as const))('%s', (_name, c) => {
    configure({ redact: c.redaction === 'on' });
    expect(agentText(c.text, AGENT_TEXT.max_chars[c.field] ?? 0) ?? null).toBe(c.expected);
  });
});

const REQUESTED_FIELDS = JSON.parse(
  readFileSync(new URL('../spec/fixtures/mcp-requested-fields-v0.1.json', import.meta.url), 'utf8'),
) as {
  max_chars: number;
  max_items: number;
  cases: { name: string; params: unknown; expected: string[] | null }[];
};

describe('requested-fields fixture (mcp-requested-fields-v0.1.json)', () => {
  afterEach(() => configure({ redact: true }));

  it('limits match the SDK', () => {
    expect(REQUESTED_FIELDS.max_chars).toBe(MAX_LABEL_LENGTH);
    expect(REQUESTED_FIELDS.max_items).toBe(100);
  });

  it.each(REQUESTED_FIELDS.cases.map((c) => [c.name, c] as const))('%s', (_name, c) => {
    expect(requestedFields({ params: c.params }) ?? null).toEqual(c.expected);
  });

  it('runs only the built-in rules, with redaction off or a hook too', () => {
    const params = {
      requestedSchema: { properties: { 'ann@example.com': {}, ok: {} } },
    };
    configure({ redact: false });
    expect(requestedFields({ params })).toEqual(['ok']);
    configure({ redact: () => 'hooked' });
    expect(requestedFields({ params })).toEqual(['ok']);
  });

  it('gives no names when reading the params throws', () => {
    const request = {
      get params(): unknown {
        throw new Error('app getter');
      },
    };
    expect(requestedFields(request)).toBeUndefined();
  });

  it('leaves out a name over 32,000 code points without scanning it', () => {
    const params = { requestedSchema: { properties: { ['a'.repeat(32_001)]: {}, ok: {} } } };
    expect(requestedFields({ params })).toEqual(['ok']);
  });

  it('drops overlong names before sorting compares them', () => {
    const long = 'a'.repeat(200_000);
    const params = {
      requestedSchema: { properties: { [`${long}x`]: {}, [`${long}y`]: {}, ok: {} } },
    };
    const reads = vi.spyOn(String.prototype, 'codePointAt');
    onTestFinished(() => reads.mockRestore());
    expect(requestedFields({ params })).toEqual(['ok']);
    expect(reads.mock.calls.length).toBeLessThan(1_000);
  });
});
