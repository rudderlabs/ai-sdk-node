import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import Ajv2020 from 'ajv/dist/2020.js';

it('rejects zero sampling rates in the v0.4 payload schema', () => {
  const schema = JSON.parse(
    readFileSync(new URL('../spec/ai-events-v0.4.schema.json', import.meta.url), 'utf8'),
  );
  const validate = new Ajv2020.default().compile(schema.$defs.sample_rate);
  expect(validate(0)).toBe(false);
  expect(validate(0.5)).toBe(true);
});
