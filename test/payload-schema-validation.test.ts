import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import Ajv2020 from 'ajv/dist/2020.js';
import { bundled, CLIENT_FILE, loadSchema, Schemas, SPEC_FILE } from '../src/check/schema.ts';
import { parseJson } from '../src/check/json.ts';

it('rejects zero sampling rates in the v0.4 payload schema', () => {
  const schema = JSON.parse(
    readFileSync(new URL('../spec/ai-events-v0.4.schema.json', import.meta.url), 'utf8'),
  );
  const validate = new Ajv2020.default().compile(schema.$defs.sample_rate);
  expect(validate(0)).toBe(false);
  expect(validate(0.5)).toBe(true);
});

const ids = { conversation_id: 'c', interaction_id: 'i' };
const usage = { model: 'm', input_tokens: 0, output_tokens: 0 };

it.each([
  {
    event: 'ai_llm_response_received',
    source: 'cost_source',
    amount: 'cost_usd',
    payload: (cost: object) => ({ ...ids, ...usage, ...cost }),
  },
  {
    event: 'ai_response_received',
    source: 'cost_source',
    amount: 'cost_usd',
    payload: (cost: object) => ({
      ...ids,
      response_status: 'success',
      usage_breakdown: [{ ...usage, total_tokens: 0, call_count: 1, ...cost }],
    }),
  },
  {
    event: 'ai_response_received',
    source: 'total_cost_source',
    amount: 'total_cost_usd',
    payload: (cost: object) => ({ ...ids, response_status: 'success', ...cost }),
  },
  {
    event: 'ai_interaction_classified',
    source: 'classifier_cost_source',
    amount: 'classifier_cost_usd',
    payload: (cost: object) => ({
      ...ids,
      intent: 'other',
      outcome: 'unclear',
      classifier: 'model',
      ...cost,
    }),
  },
])(
  'requires $amount with $source on $event in both validators',
  ({ event, source, amount, payload }) => {
    const schema = JSON.parse(readFileSync(bundled(SPEC_FILE), 'utf8'));
    const validate = new Ajv2020.default({ strictTypes: false }).compile({
      ...schema,
      $ref: `#/$defs/${event}`,
    });
    const schemas = new Schemas(loadSchema(bundled(SPEC_FILE)), loadSchema(bundled(CLIENT_FILE)));
    for (const [cost, valid] of [
      [{}, true],
      [{ [amount]: 0 }, true],
      [{ [source]: 'reported', [amount]: 0 }, true],
      [{ [source]: 'reported' }, false],
      [{ [source]: 'reported', [amount]: null }, false],
      [{ [source]: 'estimated', [amount]: 0 }, false],
    ] as const) {
      const value = payload(cost);
      expect(validate(value), JSON.stringify(validate.errors)).toBe(valid);
      const errors = schemas.errors(schemas.spec, event, parseJson(JSON.stringify(value)));
      expect(errors.length === 0, JSON.stringify(errors)).toBe(valid);
    }
  },
);

it('accepts a rendered incomplete client response in the schema and packaged checker', () => {
  const schema = JSON.parse(
    readFileSync(new URL('../spec/ai-client-events-v0.2.schema.json', import.meta.url), 'utf8'),
  );
  const response = {
    source: 'client',
    conversation_id: 'c',
    interaction_id: 'i',
    response_status: 'incomplete',
  };
  // Select the event definition while retaining local references.
  const eventValidator = new Ajv2020.default().compile({
    ...schema,
    $ref: '#/$defs/ai_response_received',
  });
  expect(eventValidator(response), JSON.stringify(eventValidator.errors)).toBe(true);
  const schemas = new Schemas(loadSchema(bundled(SPEC_FILE)), loadSchema(bundled(CLIENT_FILE)));
  expect(
    schemas.errors(schemas.client, 'ai_response_received', parseJson(JSON.stringify(response))),
  ).toEqual([]);
  expect(
    schemas.errors(schemas.spec, 'ai_response_received', parseJson(JSON.stringify(response))),
  ).toEqual([]);
  const withCostSource = { ...response, total_cost_source: 'default' };
  expect(eventValidator(withCostSource)).toBe(false);
  expect(
    schemas.errors(
      schemas.client,
      'ai_response_received',
      parseJson(JSON.stringify(withCostSource)),
    ),
  ).not.toEqual([]);
  response.response_status = 'typo';
  expect(eventValidator(response)).toBe(false);
  expect(
    schemas.errors(schemas.client, 'ai_response_received', parseJson(JSON.stringify(response))),
  ).not.toEqual([]);
});
