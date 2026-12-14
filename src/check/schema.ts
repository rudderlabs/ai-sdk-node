/**
 * JSON Schema (draft 2020-12) validation with one message per failed keyword, worded the same in every
 * AI SDK's checker. It implements exactly the keywords the bundled schemas use and refuses any other at
 * load time, so a schema change cannot be skipped silently. Errors are those of Python jsonschema's
 * `iter_errors`: applicators (`allOf`, `$ref`, `properties`, `patternProperties`, `items`,
 * `dependentSchemas`, `if`) report
 * their children; `anyOf`, `oneOf` and `not` are one error each. Messages never echo the captured value.
 */
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { CaptureError, readText } from './capture.js';
import { isObject, obj, parseJson, truthy, type Json, type JsonObject } from './json.js';
import { repr, sorted } from './python.js';

/** The only dialect the three SDKs' checkers implement. */
const DIALECT = 'https://json-schema.org/draft/2020-12/schema';
export const SPEC_FILE = 'ai-events-v0.4.schema.json';
export const CLIENT_FILE = 'ai-client-events-v0.2.schema.json';

const ANNOTATIONS = new Set([
  '$schema',
  '$id',
  '$defs',
  'title',
  'description',
  'examples',
  'default',
  '$comment',
  'deprecated',
]);
const SINGLE = ['additionalProperties', 'items', 'not', 'if', 'then', 'else'];
const LISTS = ['allOf', 'anyOf', 'oneOf'];
const MAPS = ['properties', 'patternProperties', 'dependentSchemas', '$defs'];
const KEYWORDS = new Set([
  ...SINGLE,
  ...LISTS,
  ...MAPS,
  '$ref',
  'type',
  'enum',
  'const',
  'required',
  'minLength',
  'maxLength',
  'minItems',
  'maxItems',
  'minimum',
  'exclusiveMinimum',
  'maximum',
  'pattern',
  'uniqueItems',
]);
const TYPES = new Set(['null', 'boolean', 'object', 'array', 'number', 'integer', 'string']);

type Path = (string | number)[];
type Schema = boolean | JsonObject;

/** A schema this validator cannot apply exactly: exit code 2. */
export class SchemaError extends Error {}

/** Path of a schema shipped with the package (its own `spec/` directory). */
export function bundled(name: string): string {
  // Self-reference resolves the package root from the sources, the build and an install alike.
  const root = dirname(createRequire(import.meta.url).resolve('@rudderstack/ai/package.json'));
  return join(root, 'spec', name);
}

/** A schema file; the checker exits 2 when it cannot read one. */
export function loadSchema(path: string): JsonObject {
  let schema: Json;
  try {
    schema = parseJson(readText(path), { constants: true });
  } catch {
    throw new CaptureError(`${path}: cannot read schema`);
  }
  if (
    !isObject(schema) ||
    typeof schema.get('$id') !== 'string' ||
    !isObject(schema.get('$defs'))
  ) {
    throw new CaptureError(`${path}: cannot read schema`);
  }
  const dialect = schema.get('$schema');
  if (schema.has('$schema') && dialect !== DIALECT && dialect !== `${DIALECT}#`) {
    throw new CaptureError(`${path}: cannot read schema`); // other drafts read differently
  }
  try {
    // an invalid schema (a bad pattern, say) fails here, not halfway through a capture
    checkSchema(schema, `${idOf(schema)}#`, true, new Map());
  } catch {
    throw new CaptureError(`${path}: cannot read schema`);
  }
  return schema;
}

/** `properties`, `properties.usage_breakdown[0].model`: where in the event the error is. */
function location(path: Path): string {
  return 'properties' + path.map((p) => (typeof p === 'number' ? `[${p}]` : `.${p}`)).join('');
}

function idOf(schema: JsonObject): string {
  const id = schema.get('$id');
  return typeof id === 'string' ? id : '';
}

function isNumber(value: Json | undefined): value is number | bigint {
  return typeof value === 'number' || typeof value === 'bigint';
}

function isType(value: Json, type: string): boolean {
  switch (type) {
    case 'null':
      return value === null;
    case 'boolean':
      return typeof value === 'boolean';
    case 'object':
      return isObject(value);
    case 'array':
      return Array.isArray(value);
    case 'string':
      return typeof value === 'string';
    case 'number':
      return isNumber(value);
    default: // integer: a float with no fraction counts too
      return typeof value === 'bigint' || Number.isInteger(value);
  }
}

/** jsonschema's equality: `1 == 1.0`, but booleans never equal numbers. */
function equal(a: Json, b: Json): boolean {
  if (typeof a === 'string' || typeof b === 'string') return a === b;
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((v, i) => equal(v, b[i] ?? null))
    );
  }
  if (isObject(a) || isObject(b)) {
    return (
      isObject(a) &&
      isObject(b) &&
      a.size === b.size &&
      [...a].every(([k, v]) => b.has(k) && equal(v, b.get(k) ?? null))
    );
  }
  if (typeof a === 'boolean' || typeof b === 'boolean') return a === b;
  // loose equality compares bigint with number exactly
  return a == b;
}

const isInteger = (v: Json | undefined) =>
  typeof v === 'bigint' || (typeof v === 'number' && Number.isInteger(v));
const strings = (v: Json | undefined): v is string[] =>
  Array.isArray(v) && v.every((t) => typeof t === 'string') && new Set(v).size === v.length;
/** What the draft 2020-12 meta-schema requires of each keyword's value (annotations included). */
const VALUE_CHECKS: Record<string, (v: Json | undefined) => boolean> = {
  $schema: (v) => typeof v === 'string',
  $id: (v) => typeof v === 'string',
  $ref: (v) => typeof v === 'string',
  title: (v) => typeof v === 'string',
  description: (v) => typeof v === 'string',
  $comment: (v) => typeof v === 'string',
  deprecated: (v) => typeof v === 'boolean',
  examples: (v) => Array.isArray(v),
  enum: (v) => Array.isArray(v),
  required: strings,
  type: (v) =>
    typeof v === 'string'
      ? TYPES.has(v)
      : strings(v) && v.length > 0 && v.every((t) => TYPES.has(t)),
  minLength: (v) => isInteger(v) && Number(v) >= 0,
  maxLength: (v) => isInteger(v) && Number(v) >= 0,
  minItems: (v) => isInteger(v) && Number(v) >= 0,
  maxItems: (v) => isInteger(v) && Number(v) >= 0,
  minimum: isNumber,
  exclusiveMinimum: isNumber,
  maximum: isNumber,
  uniqueItems: (v) => typeof v === 'boolean',
  pattern: (v) => typeof v === 'string',
};

/** Compiles a `pattern` (or `patternProperties` key) once; Python's `re.search` semantics. */
function compile(pattern: string, at: string, patterns: Map<string, RegExp>): void {
  if (patterns.has(pattern)) return;
  try {
    patterns.set(pattern, new RegExp(pattern, 'u'));
  } catch {
    throw new SchemaError(`${at}: invalid pattern`);
  }
}

/**
 * Refuses a schema that is not valid draft 2020-12 for the keywords this validator applies, or that uses
 * any other keyword; compiles its patterns into `patterns`.
 */
function checkSchema(
  schema: Json | undefined,
  at: string,
  root: boolean,
  patterns: Map<string, RegExp>,
): void {
  if (typeof schema === 'boolean') return;
  if (!isObject(schema)) throw new SchemaError(`${at}: not a schema`);
  for (const [keyword, value] of schema) {
    const here = `${at}/${keyword}`;
    if (!KEYWORDS.has(keyword) && !ANNOTATIONS.has(keyword)) {
      throw new SchemaError(`${here}: unsupported JSON Schema keyword '${keyword}'`);
    }
    if (keyword === '$id' && !root) throw new SchemaError(`${here}: nested $id is not supported`);
    const valid = VALUE_CHECKS[keyword];
    if (valid && !valid(value)) throw new SchemaError(`${here}: invalid value`);
    if (SINGLE.includes(keyword)) checkSchema(value, here, false, patterns);
    if (LISTS.includes(keyword)) {
      if (!Array.isArray(value) || !value.length)
        throw new SchemaError(`${here}: not a list of schemas`);
      value.forEach((s, i) => checkSchema(s, `${here}/${i}`, false, patterns));
    }
    if (MAPS.includes(keyword)) {
      if (!isObject(value)) throw new SchemaError(`${here}: not a map of schemas`);
      for (const [k, s] of value) {
        if (keyword === 'patternProperties') compile(k, here, patterns);
        checkSchema(s, `${here}/${k}`, false, patterns);
      }
    }
    if (keyword === 'pattern') compile(value as string, here, patterns);
  }
}

function codePoints(s: string): number {
  let n = 0;
  for (const _ of s) n++;
  return n;
}

/** The spec and browser-event schemas, validating one `$defs` entry at a time. */
export class Schemas {
  readonly #documents = new Map<string, JsonObject>();
  readonly #patterns = new Map<string, RegExp>();

  /**
   * @param paths - The file each schema `$id` was read from: a missing definition or a dangling `$ref`
   *   then reads as an unreadable schema file (exit 2) instead of a validator error.
   */
  constructor(
    readonly spec: JsonObject,
    readonly client: JsonObject,
    readonly paths: ReadonlyMap<string, string> = new Map(),
  ) {
    for (const document of [spec, client]) {
      const id = idOf(document);
      let uri;
      try {
        uri = new URL(id).href;
      } catch {
        throw new SchemaError(`schema $id ${id} is not an absolute URI`);
      }
      checkSchema(document, `${id}#`, true, this.#patterns);
      this.#documents.set(uri, document);
    }
  }

  /** Sorted, distinct messages for `instance` against `schema`'s `$defs/<name>`. */
  errors(schema: JsonObject, name: string, instance: Json): string[] {
    const found = new Set<string>();
    try {
      const target = obj(schema.get('$defs')).get(name);
      if (typeof target !== 'boolean' && !isObject(target)) {
        throw new SchemaError(`$defs/${name}: no such definition`);
      }
      const base = new URL(idOf(schema)).href;
      this.#walk(instance, target, base, [], (m) => found.add(m));
    } catch (err) {
      // a missing $defs entry or a dangling $ref in an override
      const path = this.paths.get(idOf(schema));
      if (err instanceof SchemaError && path !== undefined) {
        throw new CaptureError(`${path}: cannot read schema`);
      }
      throw err;
    }
    return sorted(found);
  }

  #resolve(ref: string, base: string): { schema: Schema; base: string } {
    let url: URL;
    let pointer: string;
    try {
      url = new URL(ref, base);
      pointer = decodeURIComponent(url.hash.slice(1));
    } catch {
      throw new SchemaError(`$ref ${ref}: unresolvable`);
    }
    url.hash = '';
    let node: Json | undefined = this.#documents.get(url.href);
    if (pointer && !pointer.startsWith('/'))
      throw new SchemaError(`$ref ${ref}: anchors are not supported`);
    for (const token of pointer.split('/').slice(1)) {
      const key = token.replaceAll('~1', '/').replaceAll('~0', '~');
      node = isObject(node) ? node.get(key) : Array.isArray(node) ? node[Number(key)] : undefined;
    }
    if (typeof node !== 'boolean' && !isObject(node))
      throw new SchemaError(`$ref ${ref}: unresolvable`);
    return { schema: node, base: url.href };
  }

  #valid(instance: Json, schema: Json, base: string): boolean {
    let valid = true;
    this.#walk(instance, schema as Schema, base, [], () => (valid = false));
    return valid;
  }

  /** `stepped`: `path` ends with the step into this schema (properties, items, additionalProperties, patternProperties). */
  #walk(
    instance: Json,
    schema: Schema,
    base: string,
    path: Path,
    emit: (m: string) => void,
    stepped = false,
  ): void {
    if (schema === true) return;
    // jsonschema reports a false schema where its parent was, without the step into it
    if (schema === false)
      return emit(`${location(stepped ? path.slice(0, -1) : path)}: not allowed`);
    const at = location(path);
    const fail = (message: string) => emit(`${at}: ${message}`);
    for (const [keyword, value] of schema) {
      switch (keyword) {
        case '$ref': {
          const target = this.#resolve(value as string, base);
          this.#walk(instance, target.schema, target.base, path, emit);
          break;
        }
        case 'type': {
          const types = (Array.isArray(value) ? value : [value]) as string[];
          if (!types.some((t) => isType(instance, t))) fail(`not of type ${types.join(' or ')}`);
          break;
        }
        case 'enum':
          if (!(value as Json[]).some((e) => equal(e, instance))) fail(`not one of ${repr(value)}`);
          break;
        case 'const':
          if (!equal(instance, value)) fail(`not ${repr(value)}`);
          break;
        case 'required':
          if (isObject(instance)) {
            for (const name of value as Json[]) {
              if (typeof name !== 'string' || !instance.has(name))
                fail(`missing required ${repr(name)}`);
            }
          }
          break;
        case 'additionalProperties':
          if (isObject(instance)) {
            const allowed = obj(schema.get('properties'));
            const patterns = [...obj(schema.get('patternProperties')).keys()];
            const extras = [...instance.keys()].filter(
              (k) => !allowed.has(k) && !patterns.some((p) => this.#patterns.get(p)?.test(k)),
            );
            if (isObject(value)) {
              for (const k of extras)
                this.#walk(instance.get(k) ?? null, value, base, [...path, k], emit, true);
            } else if (value === false) {
              for (const k of extras) fail(`unexpected ${repr(k)}`);
            }
          }
          break;
        case 'properties':
          if (isObject(instance)) {
            for (const [k, sub] of value as JsonObject) {
              if (instance.has(k))
                this.#walk(instance.get(k) ?? null, sub as Schema, base, [...path, k], emit, true);
            }
          }
          break;
        case 'patternProperties':
          if (isObject(instance)) {
            for (const [p, sub] of value as JsonObject) {
              for (const [k, v] of instance) {
                if (this.#patterns.get(p)?.test(k)) {
                  this.#walk(v, sub as Schema, base, [...path, k], emit, true);
                }
              }
            }
          }
          break;
        case 'items':
          if (Array.isArray(instance) && instance.length) {
            if (value === false) fail('fails items');
            else
              instance.forEach((v, i) =>
                this.#walk(v, value as Schema, base, [...path, i], emit, true),
              );
          }
          break;
        case 'allOf':
          for (const sub of value as Schema[]) this.#walk(instance, sub, base, path, emit);
          break;
        case 'anyOf':
          if (!(value as Json[]).some((s) => this.#valid(instance, s, base)))
            fail('matches none of anyOf');
          break;
        case 'oneOf':
          if ((value as Json[]).filter((s) => this.#valid(instance, s, base)).length !== 1) {
            fail('does not match exactly one of oneOf');
          }
          break;
        case 'not':
          if (this.#valid(instance, value, base)) fail('matches a schema it must not');
          break;
        case 'if': {
          const branch = this.#valid(instance, value, base) ? 'then' : 'else';
          if (schema.has(branch))
            this.#walk(instance, schema.get(branch) as Schema, base, path, emit);
          break;
        }
        case 'dependentSchemas':
          if (isObject(instance)) {
            for (const [k, sub] of value as JsonObject) {
              if (instance.has(k)) this.#walk(instance, sub as Schema, base, path, emit);
            }
          }
          break;
        case 'minLength':
          if (typeof instance === 'string' && codePoints(instance) < (value as number)) {
            fail(`shorter than ${repr(value)}`);
          }
          break;
        case 'maxLength':
          if (typeof instance === 'string' && codePoints(instance) > (value as number)) {
            fail(`longer than ${repr(value)}`);
          }
          break;
        case 'minItems':
          if (Array.isArray(instance) && instance.length < (value as number))
            fail('fails minItems');
          break;
        case 'maxItems':
          if (Array.isArray(instance) && instance.length > (value as number))
            fail('fails maxItems');
          break;
        case 'minimum':
          if (isNumber(instance) && instance < (value as number)) fail(`less than ${repr(value)}`);
          break;
        case 'exclusiveMinimum':
          if (isNumber(instance) && instance <= (value as number))
            fail(`less than or equal to ${repr(value)}`);
          break;
        case 'maximum':
          if (isNumber(instance) && instance > (value as number))
            fail(`greater than ${repr(value)}`);
          break;
        case 'pattern':
          if (
            typeof instance === 'string' &&
            !this.#patterns.get(value as string)?.test(instance)
          ) {
            fail(`does not match ${repr(value)}`);
          }
          break;
        case 'uniqueItems':
          if (
            truthy(value) &&
            Array.isArray(instance) &&
            instance.some((v, i) => instance.slice(0, i).some((u) => equal(u, v)))
          ) {
            fail('items not unique');
          }
          break;
        default: // annotations, and then/else (applied by if)
      }
    }
  }
}
