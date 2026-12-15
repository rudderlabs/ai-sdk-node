import { describe, expect, it, vi } from 'vitest';
import { aiInteraction } from '../src/index.ts';
import { setup } from './helpers.ts';

async function run<Args, Result>(
  args: Args,
  result: Result,
  properties: (args: Args, result: Result) => Record<string, unknown>,
  options: { capture?: boolean; when?: () => boolean; tool?: () => void; inline?: boolean } = {},
) {
  const analytics = setup({
    captureContent: options.capture ?? true,
    eventRules: { tools: { lookup: { event: 'lookup_done', when: options.when, properties } } },
  });
  await aiInteraction({ userId: 'u1' }, (interaction) => {
    interaction.recordToolCall(1, [
      { id: 't1', name: 'lookup', args, ...(options.inline && { result, error: false }) },
    ]);
    options.tool?.();
    if (!options.inline) interaction.recordToolResult('t1', { result, error: false });
  });
  return analytics.named('lookup_done')[0]?.properties;
}

describe('report-copy edits by declared tool rules', () => {
  it.each([false, true])('N1: retains a failed toJSON lookup (capture=%s)', async (capture) => {
    let reads = 0;
    const args = {
      privateField: 'PRIVATE_CANARY',
      get toJSON() {
        if (++reads === 1) throw new Error('failed serializer lookup');
        return undefined;
      },
    };
    expect(await run(args, null, (input) => ({ input }), { capture })).toMatchObject({
      input: null,
    });
    expect(reads).toBe(1);
  });

  it.each([false, true])('N2: keeps reported list positions (serializer=%s)', async (serialize) => {
    const media = { mime_type: 'image/png', data: 'QUJDRA==' };
    const items: unknown[] = ['public', serialize ? media : 'data:image/png;base64,QUJDRA=='];
    const args = serialize
      ? { toJSON: () => items.map((item) => (item === media ? { ...media } : item)) }
      : items;
    const event = await run(args, null, (input) => {
      items.shift();
      if (serialize) Reflect.deleteProperty(media, 'mime_type');
      else items[0] = 'QUJDRA==';
      return { input };
    });
    expect(event?.input).toEqual([
      'public',
      serialize ? { mime_type: 'image/png' } : 'data:image/png',
    ]);
  });

  it.each([false, true])(
    'N3: does not inspect serializer output before when() (capture=%s)',
    async (capture) => {
      let reads = 0;
      let propertiesCalls = 0;
      const shared = {
        toJSON: () => ({ public: true }),
        get privateField() {
          reads++;
          return 'PRIVATE_CANARY';
        },
      };
      const args = { shared, wrapper: { toJSON: () => shared } };
      const event = await run(
        args,
        null,
        () => {
          propertiesCalls++;
          return {};
        },
        {
          capture,
          when: () => {
            expect(reads).toBe(0);
            return false;
          },
        },
      );
      expect(event).toBeUndefined();
      expect(reads).toBe(0);
      expect(propertiesCalls).toBe(0);
    },
  );

  it.each([false, true])(
    'removes root and nested keys and applies plain replacements (inline=%s)',
    async (inline) => {
      const args = {
        ssn: 'private',
        nested: { ssn: 'private', mask: 'private', nullable: 'private' },
      };
      const result = { ssn: 'private', nested: { ssn: 'private' } };
      const event = await run(
        args,
        result,
        (input, output) => {
          Reflect.deleteProperty(input, 'ssn');
          Reflect.deleteProperty(input.nested, 'ssn');
          Reflect.deleteProperty(output, 'ssn');
          Reflect.deleteProperty(output.nested, 'ssn');
          input.nested.mask = '***';
          Object.assign(input.nested, { nullable: null, added: 'private' });
          return { input, output };
        },
        { inline },
      );
      expect(event?.input).toEqual({ nested: { mask: '***', nullable: null } });
      expect(event?.output).toEqual({ nested: {} });
    },
  );

  it('uses report values for earlier mutations, boxed replacements, and serializer output', async () => {
    const serialized = { ssn: 'report' };
    const args = { earlier: 'report', boxed: 'report', serialized: { toJSON: () => serialized } };
    const event = await run(
      args,
      null,
      (input) => {
        class Boxed extends String {}
        Object.assign(input, { boxed: new Boxed('PRIVATE_CANARY') });
        serialized.ssn = 'PRIVATE_CANARY';
        return { input };
      },
      {
        tool: () => {
          args.earlier = 'PRIVATE_CANARY';
        },
      },
    );
    expect(event?.input).toEqual({
      earlier: 'report',
      boxed: 'report',
      serialized: { ssn: 'report' },
    });
  });

  it('strips sibling payloads when a plain substitution creates a media marker', async () => {
    const args = { type: 'ordinary', data: 'PRIVATE_CANARY' };
    const event = await run(args, null, (input) => {
      input.type = 'image';
      return { input };
    });
    expect(event?.input).toEqual({ type: 'image' });
  });

  it('reapplies binary policy without overwriting existing placeholders', async () => {
    const args = {
      mime_type: ['image/png'],
      data: 'report',
      url: 'data:image/png;base64,QUJDRA==',
      other: 'report',
      bytes: { type: 'ordinary', data: [65, 66] },
    };
    const event = await run(args, null, (input) => {
      Object.assign(input, { mime_type: 'image/png', data: 'PRIVATE_CANARY', url: 'QUJDRA==' });
      input.other = 'data:image/png;base64,PRIVATE_CANARY';
      input.bytes.type = 'Buffer';
      return { input };
    });
    expect(event?.input).toEqual({
      mime_type: 'image/png',
      url: 'data:image/png',
      other: 'data:image/png',
    });
  });

  it('does not enumerate a snapshot when when() rejects', async () => {
    const args = { ssn: 'private' };
    const keys = vi.spyOn(Object, 'keys');
    const count = () => keys.mock.calls.filter(([value]) => value === args).length;
    let before = 0;
    const properties = vi.fn(() => ({}));
    try {
      const event = await run(args, null, properties, {
        when: () => {
          before = count();
          return false;
        },
      });
      expect(event).toBeUndefined();
      expect(count()).toBe(before);
      expect(properties).not.toHaveBeenCalled();
    } finally {
      keys.mockRestore();
    }
  });

  it('does not execute accessors or proxy traps while comparing edits', async () => {
    const ownKeys = vi.fn(Reflect.ownKeys);
    const privateField = vi.fn(() => 'report');
    const proxy = new Proxy({ ssn: 'report' }, { ownKeys });
    const args = {
      get secret() {
        return privateField();
      },
      proxy,
      kept: 'report',
    };
    const event = await run(
      args,
      null,
      (input) => {
        Object.defineProperty(input, 'kept', {
          get: () => {
            throw Error('rule getter');
          },
        });
        Reflect.deleteProperty(input, 'secret');
        delete (input.proxy as { ssn?: string }).ssn;
        return { input };
      },
      {
        when: () => {
          ownKeys.mockClear();
          privateField.mockClear();
          return true;
        },
      },
    );
    expect(event?.input).toEqual({ secret: 'report', proxy: { ssn: 'report' }, kept: 'report' });
    expect(ownKeys).not.toHaveBeenCalled();
    expect(privateField).not.toHaveBeenCalled();
  });

  it('does not edit a serialized report whose original lost its serializer', async () => {
    const args = { ssn: 'handler', toJSON: vi.fn(() => ({ ssn: 'report' })) };
    const serializer = args.toJSON;
    const event = await run(
      args,
      null,
      (input) => {
        input.ssn = 'PRIVATE_CANARY';
        return { input };
      },
      {
        tool: () => {
          Reflect.deleteProperty(args, 'toJSON');
        },
      },
    );
    expect(event?.input).toEqual({ ssn: 'report' });
    expect(serializer).toHaveBeenCalledOnce();
  });

  it('captures a new rule value through its serializer only once', async () => {
    const toJSON = vi.fn(() => 'new');
    const value = { toJSON };
    const event = await run({}, null, () => ({ first: value, second: value }));
    expect(event).toMatchObject({ first: 'new', second: 'new' });
    expect(toJSON).toHaveBeenCalledOnce();
  });

  it.each([false, true])('keeps stripped Buffer aliases out (inline=%s)', async (inline) => {
    const buffer = { type: 'Buffer', data: [81, 82, 83] };
    const event = await run(
      { buffer },
      null,
      () => {
        Reflect.deleteProperty(buffer, 'type');
        return { buffer };
      },
      { inline },
    );
    expect(event).not.toHaveProperty('buffer');
  });

  it('keeps a serializer’s scalar data URI as a placeholder', async () => {
    let output = 'data:image/png;base64,QUJDRA==';
    const toJSON = vi.fn(() => output);
    const value = { toJSON };
    const event = await run({ value }, null, () => {
      output = 'QUJDRA==';
      return { alias: value };
    });
    expect(event?.alias).toBe('data:image/png');
    expect(toJSON).toHaveBeenCalledOnce();
  });

  it('does not read a rule-added property absent from the report copy', async () => {
    const args = { name: 'public' };
    const get = vi.fn(() => Array(100_000).fill('private'));
    const event = await run(args, null, (input) => {
      Object.defineProperty(input, '0', { enumerable: true, get });
      return { input, independent: 'public' };
    });
    expect(event?.input).toEqual({ name: 'public' });
    expect(event?.independent).toBe('public');
    expect(get).not.toHaveBeenCalled();
  });

  it('keeps an edited alias out of a second rule’s report copy', async () => {
    const args = { ssn: 'report' };
    const shared = { args };
    const analytics = setup({
      eventRules: {
        tools: {
          first: {
            event: 'first_done',
            properties: () => {
              args.ssn = 'first mask';
              return { shared };
            },
          },
          second: { event: 'second_done', properties: () => ({ shared }) },
        },
      },
    });
    await aiInteraction({ userId: 'u1' }, (interaction) => {
      interaction.recordToolCall(2, [
        { id: 'first', name: 'first', args, error: false },
        { id: 'second', name: 'second', args, error: false },
      ]);
    });
    expect(analytics.one('first_done').properties.shared).toEqual({ args: { ssn: 'first mask' } });
    expect(analytics.one('second_done').properties.shared).toEqual({ args: { ssn: 'report' } });
  });
});
