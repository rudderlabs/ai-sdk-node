// Strict structural check of an OTLP/JSON ExportTraceServiceRequest, following the OTLP/JSON
// encoding rules (https://opentelemetry.io/docs/specs/otlp/#json-protobuf-encoding): hex ids,
// lowerCamelCase field names, int64 as decimal strings, enums as integers, one-of AnyValue.
// Unknown fields are reported so typos never pass. The real-collector round trip is in
// `collector.ts`.

type Json = Record<string, unknown>;

const HEX32 = /^[0-9a-f]{32}$/;
const HEX16 = /^[0-9a-f]{16}$/;
const UINT64 = /^\d+$/;
const INT64 = /^-?\d+$/;

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function checkKeys(obj: Json, allowed: string[], path: string, errors: string[]): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) errors.push(`${path}: unknown field "${key}"`);
  }
}

function checkCount(obj: Json, key: string, path: string, errors: string[]): void {
  if (key in obj && !(Number.isInteger(obj[key]) && (obj[key] as number) >= 0)) {
    errors.push(`${path}.${key}: must be a non-negative integer`);
  }
}

function checkAnyValue(value: unknown, path: string, errors: string[]): void {
  if (!isObject(value)) return void errors.push(`${path}: AnyValue must be an object`);
  const keys = Object.keys(value);
  if (keys.length === 0) return; // empty AnyValue (null array element)
  if (keys.length !== 1) return void errors.push(`${path}: AnyValue must set exactly one field`);
  const [kind] = keys as [string];
  const v = value[kind];
  switch (kind) {
    case 'stringValue':
      if (typeof v !== 'string') errors.push(`${path}.stringValue: must be a string`);
      break;
    case 'boolValue':
      if (typeof v !== 'boolean') errors.push(`${path}.boolValue: must be a boolean`);
      break;
    case 'intValue':
      if (!(typeof v === 'string' && INT64.test(v)) && !Number.isInteger(v)) {
        errors.push(`${path}.intValue: must be an int64`);
      }
      break;
    case 'doubleValue':
      if (typeof v !== 'number' && !['NaN', 'Infinity', '-Infinity'].includes(String(v))) {
        errors.push(`${path}.doubleValue: must be a number`);
      }
      break;
    case 'bytesValue':
      if (typeof v !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(v)) {
        errors.push(`${path}.bytesValue: must be base64`);
      }
      break;
    case 'arrayValue':
      if (!isObject(v) || !Array.isArray(v.values)) {
        errors.push(`${path}.arrayValue: must be {values: []}`);
      } else {
        v.values.forEach((item, i) =>
          checkAnyValue(item, `${path}.arrayValue.values[${i}]`, errors),
        );
      }
      break;
    case 'kvlistValue':
      if (!isObject(v) || !Array.isArray(v.values)) {
        errors.push(`${path}.kvlistValue: must be {values: []}`);
      } else {
        checkKeyValues(v.values, `${path}.kvlistValue.values`, errors);
      }
      break;
    default:
      errors.push(`${path}: unknown AnyValue field "${kind}"`);
  }
}

function checkKeyValues(list: unknown, path: string, errors: string[]): void {
  if (!Array.isArray(list)) return void errors.push(`${path}: must be an array`);
  list.forEach((kv, i) => {
    const p = `${path}[${i}]`;
    if (!isObject(kv)) return void errors.push(`${p}: must be an object`);
    checkKeys(kv, ['key', 'value'], p, errors);
    if (typeof kv.key !== 'string' || kv.key === '')
      errors.push(`${p}.key: must be a non-empty string`);
    checkAnyValue(kv.value, `${p}.value`, errors);
  });
}

function checkSpan(span: unknown, path: string, errors: string[]): void {
  if (!isObject(span)) return void errors.push(`${path}: must be an object`);
  checkKeys(
    span,
    [
      'traceId',
      'spanId',
      'parentSpanId',
      'traceState',
      'flags',
      'name',
      'kind',
      'startTimeUnixNano',
      'endTimeUnixNano',
      'attributes',
      'droppedAttributesCount',
      'events',
      'droppedEventsCount',
      'links',
      'droppedLinksCount',
      'status',
    ],
    path,
    errors,
  );
  if (!HEX32.test(String(span.traceId))) errors.push(`${path}.traceId: must be 32 lowercase hex`);
  if (!HEX16.test(String(span.spanId))) errors.push(`${path}.spanId: must be 16 lowercase hex`);
  if ('parentSpanId' in span && !HEX16.test(String(span.parentSpanId))) {
    errors.push(`${path}.parentSpanId: must be 16 lowercase hex`);
  }
  if (typeof span.name !== 'string' || span.name === '') errors.push(`${path}.name: required`);
  if (!Number.isInteger(span.kind) || (span.kind as number) < 0 || (span.kind as number) > 5) {
    errors.push(`${path}.kind: must be a SpanKind enum integer 0..5`);
  }
  for (const key of ['startTimeUnixNano', 'endTimeUnixNano']) {
    if (typeof span[key] !== 'string' || !UINT64.test(span[key])) {
      errors.push(`${path}.${key}: must be a uint64 decimal string`);
    }
  }
  const start = String(span.startTimeUnixNano);
  const end = String(span.endTimeUnixNano);
  if (UINT64.test(start) && UINT64.test(end) && BigInt(end) < BigInt(start)) {
    errors.push(`${path}: endTimeUnixNano before startTimeUnixNano`);
  }
  ['droppedAttributesCount', 'droppedEventsCount', 'droppedLinksCount'].forEach((k) =>
    checkCount(span, k, path, errors),
  );
  if ('attributes' in span) checkKeyValues(span.attributes, `${path}.attributes`, errors);
  if ('events' in span) {
    if (!Array.isArray(span.events)) errors.push(`${path}.events: must be an array`);
    else
      span.events.forEach((event, i) => {
        const p = `${path}.events[${i}]`;
        if (!isObject(event)) return void errors.push(`${p}: must be an object`);
        checkKeys(
          event,
          ['timeUnixNano', 'name', 'attributes', 'droppedAttributesCount'],
          p,
          errors,
        );
        if (typeof event.timeUnixNano !== 'string' || !UINT64.test(event.timeUnixNano)) {
          errors.push(`${p}.timeUnixNano: must be a uint64 decimal string`);
        }
        if (typeof event.name !== 'string') errors.push(`${p}.name: must be a string`);
        if ('attributes' in event) checkKeyValues(event.attributes, `${p}.attributes`, errors);
        checkCount(event, 'droppedAttributesCount', p, errors);
      });
  }
  if ('links' in span) {
    if (!Array.isArray(span.links)) errors.push(`${path}.links: must be an array`);
    else
      span.links.forEach((link, i) => {
        const p = `${path}.links[${i}]`;
        if (!isObject(link)) return void errors.push(`${p}: must be an object`);
        checkKeys(
          link,
          ['traceId', 'spanId', 'traceState', 'attributes', 'droppedAttributesCount', 'flags'],
          p,
          errors,
        );
        if (!HEX32.test(String(link.traceId)))
          errors.push(`${p}.traceId: must be 32 lowercase hex`);
        if (!HEX16.test(String(link.spanId))) errors.push(`${p}.spanId: must be 16 lowercase hex`);
        if ('attributes' in link) checkKeyValues(link.attributes, `${p}.attributes`, errors);
      });
  }
  if ('status' in span) {
    const status = span.status;
    if (!isObject(status)) errors.push(`${path}.status: must be an object`);
    else {
      checkKeys(status, ['code', 'message'], `${path}.status`, errors);
      if ('code' in status && ![0, 1, 2].includes(status.code as number)) {
        errors.push(`${path}.status.code: must be 0, 1 or 2`);
      }
      if ('message' in status && typeof status.message !== 'string') {
        errors.push(`${path}.status.message: must be a string`);
      }
    }
  }
}

/** Returns every OTLP/JSON encoding problem in `payload` (empty when valid). */
export function otlpErrors(payload: unknown): string[] {
  const errors: string[] = [];
  if (!isObject(payload)) return ['payload must be an object'];
  checkKeys(payload, ['resourceSpans'], '$', errors);
  if (!Array.isArray(payload.resourceSpans))
    return [...errors, '$.resourceSpans: must be an array'];
  payload.resourceSpans.forEach((rs, i) => {
    const p = `$.resourceSpans[${i}]`;
    if (!isObject(rs)) return void errors.push(`${p}: must be an object`);
    checkKeys(rs, ['resource', 'scopeSpans', 'schemaUrl'], p, errors);
    if (isObject(rs.resource)) {
      checkKeys(rs.resource, ['attributes', 'droppedAttributesCount'], `${p}.resource`, errors);
      if ('attributes' in rs.resource) {
        checkKeyValues(rs.resource.attributes, `${p}.resource.attributes`, errors);
      }
    } else errors.push(`${p}.resource: must be an object`);
    if (!Array.isArray(rs.scopeSpans)) return void errors.push(`${p}.scopeSpans: must be an array`);
    rs.scopeSpans.forEach((ss, j) => {
      const sp = `${p}.scopeSpans[${j}]`;
      if (!isObject(ss)) return void errors.push(`${sp}: must be an object`);
      checkKeys(ss, ['scope', 'spans', 'schemaUrl'], sp, errors);
      if (isObject(ss.scope)) {
        checkKeys(
          ss.scope,
          ['name', 'version', 'attributes', 'droppedAttributesCount'],
          `${sp}.scope`,
          errors,
        );
      } else errors.push(`${sp}.scope: must be an object`);
      if (!Array.isArray(ss.spans)) return void errors.push(`${sp}.spans: must be an array`);
      ss.spans.forEach((span, k) => checkSpan(span, `${sp}.spans[${k}]`, errors));
    });
  });
  return errors;
}
