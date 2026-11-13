/** OTel-independent input accepted by the shared span and OTLP builders. */
export type SpanAttributes = Record<string, unknown>;
export type SpanTime = [number, number];
export interface NormalizedContext {
  traceId: string;
  spanId: string;
  traceFlags: number;
  traceState?: { serialize(): string } | undefined;
}
export interface NormalizedEvent {
  name: string;
  time: SpanTime;
  attributes?: SpanAttributes | undefined;
  droppedAttributesCount?: number | undefined;
}
export interface NormalizedLink {
  context: NormalizedContext;
  attributes?: SpanAttributes | undefined;
  droppedAttributesCount?: number | undefined;
}
export interface NormalizedStatus {
  code: number;
  message?: string | undefined;
}
export interface NormalizedSpan {
  name: string;
  kind: number;
  spanContext(): NormalizedContext;
  parentSpanContext?: NormalizedContext | undefined;
  startTime: SpanTime;
  endTime: SpanTime;
  attributes: SpanAttributes;
  events: readonly NormalizedEvent[];
  links: readonly NormalizedLink[];
  status: NormalizedStatus;
  resource: { attributes: SpanAttributes; schemaUrl?: string | undefined };
  instrumentationScope: {
    name: string;
    version?: string | undefined;
    schemaUrl?: string | undefined;
    attributes?: SpanAttributes | undefined;
  };
  droppedAttributesCount?: number | undefined;
  droppedEventsCount?: number | undefined;
  droppedLinksCount?: number | undefined;
}
