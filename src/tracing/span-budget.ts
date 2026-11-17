import { isContentAttribute, isContentEvent } from './content.js';
import type { OtlpKeyValue, OtlpTraceRequest } from './otlp.js';
import { jsonByteLength, truncateToMinimum } from './truncate.js';
import type { SpanTrackMessage } from './types.js';

const mandatoryAttributes = new Set([
  'gen_ai.operation.name',
  'gen_ai.provider.name',
  'gen_ai.system',
  'gen_ai.request.model',
  'gen_ai.conversation.id',
  'rudderstack.interaction_id',
  'rudderstack.span_source',
  'user.id',
  'rudderstack.anonymous_id',
]);
const mandatorySummary = new Set([
  'operation_name',
  'provider_name',
  'request_model',
  'conversation_id',
]);

const compareKeys = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));

/** One definition of the core admitted before suppression and retained during shedding. */
export function mandatorySpanCore(message: SpanTrackMessage): SpanTrackMessage {
  const core = structuredClone(message);
  const properties = core.properties;
  delete properties.status_message;
  const summary = properties.gen_ai as Record<string, unknown> | undefined;
  if (summary)
    for (const key of Object.keys(summary))
      if (!mandatorySummary.has(key)) Reflect.deleteProperty(summary, key);
  const otlp = properties.otlp as OtlpTraceRequest;
  const resource = otlp.resourceSpans[0];
  const scope = resource.scopeSpans[0];
  const span = scope.spans[0];
  span.attributes = span.attributes.filter(({ key }) => mandatoryAttributes.has(key));
  span.events = [];
  span.links = [];
  delete span.droppedAttributesCount;
  delete span.droppedEventsCount;
  delete span.droppedLinksCount;
  delete span.status.message;
  resource.resource.attributes = [];
  delete scope.scope.attributes;
  truncateToMinimum(otlp);
  properties.truncated = true;
  return core;
}

/** Space for completion's duration/status and a parent ID assigned by delayed integrations. */
export const SPAN_COMPLETION_RESERVE_BYTES = 96;

/** FIXTURE-FORMAT.md#sdk-span-delivery-budget is the shared shedding contract.
 * Content first, then other optional fields; each group is largest compact-JSON value first.
 * Equal sizes retain collection order; keyed collections use UTF-8 key order.
 */
export function shedSpanAttributes(
  message: SpanTrackMessage,
  admitted: SpanTrackMessage,
  maxBytes: number,
): void {
  const core = structuredClone(admitted);
  const properties = message.properties;
  const otlp = properties.otlp as OtlpTraceRequest;
  const resource = otlp.resourceSpans[0];
  const scope = resource.scopeSpans[0];
  const span = scope.spans[0];
  const coreSpan = (core.properties.otlp as OtlpTraceRequest).resourceSpans[0].scopeSpans[0]
    .spans[0];
  const admittedAttributes = new Set(coreSpan.attributes.map(({ key }) => key));
  const summary = (properties.gen_ai ??= {}) as Record<string, unknown>;
  const coreSummary = (core.properties.gen_ai ?? {}) as Record<string, unknown>;
  properties.truncated = true;

  const candidates: { content: boolean; bytes: number; remove(): void }[] = [];
  const add = (value: unknown, content: boolean, remove: () => void) => {
    candidates.push({ content, bytes: jsonByteLength(value), remove });
  };
  const attributes = (values: OtlpKeyValue[], mandatory = false) => {
    for (const entry of [...values].sort((a, b) => compareKeys(a.key, b.key))) {
      if (mandatory && admittedAttributes.has(entry.key)) continue;
      add(entry, isContentAttribute(entry.key, scope.scope.name), () => {
        values.splice(values.indexOf(entry), 1);
      });
    }
  };
  attributes(span.attributes, true);
  attributes(resource.resource.attributes);
  attributes(scope.scope.attributes ?? []);
  for (const event of [...span.events])
    add(event, isContentEvent(event.name), () => span.events.splice(span.events.indexOf(event), 1));
  for (const link of [...span.links])
    add(link, false, () => span.links.splice(span.links.indexOf(link), 1));
  if (span.status.message !== undefined)
    add(span.status.message, true, () => delete span.status.message);
  if (properties.status_message !== undefined)
    add(properties.status_message, true, () => delete properties.status_message);
  for (const [key, value] of Object.entries(summary).sort(([a], [b]) => compareKeys(a, b)))
    if (!(key in coreSummary)) add(value, false, () => Reflect.deleteProperty(summary, key));
  for (const [key, value] of Object.entries(properties).sort(([a], [b]) => compareKeys(a, b)))
    if (!(key in core.properties)) add(value, false, () => Reflect.deleteProperty(properties, key));
  for (const key of ['droppedAttributesCount', 'droppedEventsCount', 'droppedLinksCount'] as const)
    if (span[key] !== undefined) add(span[key], false, () => Reflect.deleteProperty(span, key));
  candidates.sort((a, b) => Number(b.content) - Number(a.content) || b.bytes - a.bytes);
  for (const candidate of candidates) {
    if (jsonByteLength(message) <= maxBytes) break;
    candidate.remove();
  }
  if (jsonByteLength(message) > maxBytes) {
    // Enrichment can change mandatory request values too. Retain their admitted values
    // after exhausting optional fields; IDs, completion timing and status stay current.
    for (const key of [
      'trace_id',
      'span_id',
      'parent_span_id',
      'start_time',
      'end_time',
      'duration_ms',
      'status_code',
    ])
      core.properties[key] = properties[key];
    coreSpan.traceId = span.traceId;
    coreSpan.spanId = span.spanId;
    if (span.parentSpanId) coreSpan.parentSpanId = span.parentSpanId;
    else delete coreSpan.parentSpanId;
    coreSpan.startTimeUnixNano = span.startTimeUnixNano;
    coreSpan.endTimeUnixNano = span.endTimeUnixNano;
    coreSpan.status = { code: span.status.code };
    core.messageId = message.messageId;
    core.timestamp = message.timestamp;
    Object.assign(message, core);
  }
}
