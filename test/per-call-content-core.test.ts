import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import { configure, startInteraction } from '../src/index.ts';
import { trimInputMessages, type GenAiMessage } from '../src/core/call-content.ts';
import { MAX_PROPERTIES_BYTES } from '../src/core/emit.ts';
import { setup } from './helpers.ts';

const call = { provider: 'openai', model: 'gpt-4o-mini', inputTokens: 10, outputTokens: 5 };
const text = (role: string, content: string) => ({ role, parts: [{ type: 'text', content }] });
const llmEvents = (analytics: ReturnType<typeof setup>) =>
  analytics.named('ai_llm_response_received').map((e) => e.properties);
const CONTENT_FIELDS = ['input_messages', 'input_truncated', 'output_text', 'output_tool_calls'];

describe('call_index', () => {
  it('counts calls from 1 in report order, by callCount, whatever the content settings', () => {
    const analytics = setup({ emitLlmCalls: true });
    const i = startInteraction({ userId: 'u' });
    i.recordCall({ ...call, responseId: 'a' });
    i.recordCall({ ...call, responseId: 'b', callCount: 3 });
    i.recordCall({ ...call, responseId: 'c' });
    i.end();
    const events = llmEvents(analytics);
    expect(events.map((p) => p.call_index)).toEqual([1, 2, 5]);
    for (const p of events) for (const key of CONTENT_FIELDS) expect(p).not.toHaveProperty(key);
  });

  it('is absent when emitLlmCalls is off (no call event at all)', () => {
    const analytics = setup({ captureContent: true });
    const i = startInteraction({ userId: 'u' });
    i.recordCall({ ...call, inputMessages: [text('user', 'hi')], outputText: 'yo' });
    i.end();
    expect(analytics.named('ai_llm_response_received')).toHaveLength(0);
    expect(JSON.stringify(analytics.events)).not.toContain('yo');
  });

  it('keeps counting across a pause and resume', () => {
    const analytics = setup({ emitLlmCalls: true });
    const i = startInteraction({ userId: 'u' });
    i.recordCall({ ...call, responseId: 'a' });
    i.pause();
    i.resume();
    i.recordCall({ ...call, responseId: 'b' });
    i.end();
    expect(llmEvents(analytics).map((p) => p.call_index)).toEqual([1, 2]);
  });

  it('continues after a JSON-restored pause', () => {
    const analytics = setup({ emitLlmCalls: true });
    const first = startInteraction({ userId: 'u' });
    first.recordCall({ ...call, responseId: 'a' });
    const snapshot = JSON.parse(JSON.stringify(first.pause())) as never;
    const second = startInteraction({ resume: snapshot });
    second.recordCall({ ...call, responseId: 'b' });
    second.end();
    expect(llmEvents(analytics).map((p) => p.call_index)).toEqual([1, 2]);
  });
});

describe('per-call content on recordCall', () => {
  it('sends input and output with emitLlmCalls and captureContent', () => {
    const analytics = setup({ emitLlmCalls: true, captureContent: true });
    const i = startInteraction({ userId: 'u' });
    const input = [text('system', 'Be brief.'), text('user', 'Where is my order?')];
    i.recordCall({
      ...call,
      inputMessages: input,
      outputText: 'Checking.',
      outputToolCalls: [{ name: 'lookup', arguments: '{"order":"1"}' }, { name: 'noop' }],
    });
    i.end();
    const [p] = llmEvents(analytics);
    expect(p).toMatchObject({
      call_index: 1,
      input_messages: input,
      output_text: 'Checking.',
      output_tool_calls: [{ name: 'lookup', arguments: { order: '1' } }, { name: 'noop' }],
    });
    expect(p).not.toHaveProperty('input_truncated');
  });

  it('sends only call_index with captureContent off', () => {
    const analytics = setup({ emitLlmCalls: true, captureContent: false });
    const i = startInteraction({ userId: 'u' });
    i.recordCall({
      ...call,
      inputMessages: [text('user', 'secret')],
      outputText: 'secret',
      outputToolCalls: [{ name: 'lookup' }],
    });
    i.end();
    const [p] = llmEvents(analytics);
    expect(p?.call_index).toBe(1);
    for (const key of CONTENT_FIELDS) expect(p).not.toHaveProperty(key);
    expect(JSON.stringify(analytics.events)).not.toContain('secret');
  });

  it("follows the interaction's own captureContent over the global one", () => {
    const analytics = setup({ emitLlmCalls: true, captureContent: false });
    const i = startInteraction({ userId: 'u', captureContent: true });
    i.recordCall({ ...call, outputText: 'visible' });
    i.end();
    expect(llmEvents(analytics)[0]?.output_text).toBe('visible');
  });

  it('masks every string like prompt_text, in messages and tool arguments', () => {
    const analytics = setup({ emitLlmCalls: true, captureContent: true });
    const i = startInteraction({ userId: 'u' });
    i.recordCall({
      ...call,
      inputMessages: [
        text('user', 'mail me at ann@example.com'),
        {
          role: 'assistant',
          parts: [
            { type: 'tool_call', id: 't1', name: 'send', arguments: { to: 'bob@example.com' } },
          ],
        },
      ],
      outputText: 'sent to cy@example.com',
      outputToolCalls: [{ name: 'send', arguments: { to: 'di@example.com' } }],
    });
    i.end();
    const text_ = JSON.stringify(analytics.events);
    expect(text_).not.toContain('@example.com');
    const [p] = llmEvents(analytics);
    expect(p?.output_text).toBe('sent to [email]');
    expect(p?.output_tool_calls).toEqual([{ name: 'send', arguments: { to: '[email]' } }]);
  });

  it('withholds a field whose redaction fails, like prompt_text', () => {
    const analytics = setup({
      emitLlmCalls: true,
      captureContent: true,
      redact: (t) => {
        if (t.includes('boom')) throw new Error('hook failed');
        return t;
      },
      onError: () => undefined,
    });
    const i = startInteraction({ userId: 'u' });
    i.recordCall({
      ...call,
      inputMessages: [text('user', 'ok'), text('user', 'boom')],
      outputText: 'fine',
      outputToolCalls: [{ name: 'f', arguments: { q: 'boom' } }],
    });
    i.end();
    const [p] = llmEvents(analytics);
    expect(p?.output_text).toBe('fine');
    for (const key of ['input_messages', 'input_truncated', 'output_tool_calls'])
      expect(p).not.toHaveProperty(key);
  });

  it('sends nothing for calls past maxCallsPerInteraction', () => {
    const analytics = setup({ emitLlmCalls: true, captureContent: true });
    configure({ limits: { maxCallsPerInteraction: 1 } });
    const i = startInteraction({ userId: 'u' });
    i.recordCall({ ...call, responseId: 'a', outputText: 'one' });
    i.recordCall({ ...call, responseId: 'b', outputText: 'two' });
    i.recordCall({ ...call, responseId: 'c', outputText: 'three' });
    i.end();
    const events = llmEvents(analytics);
    expect(events.map((p) => [p.call_index, p.output_text])).toEqual([
      [1, 'one'],
      [2, undefined],
      [3, undefined],
    ]);
  });
});

describe('size cap', () => {
  const big = (n: number) => 'x'.repeat(n);
  const run = (input: unknown[], output?: string) => {
    const analytics = setup({ emitLlmCalls: true, captureContent: true });
    const i = startInteraction({ userId: 'u' });
    i.recordCall({ ...call, inputMessages: input as never, outputText: output });
    i.end();
    const [p] = llmEvents(analytics);
    return p!;
  };

  it('keeps everything that fits and sets no input_truncated', () => {
    const p = run([text('system', 'S'), text('user', 'U')], 'out');
    expect(p.input_messages).toHaveLength(2);
    expect(p).not.toHaveProperty('input_truncated');
  });

  it('drops the oldest messages after the system prompt first', () => {
    const history = [
      text('system', 'SYSTEM'),
      ...Array.from({ length: 9 }, (_, n) =>
        text(n % 2 ? 'assistant' : 'user', `${n}:${big(4000)}`),
      ),
      text('user', 'LAST'),
    ];
    const p = run(history, 'out');
    const kept = p.input_messages as Array<{ role: string; parts: Array<{ content: string }> }>;
    expect(p.input_truncated).toBe(true);
    expect(kept[0]?.parts[0]?.content).toBe('SYSTEM');
    expect(kept.at(-1)?.parts[0]?.content).toBe('LAST');
    // the middle keeps the newest of the history, contiguous
    const middle = kept.slice(1, -1).map((m) => Number(m.parts[0]?.content.split(':')[0]));
    expect(middle.length).toBeGreaterThan(0);
    expect(middle.length).toBeLessThan(9);
    expect(middle).toEqual(
      Array.from({ length: middle.length }, (_, n) => 8 - middle.length + 1 + n),
    );
    expect(JSON.stringify(p).length).toBeLessThanOrEqual(MAX_PROPERTIES_BYTES);
  });

  it('shortens the longest string when dropping messages is not enough', () => {
    const p = run([text('system', 'S'), text('user', big(40_000))], 'out');
    const kept = p.input_messages as Array<{ parts: Array<{ content: string }> }>;
    expect(p.input_truncated).toBe(true);
    expect(kept).toHaveLength(2);
    expect(kept[0]?.parts[0]?.content).toBe('S');
    expect(kept[1]?.parts[0]?.content.length).toBeLessThan(30_000);
    expect(kept[1]?.parts[0]?.content.length).toBeGreaterThan(20_000);
    expect(Buffer.byteLength(JSON.stringify(p))).toBeLessThanOrEqual(MAX_PROPERTIES_BYTES);
  });

  it('measures the cap in bytes', () => {
    const p = run([text('system', 'S'), text('user', '€'.repeat(12_000))], 'out');
    expect(p.input_truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(p))).toBeLessThanOrEqual(MAX_PROPERTIES_BYTES);
  });

  it('drops output_text before sacrificing the input when the rest alone is over the cap', () => {
    const p = run([text('system', 'S'), text('user', 'U')], big(31_000));
    expect(p).not.toHaveProperty('output_text');
    expect(p.input_messages).toHaveLength(2);
    expect(p).not.toHaveProperty('input_truncated');
  });
});

describe('data URIs', () => {
  const run = (parts: unknown[]) => {
    const analytics = setup({ emitLlmCalls: true, captureContent: true });
    const i = startInteraction({ userId: 'u' });
    i.recordCall({ ...call, inputMessages: [{ role: 'user', parts }] as never });
    i.end();
    return JSON.stringify(analytics.events);
  };

  it('never sends the bytes of a data: URI, whichever way the part arrives', () => {
    const out = run([
      { type: 'uri', modality: 'image', uri: 'data:image/png;base64,SECRETBYTES' },
      {
        type: 'uri',
        modality: 'image',
        uri: 'DATA:image/jpeg;base64,MORESECRET',
        mime_type: 'image/x',
      },
      { type: 'blob', modality: 'image', mime_type: 'image/png', content: 'BLOBSECRET' },
      { type: 'uri', modality: 'image', uri: 'https://example.com/a.png' },
    ]);
    expect(out).not.toMatch(/SECRETBYTES|MORESECRET|BLOBSECRET|base64/);
    expect(out).toContain('"type":"blob","modality":"image","mime_type":"image/png"');
    expect(out).toContain('"mime_type":"image/x"');
    expect(out).toContain('https://example.com/a.png');
  });

  it('turns a data: URI built by uriPart into a blob part', async () => {
    const { uriPart } = await import('../src/core/genai-messages.ts');
    expect(uriPart('image', 'data:image/png;base64,AAAA')).toEqual([
      { type: 'blob', modality: 'image', mime_type: 'image/png' },
    ]);
    expect(uriPart('image', 'https://x/y.png')).toEqual([
      { type: 'uri', modality: 'image', uri: 'https://x/y.png' },
    ]);
  });
});

describe('shortening', () => {
  const sized = (input: unknown[]) => {
    const analytics = setup({ emitLlmCalls: true, captureContent: true });
    const i = startInteraction({ userId: 'u' });
    i.recordCall({ ...call, inputMessages: input as never });
    i.end();
    return llmEvents(analytics)[0]!;
  };

  it('cuts only as many characters as the excess bytes (ASCII fills the cap exactly)', () => {
    const p = sized([text('system', 'S'), text('user', 'a'.repeat(40_000))]);
    expect(Buffer.byteLength(JSON.stringify(p))).toBe(MAX_PROPERTIES_BYTES);
    expect(p.input_truncated).toBe(true);
  });

  it('cuts multi-byte text by its encoded size, never below the cap by more than one character', () => {
    const p = sized([text('system', 'S'), text('user', '€'.repeat(20_000))]);
    const size = Buffer.byteLength(JSON.stringify(p));
    expect(size).toBeLessThanOrEqual(MAX_PROPERTIES_BYTES);
    expect(size).toBeGreaterThan(MAX_PROPERTIES_BYTES - 3);
  });

  it('shortens the system prompt only when nothing else can be shortened', () => {
    const p = sized([text('system', 's'.repeat(25_000)), text('user', 'u'.repeat(25_000))]);
    const [system, user] = p.input_messages as Array<{ parts: Array<{ content: string }> }>;
    expect(system?.parts[0]?.content).toHaveLength(25_000);
    expect(user?.parts[0]?.content.length).toBeLessThan(5_000);
    const q = sized([text('system', 's'.repeat(40_000)), text('user', 'u')]);
    const [sys2, user2] = q.input_messages as Array<{ parts: Array<{ content: string }> }>;
    expect(user2?.parts[0]?.content).toBe('');
    expect(sys2?.parts[0]?.content.length).toBeLessThan(30_000);
  });
});

// The quadratic trimInputMessages that SDK-7300 replaced, kept to check the linear one returns the same.
const bytes = (v: unknown): number => Buffer.byteLength(JSON.stringify(v), 'utf8');
const jsonBytes = (ch: string): number => Buffer.byteLength(JSON.stringify(ch), 'utf8') - 2;
const CONTENT_KEYS = new Set(['content', 'response', 'arguments']);
const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);
interface Leaf {
  holder: Record<string, unknown> | unknown[];
  key: string | number;
  length: number;
  system: boolean;
}
function leaves(value: unknown, out: Leaf[], system: boolean, inContent = false): void {
  const visit = (holder: Record<string, unknown> | unknown[], key: string | number): void => {
    const v = (holder as Record<string | number, unknown>)[key];
    const content = inContent || (typeof key === 'string' && CONTENT_KEYS.has(key));
    if (typeof v === 'string') {
      if (content) out.push({ holder, key, length: Array.from(v).length, system });
    } else if (Array.isArray(v) || isObject(v)) leaves(v, out, system, content);
  };
  if (Array.isArray(value)) value.forEach((_, i) => visit(value, i));
  else if (isObject(value)) for (const key of Object.keys(value)) visit(value, key);
}
function trimBefore(messages: GenAiMessage[], over: number): GenAiMessage[] | undefined {
  const kept = [...messages];
  const lead = kept.findIndex((m) => m.role !== 'system');
  const first = lead === -1 ? kept.length : lead;
  while (over > 0 && kept.length > first + 1) {
    const [dropped] = kept.splice(first, 1);
    over -= bytes(dropped) + 1;
  }
  if (over <= 0) return kept;
  const copy = structuredClone(kept);
  while (over > 0) {
    const all: Leaf[] = [];
    copy.forEach((m) => leaves(m, all, m.role === 'system'));
    const longest = (pool: Leaf[]) =>
      pool.reduce<Leaf | undefined>((b, l) => (l.length > (b?.length ?? 0) ? l : b), undefined);
    const target = longest(all.filter((l) => !l.system)) ?? longest(all.filter((l) => l.system));
    if (!target) return undefined;
    const holder = target.holder as Record<string | number, string>;
    const chars = Array.from(holder[target.key] ?? '');
    while (chars.length > 0 && over > 0) over -= jsonBytes(chars.pop() ?? '');
    holder[target.key] = chars.join('');
  }
  return copy;
}

describe('trimInputMessages', () => {
  it('empties 20,000 one-character strings of one tool response in linear time', () => {
    const asked = text('user', 'hi');
    const messages: GenAiMessage[] = [
      asked,
      {
        role: 'tool',
        parts: [
          { type: 'tool_call_response', id: 'c1', response: Array<string>(20_000).fill('v') },
        ],
      },
    ];
    const started = performance.now();
    // The question goes whole, then each 'v' saves one byte: the first 10,000 come back empty.
    const out = trimInputMessages(messages, bytes(asked) + 1 + 10_000);
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(2_000);
    expect(out).toEqual([
      {
        role: 'tool',
        parts: [
          {
            type: 'tool_call_response',
            id: 'c1',
            response: [...Array<string>(10_000).fill(''), ...Array<string>(10_000).fill('v')],
          },
        ],
      },
    ]);
  });

  it('returns what the quadratic version returned, for every excess up to past the input size', () => {
    const shared = { note: 'shared by two messages' };
    const fixtures: GenAiMessage[][] = [
      [
        text('system', 'Be brief. é😀'),
        text('system', 'tie1'),
        text('user', 'tie1'),
        {
          role: 'assistant',
          parts: [
            { type: 'text', content: 'tie2' },
            {
              type: 'tool_call',
              id: 'c1',
              name: 'lookup',
              arguments: { q: 'say "hi"\n', list: ['<b>', 'a b'], content: { deep: 'x\u0001y' } },
            },
          ],
        },
        { role: 'system', parts: [{ type: 'text', content: shared }] },
        {
          role: 'tool',
          parts: [
            {
              type: 'tool_call_response',
              id: 'c1',
              response: ['tie3', 'é é', { n: '😀😀', response: 'tie4' }],
            },
            {
              type: 'custom',
              label: 'not content',
              meta: { arguments: 'nested key', content: shared },
            },
          ],
        },
        text('user', 'last é😀 "q" \n <tag>   \u0007'),
      ],
      // Only the leading system messages and the last one reach the string cuts: here they hold
      // several non-system strings, ties, and one object in both a system and a tool message.
      [
        { role: 'system', parts: [{ type: 'text', content: shared }] },
        text('system', 'tie1'),
        text('user', 'dropped first'),
        {
          role: 'tool',
          parts: [
            {
              type: 'tool_call_response',
              id: 'c1',
              response: ['tie1', 'é😀 longer', 'tie1', { content: shared }],
            },
            { type: 'text', content: 'tie1' },
          ],
        },
      ],
      [text('system', 'only system'), text('system', 'tie1'), text('system', 'tie2')],
      [text('user', '😀é"\n< \u0001')],
      [
        { role: 'user', parts: [{ type: 'tool_call', name: 'no content' }] },
        { role: 'assistant', parts: [{ type: 'text', content: '' }] },
      ],
    ];
    for (const messages of fixtures) {
      const overs = Array.from({ length: bytes(messages) + 12 }, (_, n) => n - 1);
      const after = overs.map((over) => JSON.stringify(trimInputMessages(messages, over)));
      expect(after).toEqual(overs.map((over) => JSON.stringify(trimBefore(messages, over))));
      // Past the input size every string is empty and it still does not fit.
      expect(after.at(-1)).toBeUndefined();
    }
  });
});

describe('call_index with a merged twin', () => {
  it('counts the larger callCount of a later twin', () => {
    const analytics = setup({ emitLlmCalls: true });
    const i = startInteraction({ userId: 'u' });
    const times = { startedAt: 1000, endedAt: 2000 };
    i.recordCall({ ...call, responseId: 'twin', integration: 'tracing', ...times });
    i.recordCall({ ...call, responseId: 'twin', integration: 'openai', callCount: 3, ...times });
    i.recordCall({ ...call, responseId: 'next' });
    i.end();
    expect(llmEvents(analytics).map((p) => p.call_index)).toEqual([1, 4]);
  });
});

describe('review fixes', () => {
  it('captures before pricing and ignores content reported after the interaction ends', () => {
    let calls = 0;
    const analytics = setup({
      emitLlmCalls: true,
      captureContent: true,
      redact: (t) => {
        calls++;
        return t;
      },
      credits: () => {
        expect(calls).toBeGreaterThan(0); // capture has already settled before pricing
        i.end();
        return 1;
      },
    });
    const i = startInteraction({ userId: 'u' });
    i.recordCall({ ...call, inputMessages: [text('user', 'hi')], outputText: 'yo' });
    const capturedCalls = calls;
    i.recordCall({ ...call, inputMessages: [text('user', 'late')], outputText: 'late' });
    expect(calls).toBe(capturedCalls);
    expect(
      analytics.named('ai_llm_response_received').every((e) => !('output_text' in e.properties)),
    ).toBe(true);
  });

  it('stops buffering streamed text at the masking cap', async () => {
    setup({ emitLlmCalls: true, captureContent: true });
    const { BaseStreamObserver } = await import('../src/internal/intercept.ts');
    const i = startInteraction({ userId: 'u' });
    const observer = new BaseStreamObserver('openai', 'openai', i, false, 'm');
    for (let n = 0; n < 10; n++) observer.noteText('a'.repeat(20_000));
    expect(observer.text.length).toBe(40_000);
    i.end();
  });

  it('restores call_index of a pending call from a snapshot', () => {
    const analytics = setup({ emitLlmCalls: true });
    const i = startInteraction({
      resume: {
        interaction_id: 'pending-run',
        conversation_id: 'c',
        trigger: 'user',
        user_id: 'u',
        pause_count: 1,
        total_paused_ms: 0,
        paused_at: 1,
        call_sequence: 5,
        pending_calls: [
          {
            provider: 'openai',
            model: 'm',
            call_event_pending: true,
            call_index: 5,
            input_tokens: 3,
            output_tokens: 1,
            matched: true,
          },
        ],
      } as never,
    });
    i.recordCall({ ...call, responseId: 'next' });
    i.end();
    expect(llmEvents(analytics).map((p) => p.call_index)).toEqual([5, 6]);
  });

  it('writes call_index of pending calls into the snapshot only with emitLlmCalls', () => {
    for (const emitLlmCalls of [true, false]) {
      setup({ emitLlmCalls });
      const i = startInteraction({ userId: 'u' });
      i.recordCall({ ...call, responseId: 'a' });
      const snapshot = i.pause() as unknown as { pending_calls?: Array<Record<string, unknown>> };
      for (const p of snapshot.pending_calls ?? []) expect('call_index' in p).toBe(emitLlmCalls);
    }
  });
});

describe('cyclic and deep values', () => {
  const cyclic = () => {
    const a: Record<string, unknown> = { name: 'a' };
    a.self = a;
    return a;
  };
  const deep = (n: number) => {
    let v: unknown = 'leaf';
    for (let i = 0; i < n; i++) v = { next: v };
    return v;
  };
  const record = (extra: Record<string, unknown>) => {
    const analytics = setup({ emitLlmCalls: true, captureContent: true, onError: () => undefined });
    const i = startInteraction({ userId: 'u' });
    expect(() => i.recordCall({ ...call, outputText: 'kept', ...extra })).not.toThrow();
    i.end();
    return llmEvents(analytics)[0];
  };

  it('does not throw for a cycle in a tool response, tool arguments or a part, and still sends the call', () => {
    for (const extra of [
      {
        inputMessages: [
          { role: 'tool', parts: [{ type: 'tool_call_response', id: 't', response: cyclic() }] },
        ],
      },
      {
        inputMessages: [
          { role: 'assistant', parts: [{ type: 'tool_call', name: 'f', arguments: cyclic() }] },
        ],
      },
      { inputMessages: [{ role: 'user', parts: [cyclic()] }] },
      { outputToolCalls: [{ name: 'f', arguments: cyclic() }] },
    ]) {
      const p = record(extra);
      expect(p?.call_index).toBe(1);
      expect(p?.output_text).toBe('kept');
      expect(JSON.stringify(p)).toBeTypeOf('string');
    }
  });

  it('cuts a value nested deeper than 64 levels, without a stack overflow', () => {
    const p = record({
      inputMessages: [
        { role: 'tool', parts: [{ type: 'tool_call_response', response: deep(100_000) }] },
      ],
    });
    expect(p?.call_index).toBe(1);
    expect(p?.output_text).toBe('kept');
    let depth = 0;
    for (let v: unknown = p?.input_messages; v && typeof v === 'object'; depth++)
      v = Array.isArray(v) ? v[0] : Object.values(v)[0];
    expect(depth).toBeLessThanOrEqual(64);
    expect(JSON.stringify(p)).not.toContain('leaf');
  });

  it('drops the cyclic reference and keeps the rest of the object', () => {
    const p = record({
      inputMessages: [
        { role: 'tool', parts: [{ type: 'tool_call_response', response: cyclic() }] },
      ],
    });
    expect(p?.input_messages).toEqual([
      { role: 'tool', parts: [{ type: 'tool_call_response', response: { name: 'a' } }] },
    ]);
  });

  it('survives bigint, functions and odd values in arguments', () => {
    const p = record({
      outputToolCalls: [
        { name: 'f', arguments: { n: 10n, f: () => 1, d: new Date(0), s: Symbol('x') } },
      ],
    });
    expect(p?.output_tool_calls).toEqual([
      { name: 'f', arguments: { n: '10', d: '1970-01-01T00:00:00.000Z' } },
    ]);
  });

  it('keeps a shared (non-cyclic) object that appears twice', () => {
    const shared = { x: 1 };
    const p = record({
      inputMessages: [
        {
          role: 'tool',
          parts: [{ type: 'tool_call_response', response: { a: shared, b: shared } }],
        },
      ],
    });
    expect(p?.input_messages).toEqual([
      {
        role: 'tool',
        parts: [{ type: 'tool_call_response', response: { a: { x: 1 }, b: { x: 1 } } }],
      },
    ]);
  });
});

it('normalises primitive Map keys and drops unsupported keys and cyclic values', async () => {
  const { plain, stripBinary } = await import('../src/core/call-content.ts');
  const cycle: Record<string, unknown> = { text: 'keep' };
  cycle.self = cycle;
  expect(
    stripBinary(
      plain(
        new Map<unknown, unknown>([
          [1, 'one'],
          [true, 'yes'],
          [2n, cycle],
          [{}, 'drop'],
          [Symbol('x'), 'drop'],
        ]),
      ),
    ),
  ).toEqual({ '1': 'one', true: 'yes', '2': { text: 'keep' } });
});
