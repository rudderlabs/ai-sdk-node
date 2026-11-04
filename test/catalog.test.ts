import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { parse } from 'yaml';

interface CatalogRef {
  property: string;
  required?: boolean;
  properties?: CatalogRef[];
}

interface Property {
  id?: string;
  name?: string;
  type?: string;
  description?: string;
  types?: string[];
  item_type?: string;
  item_types?: string[];
  config?: { enum?: unknown[] };
  properties?: CatalogRef[];
}

interface CatalogDocument {
  spec: {
    properties?: (Property & { id: string; name: string })[];
    types?: (Property & { id: string })[];
    events?: { id: string; name: string }[];
    rules?: { event: string; properties: CatalogRef[] }[];
  };
}

interface Schema {
  $ref?: string;
  $defs?: Record<string, Schema>;
  allOf?: Schema[];
  required?: string[];
  properties?: Record<string, Schema>;
  items?: Schema;
  type?: string | string[];
  enum?: unknown[];
  const?: unknown;
  [key: string]: unknown;
}

interface Shape {
  types: string[];
  enum: string[] | null;
}

const sortedUnique = (values: string[]): string[] => [...new Set(values)].sort();

// Shared catalog properties describe the union across events. Event-specific
// restrictions stay in the schemas because property refs cannot override enums.
function addShape(previous: Shape | undefined, schema: Schema): Shape {
  const values = schema.enum ?? ('const' in schema ? [schema.const] : undefined);
  const enumeration = values?.map((value) => JSON.stringify(value)) ?? null;
  let types: string[];
  if (typeof schema.type === 'string') {
    types = [schema.type];
  } else if (Array.isArray(schema.type)) {
    types = schema.type;
  } else if (values === undefined) {
    types = ['string', 'number', 'integer', 'boolean', 'null', 'array', 'object'];
  } else {
    types = values.map((value) => {
      if (value === null) return 'null';
      if (typeof value === 'string') return 'string';
      if (typeof value === 'boolean') return 'boolean';
      return 'number';
    });
  }
  return {
    types: sortedUnique([...(previous?.types ?? []), ...types]),
    enum:
      enumeration === null || previous?.enum === null
        ? null
        : sortedUnique([...(previous?.enum ?? []), ...enumeration]),
  };
}

it('matches every SDK schema property, nested attachment, required flag, type and enum to the catalog', () => {
  const specDir = join(import.meta.dirname, '..', 'spec');
  const catalogDir = join(specDir, 'rudderstack-catalog');
  const files = readdirSync(catalogDir).filter((name) => name.endsWith('.yaml'));
  expect(files).toHaveLength(4);

  const props = new Map<string, Property & { name: string }>();
  const custom = new Map<string, Property>();
  const events = new Map<string, string>();
  const rules = new Map<string, CatalogRef[]>();
  for (const file of files) {
    const doc = parse(readFileSync(join(catalogDir, file), 'utf8')) as CatalogDocument;
    for (const p of doc.spec.properties ?? []) {
      expect(props.has(p.id), `duplicate property ID ${p.id}`).toBe(false);
      expect(
        [...props.values()].some((existing) => existing.name === p.name),
        `duplicate wire name ${p.name}`,
      ).toBe(false);
      props.set(p.id, p);
    }
    for (const p of doc.spec.types ?? []) custom.set(p.id, p);
    for (const event of doc.spec.events ?? []) events.set(event.id, event.name);
    for (const rule of doc.spec.rules ?? []) {
      const id = rule.event.replace(/^#event:/, '');
      expect(rules.has(id), `duplicate event rule ${id}`).toBe(false);
      rules.set(id, rule.properties);
    }
  }

  function expandType(type: string | undefined): Property {
    if (type?.startsWith('#custom-type:')) {
      const p = custom.get(type.slice('#custom-type:'.length));
      expect(p, `unresolved custom type ${type}`).toBeDefined();
      return p!;
    }
    return type === undefined ? {} : { type };
  }

  function property(ref: CatalogRef): Property & { name: string } {
    const p = props.get(ref.property.replace(/^#property:/, ''));
    expect(p, `unresolved property ref ${ref.property}`).toBeDefined();
    return p!;
  }

  function checkRefs(refs: CatalogRef[]): void {
    const seen = new Set<string>();
    for (const ref of refs) {
      const p = property(ref);
      expect(seen.has(p.name), `duplicate property ref ${ref.property}`).toBe(false);
      seen.add(p.name);
      checkRefs(ref.properties ?? []);
    }
  }
  for (const [id, refs] of rules) {
    expect(events.get(id), `unresolved event ${id}`).toBeTruthy();
    checkRefs(refs);
  }
  for (const p of custom.values()) checkRefs(p.properties ?? []);

  const want = new Map<string, Shape>();
  const wantItems = new Map<string, Shape>();
  const wantRequired = new Map<string, boolean>();
  const actualRequired = new Map<string, boolean>();
  for (const file of ['ai-events-v0.4.schema.json', 'ai-client-events-v0.2.schema.json']) {
    const doc = JSON.parse(readFileSync(join(specDir, file), 'utf8')) as Schema;
    function resolve(schema: Schema): Schema {
      const out: Schema = {};
      function merge(part: Schema): void {
        for (const [key, value] of Object.entries(part)) {
          if (key === 'properties') {
            out.properties = { ...out.properties, ...(value as Record<string, Schema>) };
          } else if (key === 'required') {
            out.required = sortedUnique([...(out.required ?? []), ...(value as string[])]);
          } else {
            out[key] = value;
          }
        }
      }
      if (schema.$ref !== undefined) {
        expect(schema.$ref.startsWith('#/'), `unsupported schema ref ${schema.$ref}`).toBe(true);
        let target = doc;
        for (const key of schema.$ref.slice(2).split('/')) {
          target = target[key.replace(/~1/g, '/').replace(/~0/g, '~')] as Schema;
          expect(target, `unresolved schema ref ${schema.$ref}`).toBeDefined();
        }
        merge(resolve(target));
      }
      for (const part of schema.allOf ?? []) merge(resolve(part));
      merge(schema);
      return out;
    }

    function walk(schema: Schema, refs: CatalogRef[], location: string): void {
      schema = resolve(schema);
      const attached = new Map(refs.map((ref) => [property(ref).name, ref]));
      for (const [name, ref] of attached) {
        const key = `${location}.${name}`;
        const isRequired = (schema.required ?? []).includes(name);
        wantRequired.set(key, (wantRequired.get(key) ?? true) && isRequired);
        actualRequired.set(key, ref.required ?? false);
      }
      for (const [name, raw] of Object.entries(schema.properties ?? {})) {
        const ref = attached.get(name);
        expect.soft(ref, `${location}.${name} missing catalog attachment`).toBeDefined();
        if (ref === undefined) continue;
        const field = resolve(raw);
        want.set(name, addShape(want.get(name), field));
        const p = property(ref);
        let nested = expandType(p.type).properties ?? [];
        if (ref.properties?.length) nested = ref.properties;
        if (field.items !== undefined) {
          const item = resolve(field.items);
          wantItems.set(name, addShape(wantItems.get(name), item));
          if (nested.length === 0) nested = expandType(p.item_type).properties ?? [];
          walk(item, nested, `${location}.${name}[]`);
        } else {
          walk(field, nested, `${location}.${name}`);
        }
      }
    }

    for (const [name, raw] of Object.entries(doc.$defs!)) {
      if (
        !(name.startsWith('ai_') || name.startsWith('mcp_') || name === 'declared_tool_event') ||
        name === 'mcp_fields' ||
        name === 'mcp_error_type'
      ) {
        continue;
      }
      const refs = rules.get(name);
      expect.soft(refs, `${file}: missing event rule ${name}`).toBeDefined();
      if (refs !== undefined) walk(raw, refs, name);
    }
  }

  // One catalog attachment serves both schemas, so require only their intersection.
  for (const [location, expected] of wantRequired) {
    expect.soft(actualRequired.get(location), `${location} required mismatch`).toBe(expected);
  }

  function compare(location: string, expected: Shape, p: Property): void {
    const base = expandType(p.type);
    const type = p.types?.length ? p.types : (base.type ?? '');
    const config = base.config && Object.keys(base.config).length > 0 ? base.config : p.config;
    const schema: Schema = { type };
    if (config?.enum !== undefined) schema.enum = config.enum;
    expect.soft(addShape(undefined, schema), `${location} type/enum mismatch`).toEqual(expected);
  }
  for (const p of props.values()) {
    const shape = want.get(p.name);
    if (shape !== undefined) compare(p.name, shape, p);
    const itemShape = wantItems.get(p.name);
    if (itemShape !== undefined) {
      const item: Property = {};
      if (p.item_type !== undefined) item.type = p.item_type;
      if (p.item_types !== undefined) item.types = p.item_types;
      compare(`${p.name}[]`, itemShape, item);
    }
  }
});

it('uses the MCP contract wording in the catalog and schema', () => {
  const specDir = join(import.meta.dirname, '..', 'spec');
  const catalog = parse(
    readFileSync(join(specDir, 'rudderstack-catalog/properties.yaml'), 'utf8'),
  ) as CatalogDocument;
  const schema = JSON.parse(
    readFileSync(join(specDir, 'ai-events-v0.4.schema.json'), 'utf8'),
  ) as Schema;
  const descriptions = {
    account_id:
      'Customer, workspace or tenant the work is for. MCP servers set it per call when the tool picks the workspace.',
    retry_count:
      'Earlier calls with the same tool and arguments in the same session or interaction. Counts repeats, not failures; absent when the call has neither.',
  };
  for (const [name, description] of Object.entries(descriptions)) {
    expect(catalog.spec.properties?.find((property) => property.name === name)?.description).toBe(
      description,
    );
    const fields = schema.$defs?.[name === 'account_id' ? 'mcp_fields' : 'mcp_tool_called'];
    expect(fields?.properties?.[name]?.description).toBe(description);
  }
  expect(schema.$defs?.id_fields?.properties?.account_id?.description).toBe(
    descriptions.account_id,
  );
});
