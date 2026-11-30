import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { startInteraction, type PausedInteraction } from '../src/index.ts';
import { setup } from './helpers.ts';

type Bag = Record<string, unknown>;
const fixture = JSON.parse(
  readFileSync(new URL('../spec/fixtures/app-value-cycles-v0.1.json', import.meta.url), 'utf8'),
) as { targets: string[]; cases: Array<{ name: string; input: Bag; expected: Bag }> };

function build(input: unknown): Bag {
  const named = new Map<string, unknown>();
  const path: object[] = [];
  let output: unknown;
  const tasks: Array<() => void> = [];
  const visit = (raw: unknown, put: (value: unknown) => void): void => {
    if (raw === null || typeof raw !== 'object') return put(raw);
    const node = raw as Bag;
    if ('$up' in node) return put(path[path.length - Number(node.$up)]);
    if ('$same' in node) {
      const name = String(node.$same);
      if (!('value' in node)) return put(named.get(name));
      tasks.push(() =>
        visit(node.value, (value) => {
          named.set(name, value);
          put(value);
        }),
      );
      return;
    }
    if ('$nest' in node) {
      tasks.push(() =>
        visit(node.$nest, (base) => {
          let value = base;
          for (let i = 0; i < Number(node.depth); i++)
            value =
              'keys' in node
                ? Object.fromEntries((node.keys as string[]).map((key) => [key, value]))
                : Array.from({ length: Number(node.width) }, () => value);
          put(value);
        }),
      );
      return;
    }
    const out: Bag | unknown[] = Array.isArray(raw) ? [] : {};
    put(out);
    path.push(out);
    tasks.push(() => {
      path.pop();
    });
    const entries = Object.entries(raw);
    for (let i = entries.length - 1; i >= 0; i--) {
      const [key, value] = entries[i]!;
      tasks.push(() =>
        visit(value, (built) => {
          Object.defineProperty(out, key, {
            value: built,
            enumerable: true,
            configurable: true,
            writable: true,
          });
        }),
      );
    }
  };
  tasks.push(() =>
    visit(input, (value) => {
      output = value;
    }),
  );
  while (tasks.length) tasks.pop()!();
  return output as Bag;
}

const call = { provider: 'openai', model: 'gpt-4o-mini', inputTokens: 10, outputTokens: 2 };
describe('app-value-cycles-v0.1 fixture', () => {
  for (const target of fixture.targets)
    it.each(fixture.cases)(`${target}: $name`, ({ input, expected }) => {
      const analytics = setup({ emitLlmCalls: true });
      const values = build(input);
      const want = build(expected);
      const interaction = startInteraction({
        userId: 'u',
        ...(target === 'context' ? { context: values } : {}),
      });
      interaction.recordCall(call);
      const snapshot = interaction.pause(
        target === 'extra_properties' ? { extraProperties: values } : {},
      )!;
      expect(snapshot).toBeDefined();
      const portable = JSON.parse(JSON.stringify(snapshot)) as PausedInteraction;
      const resumed = startInteraction({ resume: portable });
      resumed.end(target === 'extra_properties' ? { extraProperties: values } : {});
      expect(analytics.names()).toEqual([
        'ai_user_prompt_created',
        'ai_llm_response_received',
        'ai_response_received',
        'ai_response_received',
      ]);
      if (target === 'context') {
        expect(snapshot.context).toEqual(want);
        for (const event of analytics.events) {
          const { wrapperLibrary: _wrapper, ...context } = event.context;
          expect(context).toEqual(want);
        }
      } else {
        expect(analytics.named('ai_response_received')).toHaveLength(2);
        for (const event of analytics.named('ai_response_received'))
          for (const key of Object.keys(input)) {
            expect(Object.hasOwn(event.properties, key)).toBe(Object.hasOwn(want, key));
            if (Object.hasOwn(want, key)) expect(event.properties[key]).toEqual(want[key]);
          }
      }
      for (const event of analytics.events) expect(() => JSON.stringify(event)).not.toThrow();
    });
});
