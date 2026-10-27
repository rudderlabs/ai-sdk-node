/**
 * The `what-changes` command: a redacted before/after diff of two captures of the same driven traffic.
 *
 * before: AI events switched off (the app as it was); after: AI events on. Prints the event table
 * (counts per capture) and, per changed event, a redacted before/after JSON pair with the differing
 * fields and values. Equal occurrences pair first, whatever their order; the rest pair in capture
 * order, an unmatched one with the other capture's first; the pair shown is the first that differs.
 * Fields that differ on every run (IDs, timestamps, durations) count by presence and type only,
 * inside lists too. IDs, user and account IDs, on_behalf_of, emails, traits and timestamps are redacted;
 * check the rest before sharing.
 */
import { tracks } from './capture.js';
import { CLIENT_COPIES, CLIENT_ONLY, SDK_NAMES } from './events.js';
import { isObject, obj, type Json, type JsonObject } from './json.js';
import { byCodePoint, dumps, sorted, typeName } from './python.js';

/** Envelope only. */
const DROP = new Set([
  'messageId',
  'timestamp',
  'originalTimestamp',
  'sentAt',
  'receivedAt',
  '_metadata',
]);
const ID_KEY = /(^|_)(id|ID)$|Id$|[a-z0-9]ID$|^on_behalf_of$|[eE]mail/;
/** identify() traits (email, name, ...) ride along in context. */
const PERSONAL = new Set(['traits']);
// Spelled out rather than \s and \w, which differ between regex engines.
const EMAIL = /[^ \t\n\r\f\v@"]+@[^ \t\n\r\f\v@"]+\.[A-Za-z0-9_]+/gu;
// start_time, end_time (ai_otel_span) and OTLP's startTimeUnixNano vary on every run too
const VARY =
  /^(interaction_id|conversation_id|parent_interaction_id|trace_id|anonymousId|anonymous_id|sessionId)$|_ms$|[Ll]atency|[Dd]uration|At$|_at$|[Tt]imestamp|(^|_)time$|Time(UnixNano)?$/;

/** Own rows for browser AI copies, legacy events with AI names, and SDK events with customer names. */
function rowKey(m: JsonObject): string {
  const name = m.get('event') as string;
  const source = obj(m.get('properties')).get('source');
  if (source === 'client' && (CLIENT_COPIES.has(name) || CLIENT_ONLY.has(name))) {
    return `${name} (browser)`;
  }
  const sdk = obj(obj(m.get('context')).get('wrapperLibrary')).get('name');
  const isSdk = typeof sdk === 'string' && SDK_NAMES.includes(sdk);
  const reserved = name.startsWith('ai_') || name.startsWith('mcp_');
  if (isSdk && !reserved) return `${name} (AI SDK)`; // a declared tool event may share a legacy event's name
  return name + (!isSdk && reserved ? ' (legacy)' : '');
}

/** VARY's timestamp part: masked in the printed examples, as IDs are. */
const TIME_KEY = /At$|_at$|[Tt]imestamp|(^|_)time$|Time(UnixNano)?$/;

function redact(value: Json, key = ''): Json {
  const scalar = value !== null && !isObject(value) && !Array.isArray(value);
  if (PERSONAL.has(key) || (scalar && (ID_KEY.test(key) || TIME_KEY.test(key)))) {
    return `<${key}>`;
  }
  if (isObject(value)) return new Map([...value].map(([k, v]) => [k, redact(v, k)]));
  if (Array.isArray(value)) return value.map((v) => redact(v, key));
  if (typeof value === 'string') return value.replace(EMAIL, '<email>');
  return value;
}

/** Envelope fields are per send; nested ones are payload and stay. */
function shown(message: JsonObject): Json {
  return redact(new Map([...message].filter(([k]) => !DROP.has(k))));
}

/** Comparable form: run-varying and redacted fields keep only their type, at any depth (lists included). */
function norm(value: Json, key = '', field = true): Json {
  if (VARY.test(key) || ID_KEY.test(key) || PERSONAL.has(key)) return typeName(value);
  if (isObject(value)) return new Map([...value].map(([k, v]) => [k, norm(v, k)]));
  if (Array.isArray(value)) {
    const items = value.map((v) => norm(v, key, false));
    // Only the argument_keys field's own list: lists nested in it keep their order.
    if (key !== 'argument_keys' || !field) return items;
    // argument_keys is unordered (known limit argument_keys_unordered): compare it as a set
    return items
      .map((item) => [dumps(item), item] as const)
      .sort(([a], [b]) => byCodePoint(a, b))
      .map(([, item]) => item);
  }
  return redact(value, key);
}

function fields(
  message: JsonObject,
  prefix = '',
  out = new Map<string, string>(),
): Map<string, string> {
  for (const [k, v] of message) {
    // envelope only: a payload's own messageId or timestamp is compared by type
    if (!prefix && DROP.has(k)) continue;
    const path = prefix + k.replaceAll('\\', '\\\\').replaceAll('.', '\\.'); // a literal dot is not nesting
    if (isObject(v) && v.size && !PERSONAL.has(k)) fields(v, `${path}.`, out);
    else out.set(path, dumps(norm(v, k)));
  }
  return out;
}

/** Python's `dict ==` of two field maps: same keys, equal values, any order. */
function sameFields(x: Map<string, string>, y: Map<string, string>): boolean {
  return x.size === y.size && [...x].every(([k, v]) => y.get(k) === v);
}

function diff(fb: Map<string, string>, fa: Map<string, string>): string[] {
  const only = (a: Map<string, string>, b: Map<string, string>) =>
    sorted([...a.keys()].filter((k) => !b.has(k)));
  return [
    ...only(fa, fb).map((k) => `+ ${k}`),
    ...only(fb, fa).map((k) => `- ${k}`),
    ...sorted([...fb.keys()].filter((k) => fa.has(k) && fb.get(k) !== fa.get(k))).map(
      (k) => `~ ${k} (${fb.get(k) ?? ''} -> ${fa.get(k) ?? ''})`,
    ),
  ];
}

/** OTLP attributes hold identities as key/value pairs (user.id) the name-based redaction misses. */
function withoutOtlp(m: JsonObject): JsonObject {
  const props = m.get('properties');
  if (!isObject(props) || !props.has('otlp')) return m;
  return new Map(m).set('properties', new Map([...props].filter(([k]) => k !== 'otlp')));
}

function group(messages: JsonObject[]): Map<string, JsonObject[]> {
  const out = new Map<string, JsonObject[]>();
  for (const m of tracks(messages).map(withoutOtlp)) {
    const k = rowKey(m);
    const row = out.get(k);
    if (row) row.push(m);
    else out.set(k, [m]);
  }
  return out;
}

/** Prints the event table and the changed events' redacted pairs; always returns 0. */
export function whatChanges(
  before: JsonObject[],
  after: JsonObject[],
  print: (line: string) => void,
): number {
  const byB = group(before);
  const byA = group(after);
  print('| Event | Status | Before | After |\n|---|---|---|---|');
  const changed: [string, string[], JsonObject, JsonObject][] = [];
  for (const name of sorted(new Set([...byB.keys(), ...byA.keys()]))) {
    const b = byB.get(name) ?? [];
    const a = byA.get(name) ?? [];
    let status;
    if (!b.length) status = 'new';
    else if (!a.length) status = 'removed';
    else {
      // Compare every occurrence in capture order; a change in a later turn counts too.
      const lines: string[] = [];
      const [firstB, firstA] = [b[0], a[0]];
      // equal occurrences pair first, whatever their order (concurrent jobs finish in any order);
      // the rest pair in capture order, and unmatched ones with the other side's first occurrence
      const restB = [...b];
      const restA: JsonObject[] = [];
      for (const m of a) {
        const twin = restB.findIndex((o) => sameFields(fields(o), fields(m)));
        if (twin < 0) restA.push(m);
        else restB.splice(twin, 1);
      }
      const pairs: [JsonObject, JsonObject][] =
        firstB && firstA
          ? [
              ...restB.flatMap((mb, i): [JsonObject, JsonObject][] => {
                const ma = restA[i];
                return ma ? [[mb, ma]] : [];
              }),
              ...restA.slice(restB.length).map((ma): [JsonObject, JsonObject] => [firstB, ma]),
              ...restB.slice(restA.length).map((mb): [JsonObject, JsonObject] => [mb, firstA]),
            ]
          : [];
      let example: [JsonObject, JsonObject] | undefined =
        firstB && firstA ? [firstB, firstA] : undefined;
      for (const pair of pairs) {
        const d = diff(fields(pair[0]), fields(pair[1]));
        if (d.length && !lines.length) example = pair; // show the first pair that actually differs
        lines.push(...d.filter((line) => !lines.includes(line)));
      }
      status = lines.length || b.length !== a.length ? 'changed' : 'unchanged';
      if (status === 'changed' && example) changed.push([name, lines, ...example]);
    }
    print(`| \`${name}\` | ${status} | ${b.length} | ${a.length} |`);
  }
  for (const [name, lines, mb, ma] of changed) {
    print(`\n#### \`${name}\`\n\nDiffering fields: ${lines.join(', ') || 'count only'}\n`);
    print('Before:\n```json\n' + dumps(shown(mb), 2) + '\n```');
    print('After:\n```json\n' + dumps(shown(ma), 2) + '\n```');
  }
  return 0;
}
