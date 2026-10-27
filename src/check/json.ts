/**
 * JSON values as Python's `json.loads` reads them, so the checker prints what the Python one prints:
 * integers stay exact (`bigint`), every other number is a float (`number`), and objects are `Map`s,
 * which keep key order (plain objects move integer-like keys first). A repeated key keeps its first
 * position and its last value.
 * @internal
 */
export type Json = null | boolean | string | bigint | number | Json[] | JsonObject;
/** @internal */
export type JsonObject = Map<string, Json>;

/** Python's limit on integer digits (`sys.int_info.default_max_str_digits`): longer ones fail to parse. */
const MAX_INT_DIGITS = 4300;
const NUMBER = /-?(?:0|[1-9]\d*)(\.\d+)?([eE][-+]?\d+)?/y;
const ESCAPES: Record<string, string> = {
  '"': '"',
  '\\': '\\',
  '/': '/',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
};

/** @internal */
export function isObject(value: Json | undefined): value is JsonObject {
  return value instanceof Map;
}

/** The value if it is a JSON object, else an empty one: malformed fields read as absent. */
export function obj(value: Json | undefined): JsonObject {
  return value instanceof Map ? value : new Map<string, Json>();
}

/** Python truthiness: `None`, `False`, `0`, `0.0`, `""`, `[]` and `{}` are false. */
export function truthy(value: Json | undefined): boolean {
  if (value instanceof Map) return value.size > 0;
  if (Array.isArray(value)) return value.length > 0;
  return Boolean(value);
}

/**
 * Parses one JSON text like Python's `json.loads`: whitespace is only space, tab, CR and LF, raw
 * control characters in strings are refused, and `NaN`/`Infinity` only with `constants`.
 * @throws SyntaxError on anything Python would refuse.
 * @internal
 */
export function parseJson(text: string, { constants = false } = {}): Json {
  let i = 0;
  function fail(): never {
    throw new SyntaxError(`invalid JSON at ${i}`);
  }
  const space = () => {
    while (text[i] === ' ' || text[i] === '\t' || text[i] === '\n' || text[i] === '\r') i++;
  };
  const literal = (word: string, value: Json): Json => {
    if (!text.startsWith(word, i)) fail();
    i += word.length;
    return value;
  };
  const hex4 = (): number => {
    const digits = text.slice(i, i + 4);
    if (!/^[0-9a-fA-F]{4}$/.test(digits)) fail();
    i += 4;
    return parseInt(digits, 16);
  };
  const string = (): string => {
    i++; // opening quote
    let out = '';
    for (;;) {
      const c = text[i];
      if (c === undefined || c < ' ') fail();
      i++;
      if (c === '"') return out;
      if (c !== '\\') {
        out += c;
        continue;
      }
      const e = text[i++];
      if (e === 'u') out += String.fromCharCode(hex4());
      else out += (e === undefined ? undefined : ESCAPES[e]) ?? fail();
    }
  };
  const number = (): Json => {
    NUMBER.lastIndex = i;
    const m = NUMBER.exec(text) ?? fail();
    const source = m[0];
    i += source.length;
    if (m[1] !== undefined || m[2] !== undefined) return Number(source);
    if (source.replace('-', '').length > MAX_INT_DIGITS) fail();
    return BigInt(source);
  };
  const value = (): Json => {
    space();
    const c = text[i];
    if (c === '{') {
      i++;
      const out: JsonObject = new Map();
      space();
      if (text[i] === '}') {
        i++;
        return out;
      }
      for (;;) {
        space();
        if (text[i] !== '"') fail();
        const key = string();
        space();
        if (text[i++] !== ':') fail();
        out.set(key, value());
        space();
        const next = text[i++];
        if (next === '}') return out;
        if (next !== ',') fail();
      }
    }
    if (c === '[') {
      i++;
      const out: Json[] = [];
      space();
      if (text[i] === ']') {
        i++;
        return out;
      }
      for (;;) {
        out.push(value());
        space();
        const next = text[i++];
        if (next === ']') return out;
        if (next !== ',') fail();
      }
    }
    if (c === '"') return string();
    if (c === 't') return literal('true', true);
    if (c === 'f') return literal('false', false);
    if (c === 'n') return literal('null', null);
    if (constants && c === 'N') return literal('NaN', NaN);
    if (constants && c === 'I') return literal('Infinity', Infinity);
    if (constants && text.startsWith('-Infinity', i)) return literal('-Infinity', -Infinity);
    return number();
  };
  const result = value();
  space();
  if (i !== text.length) fail();
  return result;
}
