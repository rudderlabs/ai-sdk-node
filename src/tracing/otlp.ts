import { stripBinary } from '../core/normalize.js';
import type {
  SpanAttributes as Attributes,
  SpanTime as HrTime,
  NormalizedLink as Link,
  NormalizedSpan,
  NormalizedEvent as TimedEvent,
} from './normalized-types.js';

/** OTLP/JSON `AnyValue`. */
export type OtlpAnyValue =
  | { stringValue: string }
  | { boolValue: boolean }
  | { intValue: string }
  | { doubleValue: number | string }
  | { bytesValue: string }
  | { arrayValue: { values: OtlpAnyValue[] } }
  | { kvlistValue: { values: OtlpKeyValue[] } }
  | Record<string, never>;

/** OTLP/JSON `KeyValue`. */
export interface OtlpKeyValue {
  key: string;
  value: OtlpAnyValue;
}

/** OTLP/JSON `Span` (the fields this SDK emits). */
export interface OtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  traceState?: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: OtlpKeyValue[];
  droppedAttributesCount?: number;
  events: OtlpEvent[];
  droppedEventsCount?: number;
  links: OtlpLink[];
  droppedLinksCount?: number;
  status: { code: number; message?: string };
}

export interface OtlpEvent {
  timeUnixNano: string;
  name: string;
  attributes: OtlpKeyValue[];
  droppedAttributesCount?: number;
}

export interface OtlpLink {
  traceId: string;
  spanId: string;
  traceState?: string;
  attributes: OtlpKeyValue[];
  droppedAttributesCount?: number;
}

/** OTLP/JSON `ExportTraceServiceRequest` holding exactly one span. */
export interface OtlpTraceRequest {
  resourceSpans: [
    {
      resource: { attributes: OtlpKeyValue[]; droppedAttributesCount?: number };
      schemaUrl?: string;
      scopeSpans: [
        {
          scope: { name: string; version?: string; attributes?: OtlpKeyValue[] };
          schemaUrl?: string;
          spans: [OtlpSpan];
        },
      ];
    },
  ];
}

/** Converts an OTel `HrTime` (`[seconds, nanos]`) to integer nanoseconds. */
export function hrTimeToNanos(time: HrTime): bigint {
  return BigInt(Math.trunc(time[0])) * 1_000_000_000n + BigInt(Math.trunc(time[1]));
}

function toAnyValue(value: unknown): OtlpAnyValue {
  if (typeof value === 'string') return { stringValue: value };
  if (typeof value === 'boolean') return { boolValue: value };
  if (typeof value === 'bigint') {
    if (value >= -(2n ** 63n) && value < 2n ** 63n) return { intValue: value.toString() };
    const number = Number(value);
    return {
      doubleValue: Number.isFinite(number) ? number : number > 0 ? 'Infinity' : '-Infinity',
    };
  }
  if (typeof value === 'number') {
    if (Number.isInteger(value) && value >= -(2 ** 63) && value < 2 ** 63) {
      const integer = value.toString();
      // Preserve main's decimal spelling, except where rounding spells an out-of-range int64.
      return { intValue: BigInt(integer) >= -(2n ** 63n) ? integer : BigInt(value).toString() };
    }
    // proto3 JSON spells non-finite doubles as strings.
    if (Number.isNaN(value)) return { doubleValue: 'NaN' };
    if (!Number.isFinite(value)) return { doubleValue: value > 0 ? 'Infinity' : '-Infinity' };
    return { doubleValue: value };
  }
  if (Array.isArray(value)) return { arrayValue: { values: value.map(toAnyValue) } };
  if (value !== null && typeof value === 'object') {
    return { kvlistValue: { values: encodeKeyValues(value as Record<string, unknown>) } };
  }
  return {};
}

/** Encodes attributes as OTLP/JSON `KeyValue`s, keeping insertion order and skipping `undefined`. */
export function toKeyValues(attributes: Attributes | Record<string, unknown>): OtlpKeyValue[] {
  return encodeKeyValues(stripBinary(attributes) as Record<string, unknown>);
}

function encodeKeyValues(attributes: Record<string, unknown>): OtlpKeyValue[] {
  const result: OtlpKeyValue[] = [];
  for (const [key, value] of Object.entries(attributes)) {
    if (value === undefined) continue;
    result.push({ key, value: toAnyValue(value) });
  }
  return result;
}

function withDropped<T extends object>(target: T, key: string, count: number | undefined): T {
  if (count && count > 0) (target as Record<string, unknown>)[key] = count;
  return target;
}

function encodeEvent(event: TimedEvent): OtlpEvent {
  return withDropped(
    {
      timeUnixNano: hrTimeToNanos(event.time).toString(),
      name: event.name,
      attributes: toKeyValues(event.attributes ?? {}),
    },
    'droppedAttributesCount',
    event.droppedAttributesCount,
  );
}

function encodeLink(link: Link): OtlpLink {
  const traceState = link.context.traceState?.serialize();
  const encoded: OtlpLink = {
    traceId: link.context.traceId,
    spanId: link.context.spanId,
    ...(traceState ? { traceState } : {}),
    attributes: toKeyValues(link.attributes ?? {}),
  };
  return withDropped(encoded, 'droppedAttributesCount', link.droppedAttributesCount);
}

/** Span fields that content stripping may replace before encoding. */
export interface SpanContent {
  attributes: Attributes;
  events: readonly TimedEvent[];
  resourceAttributes?: Attributes | undefined;
  scopeAttributes?: Attributes | undefined;
  /** Instrumentation scope name: some generic keys are content only for a given scope. */
  scopeName?: string | undefined;
  links?: readonly Link[] | undefined;
  status?: NormalizedSpan['status'] | undefined;
}

/** Scope attributes can be supplied by instrumentation even though OTel JS's type omits them. */
export function getScopeAttributes(span: NormalizedSpan): Attributes | undefined {
  return (
    span.instrumentationScope as NormalizedSpan['instrumentationScope'] & {
      attributes?: Attributes;
    }
  ).attributes;
}

/**
 * Encodes one span as a complete OTLP/JSON `ExportTraceServiceRequest`, forwardable verbatim to any
 * OTLP `/v1/traces` endpoint. `content` overrides fields processed by the content privacy policy.
 */
export function spanToOtlp(span: NormalizedSpan, content: SpanContent): OtlpTraceRequest {
  const ctx = span.spanContext();
  const parentSpanId = span.parentSpanContext?.spanId;
  const traceState = ctx.traceState?.serialize();
  const status = content.status ?? span.status;
  const encoded: OtlpSpan = {
    traceId: ctx.traceId,
    spanId: ctx.spanId,
    ...(parentSpanId ? { parentSpanId } : {}),
    ...(traceState ? { traceState } : {}),
    name: span.name,
    // OTel JS SpanKind starts at INTERNAL=0; the OTLP enum reserves 0 for UNSPECIFIED.
    kind: span.kind + 1,
    startTimeUnixNano: hrTimeToNanos(span.startTime).toString(),
    endTimeUnixNano: hrTimeToNanos(span.endTime).toString(),
    attributes: toKeyValues(content.attributes),
    events: content.events.map(encodeEvent),
    links: (content.links ?? span.links).map(encodeLink),
    status: status.message ? { code: status.code, message: status.message } : { code: status.code },
  };
  withDropped(encoded, 'droppedAttributesCount', span.droppedAttributesCount);
  withDropped(encoded, 'droppedEventsCount', span.droppedEventsCount);
  withDropped(encoded, 'droppedLinksCount', span.droppedLinksCount);

  const scope: OtlpTraceRequest['resourceSpans'][0]['scopeSpans'][0]['scope'] = {
    name: span.instrumentationScope.name,
  };
  if (span.instrumentationScope.version) scope.version = span.instrumentationScope.version;
  const scopeAttributes = content.scopeAttributes ?? getScopeAttributes(span);
  if (scopeAttributes) scope.attributes = toKeyValues(scopeAttributes);
  const scopeSpans: OtlpTraceRequest['resourceSpans'][0]['scopeSpans'][0] = {
    scope,
    spans: [encoded],
  };
  if (span.instrumentationScope.schemaUrl)
    scopeSpans.schemaUrl = span.instrumentationScope.schemaUrl;

  const resourceSpans: OtlpTraceRequest['resourceSpans'][0] = {
    resource: { attributes: toKeyValues(content.resourceAttributes ?? span.resource.attributes) },
    scopeSpans: [scopeSpans],
  };
  // `Resource.schemaUrl` only exists from @opentelemetry/resources 2.1.
  const resourceSchemaUrl = (span.resource as { schemaUrl?: string }).schemaUrl;
  if (resourceSchemaUrl) resourceSpans.schemaUrl = resourceSchemaUrl;
  return { resourceSpans: [resourceSpans] };
}
