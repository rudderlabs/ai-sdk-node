import type { SpanAttributes as Attributes } from '../../src/tracing/normalized-types.ts';
import { describe, expect, it, vi } from 'vitest';
import { maskContent, stripContent } from '../../src/tracing/content.ts';
import type { SpanContent } from '../../src/tracing/otlp.ts';
import { setup } from '../helpers.ts';

const locations = ['span', 'event', 'content_event', 'resource', 'scope', 'link'] as const;
type Location = (typeof locations)[number];

function at(location: Location, attributes: Attributes): SpanContent {
  return {
    attributes: location === 'span' ? attributes : {},
    events:
      location === 'event' || location === 'content_event'
        ? [
            {
              name: location === 'event' ? 'custom' : 'gen_ai.user.message',
              time: [0, 0],
              attributes,
            },
          ]
        : [],
    resourceAttributes: location === 'resource' ? attributes : {},
    scopeAttributes: location === 'scope' ? attributes : {},
    links:
      location === 'link'
        ? [
            {
              context: { traceId: '1'.repeat(32), spanId: '2'.repeat(16), traceFlags: 1 },
              attributes,
            },
          ]
        : [],
  };
}

function attributesAt(content: SpanContent, location: Location): Attributes {
  switch (location) {
    case 'span':
      return content.attributes;
    case 'event':
    case 'content_event':
      return content.events[0]!.attributes!;
    case 'resource':
      return content.resourceAttributes!;
    case 'scope':
      return content.scopeAttributes!;
    case 'link':
      return content.links![0]!.attributes!;
  }
}

describe.each(locations)('structured content in %s attributes', (location) => {
  const key = location === 'content_event' ? 'content' : 'input.value';

  it('masks every nested string through built-ins and the hook without mutating the input', () => {
    const redact = vi.fn((text: string) => text.replace('custom', '[custom]'));
    setup({ global: false, redact });
    const value = {
      text: 'jane@example.com',
      nested: [7, false, null, undefined, 9n, new Uint8Array([1, 2]), { items: [['custom', '']] }],
    };
    const attributes = { [key]: value, other: 42 } as unknown as Attributes;
    const input = at(location, attributes);
    const original = structuredClone(input);
    const output = maskContent(input);
    expect(attributesAt(output, location)).toEqual({
      [key]: {
        text: '[email]',
        nested: [7, false, null, undefined, 9n, { items: [['[custom]', '']] }],
      },
      other: 42,
    });
    expect(redact.mock.calls).toEqual([['[email]'], ['custom'], ['']]);
    expect(input).toEqual(original);
  });

  it.each(['throw', 'non_string', 'too_long'])(
    'drops the whole attribute when a nested string is withheld: %s',
    (reason) => {
      setup({
        global: false,
        redact:
          reason === 'too_long'
            ? true
            : (text) => {
                if (text !== 'withhold') return text;
                if (reason === 'throw') throw new Error('withheld');
                return undefined as unknown as string;
              },
      });
      const attributes = {
        [key]: [
          'kept',
          { nested: [{ text: reason === 'too_long' ? 'x'.repeat(32_001) : 'withhold' }] },
          7,
        ],
        other: 42,
      } as unknown as Attributes;
      const input = at(location, attributes);
      const original = structuredClone(input);
      expect(attributesAt(maskContent(input), location)).toEqual({ other: 42 });
      expect(input).toEqual(original);
    },
  );

  it('keeps structured values with redact: false and strips them with capture off', () => {
    setup({ global: false, redact: false });
    const attributes = {
      [key]: { text: 'jane@example.com', nested: [7, { text: 'ops@example.com' }] },
    } as unknown as Attributes;
    const input = at(location, attributes);
    expect(attributesAt(maskContent(input), location)).toEqual(attributes);
    const stripped = stripContent(input);
    if (location === 'content_event') expect(stripped.events).toEqual([]);
    else expect(attributesAt(stripped, location)).toEqual({});
  });
});

it('normalises cycles, Maps, Sets and bytes before masking captured attributes', () => {
  setup();
  const value: Record<string, unknown> = {
    map: new Map([[1, 'a@example.com']]),
    bytes: new Uint8Array([1]),
    set: new Set(['a@example.com']),
  };
  value.self = value;
  expect(
    maskContent({ attributes: { 'gen_ai.input.messages': value }, events: [] }).attributes,
  ).toEqual({ 'gen_ai.input.messages': { map: { '1': '[email]' }, set: ['[email]'] } });
});
