import { expect, it } from 'vitest';
import { startInteraction, span } from '../src/index.ts';
import { setup } from './helpers.ts';

it('manual span capture rejects pause and uses null for a bad serializer return', () => {
  const a = setup({ captureContent: true, emitSpans: true, redact: false });
  const i = startInteraction({ userId: 'u' });
  let pause: unknown;
  let calls = 0;
  i.run(() =>
    span(
      {
        name: 'lookup',
        operation: 'retrieval',
        attributes: {
          'input.value': {
            secret: 'HIDDEN_CANARY',
            toJSON() {
              calls++;
              pause = i.pause();
              return {
                get bad() {
                  throw Error('bad');
                },
              };
            },
          },
        },
      },
      () => {},
    ),
  );
  expect(calls).toBe(1);
  expect(pause).toBeUndefined();
  expect(i.paused).toBe(false);
  expect(JSON.stringify(a.events)).not.toContain('HIDDEN_CANARY');
  i.end();
});
