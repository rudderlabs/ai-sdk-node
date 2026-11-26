import { Budget, stripBinary } from '../core/normalize.js';
import type { NormalizedSpan } from './normalized-types.js';
import { asCount, asString } from './attributes.js';
import type { GenAiSummary } from './types.js';

function asStringArray(value: unknown): string[] | undefined {
  if (typeof value === 'string') return value === '' ? undefined : [value];
  if (!Array.isArray(value)) return undefined;
  const strings = value.filter((item): item is string => typeof item === 'string');
  return strings.length > 0 ? strings : undefined;
}

const wrapped = new WeakSet<object>();

/**
 * Each attribute as a copy of the whole bag would have it, read from the app's bag once and copied
 * only when asked for: an attribute nobody reads (a large app value) is never touched. An already
 * wrapped bag is returned as is.
 */
export function strippedAttributes<A extends object>(attributes: A): A {
  if (wrapped.has(attributes)) return attributes;
  const copies = new Map<string | symbol, unknown>();
  const read = (key: string | symbol): unknown => {
    if (!copies.has(key))
      copies.set(
        key,
        stripBinary((attributes as Record<string | symbol, unknown>)[key], new Budget(Infinity), [
          attributes,
        ]),
      );
    return copies.get(key);
  };
  const view = new Proxy({} as A, {
    get: (_, key) => (Object.hasOwn(attributes, key) ? read(key) : undefined),
    has: (_, key) => Object.hasOwn(attributes, key),
    ownKeys: () => Reflect.ownKeys(attributes),
    getOwnPropertyDescriptor: (_, key) =>
      Object.hasOwn(attributes, key)
        ? { enumerable: true, configurable: true, get: () => read(key) }
        : undefined,
  });
  wrapped.add(view);
  return view;
}

/** Builds `properties.gen_ai` from OpenTelemetry GenAI semantic-convention attributes. */
export function summarizeGenAi(span: NormalizedSpan): GenAiSummary {
  const a = strippedAttributes(span.attributes);
  const summary: GenAiSummary = {};
  const set = <K extends keyof GenAiSummary>(key: K, value: GenAiSummary[K] | undefined): void => {
    if (value !== undefined) summary[key] = value;
  };
  set('provider_name', asString(a['gen_ai.provider.name']) ?? asString(a['gen_ai.system']));
  set('operation_name', asString(a['gen_ai.operation.name']));
  set('request_model', asString(a['gen_ai.request.model']));
  set('response_model', asString(a['gen_ai.response.model']));
  set(
    'input_tokens',
    asCount(a['gen_ai.usage.input_tokens']) ?? asCount(a['gen_ai.usage.prompt_tokens']),
  );
  set(
    'output_tokens',
    asCount(a['gen_ai.usage.output_tokens']) ?? asCount(a['gen_ai.usage.completion_tokens']),
  );
  const singularFinishReason = asString(a['gen_ai.response.finish_reason']);
  set(
    'finish_reasons',
    a['gen_ai.response.finish_reasons'] !== undefined
      ? asStringArray(a['gen_ai.response.finish_reasons'])
      : singularFinishReason === undefined
        ? undefined
        : [singularFinishReason.slice(singularFinishReason.lastIndexOf('.') + 1).toLowerCase()],
  );
  set('conversation_id', asString(a['gen_ai.conversation.id']));
  return summary;
}
