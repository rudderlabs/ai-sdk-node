import { stripEntry } from '../core/normalize.js';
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
 * Each attribute as a whole-bag copy would have it, including which keys exist: read from the app's
 * bag once, when asked for, and copied then. An attribute nobody asks about is never touched
 * (`ownKeys` asks about all of them, as the whole-bag copy did). An already wrapped bag is reused.
 */
export function strippedAttributes<A extends object>(attributes: A): A {
  if (wrapped.has(attributes)) return attributes;
  const entries = new Map<string | symbol, ReturnType<typeof stripEntry>>();
  const entry = (key: string | symbol): ReturnType<typeof stripEntry> => {
    let found = entries.get(key);
    if (!found) {
      // Only own, enumerable, string-keyed properties count, as for the whole-bag copy; the
      // descriptor is read without running a getter.
      found =
        typeof key === 'string' &&
        Object.getOwnPropertyDescriptor(attributes, key)?.enumerable === true
          ? stripEntry((attributes as Record<string | symbol, unknown>)[key], attributes)
          : { present: false };
      entries.set(key, found);
    }
    return found;
  };
  const view = new Proxy({} as A, {
    get: (_, key) => entry(key).value,
    has: (_, key) => entry(key).present,
    ownKeys: () => Object.keys(attributes).filter((key) => entry(key).present),
    getOwnPropertyDescriptor: (_, key) =>
      entry(key).present
        ? { enumerable: true, configurable: true, get: () => entry(key).value }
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
