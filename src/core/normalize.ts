const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

const DATA_URI = /^data:([a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+)?(;[^,]*)?,/i;
const PAYLOAD_KEYS = new Set(['data', 'bytes', 'base64', 'b64_json']);
const MEDIA_KEYS = new Set(['mime_type', 'mimeType', 'media_type', 'mediaType', 'source_type']);
const MEDIA_TYPES = new Set([
  'image',
  'audio',
  'video',
  'document',
  'file',
  'media',
  'blob',
  'image-data',
  'file-data',
  'input_audio',
  'input_image',
  'input_file',
]);

/** Native byte buffers and the serialized `{ type: 'Buffer', data: [...] }` shape. */
function isBytes(v: unknown): boolean {
  if (v instanceof ArrayBuffer || ArrayBuffer.isView(v)) return true;
  if (!isObject(v)) return false;
  const byte = (n: unknown): boolean =>
    Number.isInteger(n) && (n as number) >= 0 && (n as number) <= 255;
  return v.type === 'Buffer' && Array.isArray(v.data) && v.data.every(byte);
}

/**
 * Removes inline binary from any value: byte arrays are deleted (from their object or array), a
 * `data:` URI string becomes `data:<media type>`, and an object that looks like media (a
 * `mime_type`, `mimeType`, `media_type`, `mediaType` or `source_type` key, or a media
 * `type`) loses its `data`, `bytes`, `base64` and `b64_json` keys.
 */
function stripNormal(value: unknown): unknown {
  if (typeof value === 'string') {
    const uri = DATA_URI.exec(value);
    return uri ? `data:${uri[1] ?? ''}` : value;
  }
  if (Array.isArray(value)) return value.filter((v) => !isBytes(v)).map(stripNormal);
  if (isObject(value)) {
    const media =
      Object.keys(value).some((k) => MEDIA_KEYS.has(k)) ||
      (typeof value.type === 'string' && MEDIA_TYPES.has(value.type));
    return Object.fromEntries(
      Object.entries(value)
        .filter(([k, v]) => !isBytes(v) && !(media && PAYLOAD_KEYS.has(k)))
        .map(([k, v]) => [k, stripNormal(v)]),
    );
  }
  return value;
}

const MAX_DEPTH = 64;

/**
 * A plain JSON-safe copy of caller data: a value that refers back to an object on its own path
 * (a cycle) or sits deeper than 64 levels is left out (its key or array element is dropped);
 * `bigint` becomes a string, a `Date` its ISO string; functions, symbols and `undefined` are left
 * out of objects and become null placeholders in arrays. Byte views stay as they are, for {@link stripBinary} to remove.
 */
export function plain(value: unknown, path: object[] = [], preserveBigint = false): unknown {
  switch (typeof value) {
    case 'bigint':
      return preserveBigint ? value : String(value);
    case 'function':
    case 'symbol':
    case 'undefined':
      return undefined;
    case 'object':
      break;
    default:
      return value;
  }
  if (value === null || ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return value;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (path.length >= MAX_DEPTH || path.includes(value)) return undefined;
  path.push(value);
  try {
    if (Array.isArray(value) || value instanceof Set)
      return Array.from(value).flatMap((v) => {
        const p = plain(v, path, preserveBigint);
        if (p !== undefined) return [p];
        // JSON array positions survive unsupported leaves; only cycles/depth edges disappear.
        return ['undefined', 'function', 'symbol'].includes(typeof v) ? [null] : [];
      });
    const entries =
      value instanceof Map
        ? [...value.entries()].flatMap(([k, v]) =>
            ['string', 'number', 'boolean', 'bigint'].includes(typeof k) ? [[String(k), v]] : [],
          )
        : Object.entries(value);
    return Object.fromEntries(
      entries.flatMap(([k, v]) => {
        const p = plain(v, path, preserveBigint);
        return p === undefined ? [] : [[k, p]];
      }),
    );
  } finally {
    path.pop();
  }
}

/** Safe shared container policy; byte leaves and cyclic edges are omitted. */
export function stripBinary(value: unknown): unknown {
  const normal = plain(value, [], true);
  return isBytes(normal) ? undefined : stripNormal(normal);
}
