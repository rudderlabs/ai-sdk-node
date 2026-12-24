import { createHash, createHmac, randomBytes } from 'node:crypto';
import { types } from 'node:util';

const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

const DATA_URI = /^data:([a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+)?(;[^,]*)?,/i;
const uriPreview = (match: RegExpExecArray): string => `data:${match[1] ?? ''}`;

export function dataUriRestriction(
  value: unknown,
): { preview: string; payload: string } | undefined {
  if (typeof value !== 'string') return undefined;
  const match = DATA_URI.exec(value);
  return match ? { preview: uriPreview(match), payload: value.slice(match[0].length) } : undefined;
}
const PAYLOAD_KEYS = new Set(['data', 'bytes', 'base64', 'b64_json']);
const MEDIA_KEYS = new Set(['mime_type', 'mimeType', 'media_type', 'mediaType', 'source_type']);
const MEDIA_MARKERS = ['type', ...MEDIA_KEYS];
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
const hasMediaType = (type: unknown): boolean => typeof type === 'string' && MEDIA_TYPES.has(type);

const isByte = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 255;

/** Native byte buffers and the serialized `{ type: 'Buffer', data: [...] }` shape. */
function isBytes(v: unknown): boolean {
  if (v instanceof ArrayBuffer || ArrayBuffer.isView(v)) return true;
  if (!isObject(v)) return false;
  return v.type === 'Buffer' && Array.isArray(v.data) && v.data.every(isByte);
}

/**
 * Removes inline binary from any value: byte arrays are deleted (from their object or array), a
 * `data:` URI string becomes `data:<media type>`, and an object that looks like media (a
 * `mime_type`, `mimeType`, `media_type`, `mediaType` or `source_type` key, or a media
 * `type`) loses its `data`, `bytes`, `base64` and `b64_json` keys.
 */
function stripNormal(
  value: unknown,
  shared?: Map<object, unknown>,
  origins?: WeakMap<object, object>,
): unknown {
  if (typeof value === 'string') {
    const uri = DATA_URI.exec(value);
    return uri ? uriPreview(uri) : value;
  }
  if (!Array.isArray(value) && !isObject(value)) return value;
  // With a cache, each distinct container is stripped once and its output reused at every place.
  const known = shared?.get(value);
  if (known !== undefined) return known;
  const media = !Array.isArray(value) && isMedia(value);
  const out = Array.isArray(value)
    ? value.filter((v) => !isBytes(v)).map((v) => stripNormal(v, shared, origins))
    : Object.fromEntries(
        Object.entries(value)
          .filter(([k, v]) => !isBytes(v) && !(media && PAYLOAD_KEYS.has(k)))
          .map(([k, v]) => [k, stripNormal(v, shared, origins)]),
      );
  shared?.set(value, out);
  if (origins) origins.set(out, origins.get(value) ?? value);
  return out;
}

/** An object whose keys mark it as media, as {@link stripNormal} reads them. */
const isMedia = (value: Record<string, unknown>, kind: unknown = value.type): boolean =>
  hasMediaMarker(Object.keys(value), kind);

export function hasMediaMarker(keys: Iterable<string>, kind: unknown): boolean {
  if (hasMediaType(kind)) return true;
  for (const key of keys) if (MEDIA_KEYS.has(key)) return true;
  return false;
}

const stripMarkedPayload = (
  keys: Iterable<string>,
  kind: unknown,
  kept: Array<[string, unknown]>,
): Array<[string, unknown]> =>
  kind === 'Buffer' || hasMediaMarker(keys, kind)
    ? kept.filter(([key]) => !PAYLOAD_KEYS.has(key))
    : kept;

export function stripReportedPayload(
  seed: unknown,
  entries: Array<[string, unknown]>,
  knownMedia = false,
): Array<[string, unknown]> {
  if (!isObject(seed)) return entries;
  const type = seed.type;
  let strip = knownMedia || isBytes(seed) || hasMediaType(type);
  if (!strip)
    for (const key of MEDIA_KEYS)
      if ((strip = Object.prototype.propertyIsEnumerable.call(seed, key))) break;
  return strip ? entries.filter(([key]) => !PAYLOAD_KEYS.has(key)) : entries;
}

export const droppedReportedPayload = (value: unknown): boolean =>
  value === undefined || isBytes(value);

interface PayloadRestriction {
  value: unknown;
  buffer?: WeakRef<object>;
  marker?: true;
}

const MAX_FINGERPRINTED_BYTES = 64;
const MAX_BYTE_WINDOWS = 8192;
const BYTE_WINDOW = 3;
const typedArrayFields = Object.getOwnPropertyDescriptors(
  Object.getPrototypeOf(Uint8Array.prototype),
);
const dataViewFields = Object.getOwnPropertyDescriptors(DataView.prototype);
const bufferLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength');
let byteKey: Buffer | undefined;
const byteHash = (bytes: Uint8Array): bigint =>
  createHmac('sha256', (byteKey ??= randomBytes(32)))
    .update(bytes)
    .digest()
    .readBigUInt64LE();

export class PayloadRestrictions {
  readonly #positions = new WeakMap<
    object,
    { length?: number; earlierLength?: number; fields: Map<string, PayloadRestriction> }
  >();
  readonly #strings = new Map<number, Set<string>>();
  readonly #payloadContainers = new WeakSet<object>();
  readonly #scannedPayloads = new WeakSet<object>();
  readonly #byteWindows = new Set<bigint>();
  readonly #shortPayloads = new Set<bigint>();
  #byteWindowCount = 0;
  #unverifiedBytes = false;

  recordNativeBytes(value: ArrayBuffer | ArrayBufferView, budget: Budget): void {
    if (this.#unverifiedBytes || this.#scannedPayloads.has(value)) return;
    this.#scannedPayloads.add(value);
    try {
      const view = ArrayBuffer.isView(value);
      const fields = types.isDataView(value) ? dataViewFields : typedArrayFields;
      const length: unknown = (view ? fields.byteLength : bufferLength)?.get?.call(value);
      if (typeof length !== 'number' || length > MAX_FINGERPRINTED_BYTES) {
        this.#unverifiedBytes = true;
        return;
      }
      const buffer: unknown = view ? fields.buffer?.get?.call(value) : value;
      const offset: unknown = view ? fields.byteOffset?.get?.call(value) : 0;
      if (!types.isArrayBuffer(buffer) || typeof offset !== 'number') {
        this.#unverifiedBytes = true;
        return;
      }
      this.#recordByteWindows(new Uint8Array(buffer, offset, length), budget);
    } catch {
      this.#unverifiedBytes = true;
    }
  }

  record(
    owner: object,
    captured: object,
    read: (key: string | number) => unknown,
    budget: Budget,
  ): void {
    const array = Array.isArray(captured);
    const buffer = isBytes(captured);
    const media = isObject(captured) && (isMedia(captured) || buffer);
    const position = this.#positions.get(owner);
    const fields = position?.fields;
    if (array && position?.length !== undefined && position.length !== captured.length) {
      position.earlierLength ??= position.length;
      position.length = captured.length;
    }
    let hasPayload = false;
    for (const [key, value] of Object.entries(captured)) {
      const prior = fields?.get(key);
      if (prior?.marker) {
        prior.value = typeof value === 'string' ? value : undefined;
        continue;
      }
      const byteValue = isBytes(value);
      const mediaPayload = media && PAYLOAD_KEYS.has(key);
      const uri = mediaPayload ? undefined : dataUriRestriction(value);
      const dropped = mediaPayload || byteValue;
      hasPayload ||= mediaPayload;
      const empty = !byteValue && isObject(value) && Object.keys(value).length === 0;
      const original =
        mediaPayload || prior?.buffer || (byteValue && isObject(value)) || empty
          ? read(array ? Number(key) : key)
          : undefined;
      const blob =
        empty &&
        isObject(original) &&
        !types.isProxy(original) &&
        Object.getPrototypeOf(original) === Blob.prototype;
      if (prior?.buffer && !dropped && isObject(original) && prior.buffer.deref() === original) {
        fields?.delete(key);
        continue;
      }
      if (!dropped && !uri && !blob && !prior) continue;
      const positions = this.#fields(owner, array ? captured.length : undefined);
      const preview =
        !dropped && (!prior || prior.value !== undefined)
          ? (uri?.preview ?? (blob ? {} : undefined))
          : undefined;
      positions.set(key, {
        value: preview,
        ...(byteValue &&
          isObject(value) &&
          isObject(original) && { buffer: new WeakRef(original) }),
      });
      if (mediaPayload) {
        if (original !== null && typeof original === 'object')
          this.#payloadContainers.add(original);
        this.#recordPayload(value, budget, original);
      } else if (uri?.payload) {
        this.#recordString(uri.payload);
      }
    }
    if (hasPayload && isObject(captured))
      for (const key of MEDIA_MARKERS) {
        const marker = captured[key];
        if (typeof marker === 'string')
          this.#fields(owner).set(key, { value: marker, marker: true });
      }
  }

  #recordPayload(value: unknown, budget: Budget, original?: unknown): void {
    if (typeof value === 'string') {
      this.#recordString(value);
      const uri = dataUriRestriction(value);
      if (uri?.payload) this.#recordString(uri.payload);
    } else if (
      value !== null &&
      typeof value === 'object' &&
      !ArrayBuffer.isView(value) &&
      !types.isArrayBuffer(value) &&
      !this.#scannedPayloads.has(value)
    ) {
      this.#scannedPayloads.add(value);
      if (Array.isArray(value) && value.length && value.every(isByte)) {
        if (
          value.length > MAX_FINGERPRINTED_BYTES ||
          (Array.isArray(original) && (types.isProxy(original) || original.length !== value.length))
        )
          this.#unverifiedBytes = true;
        else this.#recordByteWindows(Uint8Array.from(value), budget);
      } else {
        for (const child of Object.values(value)) this.#recordPayload(child, budget);
      }
    }
  }

  #recordByteWindows(bytes: Uint8Array, budget: Budget): void {
    if (this.#unverifiedBytes || !bytes.length) return;
    const cost = bytes.length * BYTE_WINDOW;
    if (this.#byteWindowCount + cost > MAX_BYTE_WINDOWS || budget.left < cost) {
      this.#unverifiedBytes = true;
      return;
    }
    this.#byteWindowCount += cost;
    budget.left -= cost;
    if (bytes.length < BYTE_WINDOW) this.#shortPayloads.add(byteHash(bytes));
    for (let start = 0; start < bytes.length; start++)
      for (let end = start + 1; end <= Math.min(start + BYTE_WINDOW, bytes.length); end++)
        this.#byteWindows.add(byteHash(bytes.subarray(start, end)));
  }

  restrictByteCopies(
    value: unknown,
    snapshot: unknown,
    budget: Budget,
    descend: boolean,
    earlierReport = false,
  ): unknown {
    if (!this.#unverifiedBytes && !this.#byteWindows.size) return value;
    if (Array.isArray(value)) {
      const prior = Array.isArray(snapshot) ? snapshot : undefined;
      const kept = this.#restrictRuns(value, prior, budget, earlierReport);
      if (kept !== value) return kept;
    }
    if (!descend || value === null || typeof value !== 'object') return value;
    if (isBytes(value)) return snapshot === undefined ? undefined : value;
    const entries: Array<[string, unknown]> = [];
    let changed = false;
    for (const [key, child] of Object.entries(value)) {
      if (budget.left <= 0) return undefined;
      budget.left--;
      const prior =
        snapshot !== null && typeof snapshot === 'object' && Object.hasOwn(snapshot, key)
          ? (snapshot as Record<string, unknown>)[key]
          : undefined;
      const kept = this.restrictByteCopies(child, prior, budget, true, earlierReport);
      changed ||= kept !== child;
      if (kept !== undefined) entries.push([key, kept]);
    }
    if (!changed) return value;
    if (!entries.length) return undefined;
    return Array.isArray(value) ? entries.map(([, child]) => child) : Object.fromEntries(entries);
  }

  #restrictRuns(
    value: unknown[],
    snapshot: unknown[] | undefined,
    budget: Budget,
    earlierReport: boolean,
  ): unknown[] | undefined {
    const cautious =
      earlierReport || snapshot !== undefined || value.some((item) => typeof item !== 'number');
    for (let start = 0; start < value.length;) {
      if (!budget.take()) return undefined;
      if (!isByte(value[start])) {
        start++;
        continue;
      }
      let end = start;
      let unchanged = true;
      do {
        unchanged &&= Object.is(snapshot?.[end], value[end]);
        end++;
        if (!budget.take()) return undefined;
      } while (end < value.length && isByte(value[end]));
      if (!unchanged && this.#matchesRun(value, start, end, budget, cautious)) {
        if (!snapshot) return undefined;
        let matched = 0;
        for (const item of value) {
          if (matched === snapshot.length) break;
          if (!budget.take()) return undefined;
          if (Object.is(item, snapshot[matched])) matched++;
        }
        return matched === snapshot.length ? snapshot : undefined;
      }
      start = end;
    }
    return value;
  }

  #matchesRun(
    value: unknown[],
    start: number,
    end: number,
    budget: Budget,
    cautious: boolean,
  ): boolean {
    if (this.#unverifiedBytes) return true;
    const length = end - start;
    const bytes = new Uint8Array(BYTE_WINDOW);
    const short = cautious ? this.#byteWindows : this.#shortPayloads;
    for (let index = start; index < end; index++) {
      if (!budget.take()) return true;
      const window = Math.min(BYTE_WINDOW, end - index);
      for (let offset = 0; offset < window; offset++)
        bytes[offset] = value[index + offset] as number;
      if (
        (window === BYTE_WINDOW || window === length) &&
        this.#byteWindows.has(byteHash(bytes.subarray(0, window)))
      )
        return true;
      if (!short.size) continue;
      for (let size = 1; size < BYTE_WINDOW && size <= window; size++) {
        if (short.has(byteHash(bytes.subarray(0, size)))) return true;
      }
    }
    return false;
  }

  #recordString(value: string): void {
    let hashes = this.#strings.get(value.length);
    if (!hashes) this.#strings.set(value.length, (hashes = new Set()));
    hashes.add(payloadHash(value));
  }

  #fields(owner: object, length?: number): Map<string, PayloadRestriction> {
    let position = this.#positions.get(owner);
    if (!position) {
      position = { fields: new Map(), ...(length !== undefined && { length }) };
      this.#positions.set(owner, position);
    }
    return position.fields;
  }

  earlierArrayLength(owner: object): number | undefined {
    return this.#positions.get(owner)?.earlierLength;
  }

  restrict(
    value: unknown,
    parent: object | undefined,
    key: string,
    unchanged: () => boolean,
  ): PayloadRestriction | undefined {
    const prior = parent && this.#positions.get(parent);
    if (
      prior?.fields.has(key) &&
      value !== undefined &&
      (prior.length === undefined || (Array.isArray(parent) && parent.length === prior.length))
    )
      return prior.fields.get(key);
    if (value !== null && typeof value === 'object' && this.#payloadContainers.has(value))
      return { value: undefined };
    if (typeof value === 'string') {
      const hashes = this.#strings.get(value.length);
      if (hashes && !unchanged() && hashes.has(payloadHash(value))) return { value: undefined };
    }
    return undefined;
  }
}

const payloadHash = (value: string): string =>
  createHash('sha256').update(value, 'utf16le').digest('hex');

/** A media or `Buffer`-typed object the budget cut: its marker may be among the values left out, so its payload goes too. */
export const cutMedia = (
  original: object,
  kept: Array<[string, unknown]>,
  // How the walk reads `type` (once, with its getter-error handling); a throwing getter is no marker.
  readType: () => unknown = () => (original as { type?: unknown }).type,
): Array<[string, unknown]> => {
  let kind: unknown;
  try {
    kind = readType();
  } catch {
    kind = undefined;
  }
  return stripMarkedPayload(Object.keys(original), kind, kept);
};

export const MAX_DEPTH = 64;

const appRoots = new WeakMap<object, Map<string, object>>();
const OMIT = Symbol('app-value-omitted');

/** An already read app entry keeps its supplying root when nested inside an SDK map. */
export function appMapEntry(map: object, key: string, value: unknown): Record<string, unknown> {
  const out = Object.fromEntries([[key, value]]);
  appRoots.set(out, new Map([[key, appRoots.get(map)?.get(key) ?? map]]));
  return out;
}

/** Sets an SDK value on a copied app map, so recovery no longer ties the key to the app's map. */
export function setSdkEntry(map: Record<string, unknown>, key: string, value: unknown): void {
  map[key] = value;
  const roots = appRoots.get(map);
  if (roots?.has(key)) {
    const own = new Map(roots);
    own.delete(key);
    appRoots.set(map, own);
  }
}

// Filter keys before reading values, retaining each key's original level-1 map.
export function filterAppMap(
  map: Record<string, unknown>,
  keep: (key: string) => boolean,
): Record<string, unknown> {
  const entries: Array<[string, unknown]> = [];
  for (const key of Object.keys(map).filter(keep))
    try {
      entries.push([key, map[key]]);
    } catch (error) {
      // Removing a serializer's dependency can turn masked output into raw fields.
      if (key === 'toJSON' || types.isProxy(map) || hasJsonSerializer(map)) throw error;
    }
  const out = Object.fromEntries(entries);
  appRoots.set(out, new Map(entries.map(([key]) => [key, appRoots.get(map)?.get(key) ?? map])));
  return out;
}

// Merged keys must retain their supplying root for first-edge cycle detection.
export function mergeAppMaps(
  ...maps: Array<Record<string, unknown> | undefined>
): Record<string, unknown> {
  const entries: Array<[string, unknown]> = [];
  const roots = new Map<string, object>();
  for (const map of maps) {
    if (!map) continue;
    for (const key of Object.keys(map)) {
      let value: unknown;
      try {
        value = map[key];
      } catch (error) {
        // A getter that throws leaves out only its key, still masking an earlier map's value.
        if (key === 'toJSON' || types.isProxy(map) || hasJsonSerializer(map)) throw error;
      }
      entries.push([key, value]);
      roots.set(key, appRoots.get(map)?.get(key) ?? map);
    }
  }
  const out = Object.fromEntries(entries);
  appRoots.set(out, roots);
  return out;
}

function hasJsonSerializer(value: object): boolean {
  for (
    let owner: object | null = value;
    owner;
    owner = Object.getPrototypeOf(owner) as object | null
  ) {
    const descriptor = Object.getOwnPropertyDescriptor(owner, 'toJSON');
    if (descriptor) return 'get' in descriptor || typeof descriptor.value === 'function';
  }
  return false;
}

/** A copied accessor still runs lazily, but on the app's original object, as on a value left uncopied. */
function receiverBound(descriptor: PropertyDescriptor, original: object): PropertyDescriptor {
  return {
    ...descriptor,
    configurable: true,
    ...(descriptor.get && { get: () => descriptor.get?.call(original) as unknown }),
  };
}

// Keep JSON's leaf encoding, accessor reads and serializer calls outside the cycle/depth walk.
export function appValues<T>(value: T): T {
  // Reuse unchanged subtrees at the same depth, charging the values their first walk counted, so
  // the bound counts every place. A deeper occurrence still needs its own depth check; accessor
  // values, like serializer output, stay deferred to JSON.
  const unchanged = new Map<object, number>(); // count * 128 + depth
  // Values the walk may still reach, as content capture counts them: a shared graph stops here.
  let left = MAX_NODES;
  const walk = (v: unknown, path: object[], root = false): unknown => {
    if (v === null || typeof v !== 'object') return v;
    if (!root) {
      const known = unchanged.get(v);
      if (known !== undefined && known % 128 === path.length && known >> 7 <= left) {
        left -= known >> 7;
        return v;
      }
    }
    // Proxies may supply toJSON through their get trap rather than a property descriptor.
    if (types.isProxy(v)) return v;
    // A plain object or array without toJSON needs none of the checks below.
    const proto: unknown = Object.getPrototypeOf(v);
    if ((proto !== Object.prototype && proto !== Array.prototype) || 'toJSON' in v) {
      if ((JSON as typeof JSON & { isRawJSON?: (value: unknown) => boolean }).isRawJSON?.(v))
        return v;
      if (
        types.isDate(v) ||
        types.isMap(v) ||
        types.isSet(v) ||
        types.isBoxedPrimitive(v) ||
        types.isAnyArrayBuffer(v) ||
        types.isArrayBufferView(v)
      )
        return v;
      // Callable or accessor toJSON properties are left for JSON.stringify to read once.
      if (hasJsonSerializer(v)) return v;
    }
    if (path.length >= MAX_DEPTH || path.includes(v)) return OMIT;
    const before = left;
    const depth = path.length;
    path.push(v);
    try {
      if (Array.isArray(v)) {
        // Copied only from the first element that changes; accessor elements hold their place.
        let out: unknown[] | undefined;
        let accessors: Map<number, PropertyDescriptor> | undefined;
        const copied = (n: number): unknown[] =>
          Array.from({ length: n }, (_, i): unknown => (accessors?.has(i) ? undefined : v[i]));
        const length = v.length;
        for (let i = 0; i < length; i++) {
          if (left <= 0) {
            out ??= copied(i);
            break;
          }
          left--;
          const descriptor = Object.getOwnPropertyDescriptor(v, i);
          if (descriptor && !('value' in descriptor)) {
            // Before the first change an element keeps its index in the copy.
            (accessors ??= new Map()).set(out ? out.length : i, descriptor);
            out?.push(undefined);
            continue;
          }
          const original: unknown = v[i];
          const kept = walk(original, path);
          if (!out && !Object.is(kept, original)) out = copied(i);
          if (out && kept !== OMIT) out.push(kept);
        }
        if (!out) {
          unchanged.set(v, (before - left) * 128 + depth);
          return v;
        }
        for (const [i, descriptor] of accessors ?? [])
          Object.defineProperty(out, i, receiverBound(descriptor, v));
        return out;
      }
      // Copied only from the first key that changes; accessor keys hold their place.
      const keys = Object.keys(v);
      let entries: Array<[string, unknown]> | undefined;
      let accessors: Map<string, PropertyDescriptor> | undefined;
      const copied = (n: number): Array<[string, unknown]> =>
        keys
          .slice(0, n)
          .map((key) => [
            key,
            accessors?.has(key) ? undefined : (v as Record<string, unknown>)[key],
          ]);
      for (const [i, key] of keys.entries()) {
        if (left <= 0) {
          entries ??= copied(i);
          break;
        }
        left--;
        const descriptor = Object.getOwnPropertyDescriptor(v, key);
        if (descriptor && !('value' in descriptor)) {
          (accessors ??= new Map()).set(key, descriptor);
          entries?.push([key, undefined]);
          continue;
        }
        const source = root ? appRoots.get(v)?.get(key) : undefined;
        const original = (v as Record<string, unknown>)[key];
        const kept = walk(original, source ? [source] : path);
        if (!entries && !Object.is(kept, original)) entries = copied(i);
        if (entries && kept !== OMIT) entries.push([key, kept]);
      }
      // JSON writes a box with a plain prototype as its primitive, so its fields are never copied out.
      if (entries && types.isBoxedPrimitive(v)) return v;
      // Keep sharing, getters and live app mutations until the client serializes legal values.
      // Only ancestors of an omitted edge need a copy; callers copy before mutating a map.
      if (!entries) {
        if (!root) unchanged.set(v, (before - left) * 128 + depth);
        return v;
      }
      const out = Object.fromEntries(entries);
      const roots = appRoots.get(v);
      if (roots) appRoots.set(out, roots);
      for (const [key, descriptor] of accessors ?? [])
        Object.defineProperty(out, key, receiverBound(descriptor, v));
      return out;
    } finally {
      path.pop();
    }
  };
  return walk(value, [], true) as T;
}
/** An object JSON writes by its own keys: not a Proxy, an instance or a value with a serializer. */
const plainObject = (v: unknown): v is Record<string, unknown> => {
  if (v === null || typeof v !== 'object' || types.isProxy(v)) return false;
  // JSON writes these by their kind, whatever their prototype.
  if (Array.isArray(v) || types.isBoxedPrimitive(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return (
    (proto === Object.prototype || proto === null) &&
    !hasJsonSerializer(v) &&
    !(JSON as typeof JSON & { isRawJSON?: (value: unknown) => boolean }).isRawJSON?.(v)
  );
};

/** A shallow own copy; failed getters may be omitted only without an app serializer. */
export function ownCopy<T extends object>(map: T): T {
  try {
    const out = { ...map };
    const roots = appRoots.get(map);
    if (roots) appRoots.set(out, roots);
    else if (types.isProxy(map) || hasJsonSerializer(map))
      appRoots.set(out, new Map(Object.keys(out).map((key) => [key, map])));
    return out;
  } catch (error) {
    if (types.isProxy(map) || hasJsonSerializer(map)) throw error;
    const entries: Array<[string, unknown]> = [];
    for (const key of Object.keys(map))
      try {
        entries.push([key, (map as Record<string, unknown>)[key]]);
      } catch (error) {
        if (key === 'toJSON') throw error; // its raw fields never go out
      }
    const out = Object.fromEntries(entries) as T;
    const roots = appRoots.get(map);
    if (roots) appRoots.set(out, roots);
    return out;
  }
}

/**
 * A copy of a plain object without the values JSON cannot write (a `BigInt`, a throwing `toJSON` or
 * getter): the nearest object key holding one is left out, as in Python. Getter values were never
 * walked, so this copies at most MAX_NODES values and cuts cycles and depth as `appValues` does; past
 * that, a value is kept whole or left out by its own JSON form. Undefined for anything but a plain
 * object, so an app serializer is never bypassed. For the failure path only.
 */
export function encodableEntries(map: unknown): Record<string, unknown> | undefined {
  let left = MAX_NODES;
  const path: object[] = [];
  const copy = (m: Record<string, unknown>): Record<string, unknown> => {
    path.push(m);
    const entries: Array<[string, unknown]> = [];
    for (const key of Object.keys(m)) {
      try {
        // Shallow copies can erase inherited serializers; their raw fields stay masked.
        const source = appRoots.get(m)?.get(key);
        if (source && (types.isProxy(source) || hasJsonSerializer(source))) continue;
        const value = m[key];
        if (left-- > 0 && plainObject(value)) {
          // One level more than appValues: action_details sits a level below its properties.
          if (path.length <= MAX_DEPTH && !path.includes(value)) entries.push([key, copy(value)]);
          continue;
        }
        // Under its key, so a toJSON(key) gets the argument it gets in the message.
        JSON.stringify({ [key]: value });
        entries.push([key, value]);
      } catch {
        // left out
      }
    }
    path.pop();
    return Object.fromEntries(entries);
  };
  return plainObject(map) ? copy(map) : undefined;
}

/** Values one captured value keeps, counted depth first at each place: a shared object counts each time. */
export const MAX_NODES = 100_000;

/** What one captured value may still keep: the root counts itself, then each value a walk reaches. */
export class Budget {
  left: number;
  constructor(total = MAX_NODES) {
    this.left = total - 1;
  }
  /** Whether a value was refused: the budget cut something. */
  cut = false;
  /** Counts one more value; false once spent, so the walk stops and leaves the rest out. */
  take(): boolean {
    if (this.left <= 0) {
      this.cut = true;
      return false;
    }
    this.left--;
    return true;
  }
}

/**
 * A plain JSON-safe copy of caller data: a value that refers back to an object on its own path
 * (a cycle) or sits deeper than 64 levels is left out (its key or array element is dropped);
 * `bigint` becomes a string, a `Date` its ISO string; functions, symbols and `undefined` are left
 * out of objects and become null placeholders in arrays. Values past the {@link MAX_NODES} budget
 * are left out, with no placeholder. Byte views stay as they are, for {@link stripBinary} to remove.
 */
export function plain(
  value: unknown,
  path: object[] = [],
  preserveBigint = false,
  budget = new Budget(),
  origins?: WeakMap<object, object>,
): unknown {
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
    if (Array.isArray(value) || value instanceof Set) {
      const out: unknown[] = [];
      const add = (v: unknown): void => {
        const p = plain(v, path, preserveBigint, budget, origins);
        if (p !== undefined) out.push(p);
        // JSON array positions survive unsupported leaves; only cycles/depth edges disappear.
        else if (['undefined', 'function', 'symbol'].includes(typeof v)) out.push(null);
      };
      // Read lazily: the budget is checked before each value is requested.
      if (Array.isArray(value)) {
        const length = value.length;
        for (let i = 0; i < length; i++) {
          if (!budget.take()) break;
          add(value[i]);
        }
      } else
        for (const v of value) {
          if (!budget.take()) break;
          add(v);
        }
      origins?.set(out, value);
      return out;
    }
    const out: Array<[string, unknown]> = [];
    const visit = (k: string, read: () => unknown): void => {
      const p = plain(read(), path, preserveBigint, budget, origins);
      if (p !== undefined) out.push([k, p]);
    };
    let kept = out;
    if (value instanceof Map) {
      for (const [k, v] of value) {
        if (!budget.take()) break;
        if (!['string', 'number', 'boolean', 'bigint'].includes(typeof k)) continue;
        visit(String(k), () => v);
      }
    } else {
      for (const k of Object.keys(value)) {
        if (!budget.take()) {
          kept = cutMedia(value, out);
          break;
        }
        visit(k, () => (value as Record<string, unknown>)[k]);
      }
    }
    const normalized = Object.fromEntries(kept);
    origins?.set(normalized, value);
    return normalized;
  } finally {
    path.pop();
  }
}

/** Safe shared container policy; byte leaves and cyclic edges are omitted. */
export function stripBinary(
  value: unknown,
  budget = new Budget(),
  path: object[] = [],
  origins?: WeakMap<object, object>,
): unknown {
  const normal = plain(value, path, true, budget, origins);
  return isBytes(normal) ? undefined : stripNormal(normal, undefined, origins);
}

/**
 * One entry of a bag as {@link stripBinary} of the whole bag has it, copied unbudgeted: `present` is
 * false when the whole-bag copy leaves the entry out (a function, undefined, native bytes).
 */
export function stripEntry(value: unknown, bag: object): { present: boolean; value?: unknown } {
  const normal = plain(value, [bag], true, new Budget(Infinity));
  if (normal === undefined || isBytes(normal)) return { present: false };
  return { present: true, value: stripNormal(normal) };
}

/** {@link stripBinary} of an already captured value, each distinct container stripped once (see `shared`). */
export function stripShared(value: unknown, shared: Map<object, unknown>): unknown {
  return isBytes(value) ? undefined : stripNormal(value, shared);
}

/** {@link stripBinary} of each entry on its own, so each has its own budget; undefined entries go. */
export function stripEach<R>(record: R): R {
  if (record === null || typeof record !== 'object') return record;
  // A media marker on the record itself still removes its payload keys, as for the whole.
  const media = isMedia(record as Record<string, unknown>);
  return Object.fromEntries(
    Object.entries(record).flatMap(([k, v]): Array<[string, unknown]> => {
      if (media && PAYLOAD_KEYS.has(k)) return [];
      const stripped = stripBinary(v, new Budget(), [record]); // as a level of the whole
      return stripped === undefined ? [] : [[k, stripped]];
    }),
  ) as R;
}
