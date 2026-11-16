import { describe, expect, it } from 'vitest';
import { aiInteraction, aiTask, startInteraction } from '../src/index.ts';
import { recordClaudeResult, trackMessages, trackedQuery } from '../src/claude-agent-sdk/index.ts';
import { RudderStackAdkPlugin } from '../src/google-adk/index.ts';
import { RudderStackExporter } from '../src/mastra/index.ts';
import { trackedRun, trackedRunStreamed } from '../src/openai-agents/index.ts';
import { setup } from './helpers.ts';

/* eslint-disable @typescript-eslint/no-explicit-any -- invalid options on purpose */

// An unknown key, and a non-boolean nested spans flag.
const INVALID: any[] = [{ answer: true }, { spans: { messages: 'yes' } }];
// The policy's own TypeError, not one from the placeholder objects below.
const CAPTURE_ERROR = /^captureContent/;
const never = () => {
  throw new Error('must not run');
};
// Adapters see no app objects before they validate; a placeholder is enough.
const placeholder: any = {};

describe.each(INVALID.map((v) => [JSON.stringify(v), v] as const))(
  'invalid captureContent %s throws TypeError at the call site, before tracking',
  (_, captureContent) => {
    it('startInteraction', () => {
      const analytics = setup();
      expect(() => startInteraction({ userId: 'u', captureContent })).toThrow(CAPTURE_ERROR);
      expect(analytics.events).toHaveLength(0);
    });

    it('aiInteraction', async () => {
      const analytics = setup();
      await expect(aiInteraction({ userId: 'u', captureContent }, never)).rejects.toThrow(
        CAPTURE_ERROR,
      );
      expect(analytics.events).toHaveLength(0);
    });

    it('aiTask', async () => {
      const analytics = setup();
      await expect(aiTask('digest', { captureContent }, never)).rejects.toThrow(CAPTURE_ERROR);
      expect(analytics.events).toHaveLength(0);
    });

    it('Claude Agent SDK', () => {
      setup();
      expect(() => trackedQuery({ prompt: 'hi' }, { captureContent })).toThrow(CAPTURE_ERROR);
      expect(() => trackMessages(placeholder, { captureContent })).toThrow(CAPTURE_ERROR);
      expect(() => recordClaudeResult(placeholder, { captureContent } as any)).toThrow(
        CAPTURE_ERROR,
      );
    });

    it('OpenAI Agents SDK', async () => {
      setup();
      await expect(
        trackedRun(placeholder, placeholder, 'hi', {}, { captureContent }),
      ).rejects.toThrow(CAPTURE_ERROR);
      await expect(
        trackedRunStreamed(placeholder, placeholder, 'hi', {}, { captureContent }),
      ).rejects.toThrow(CAPTURE_ERROR);
    });

    it('Mastra and Google ADK', () => {
      setup();
      expect(() => new RudderStackExporter({ captureContent })).toThrow(CAPTURE_ERROR);
      expect(() => new RudderStackAdkPlugin({ captureContent })).toThrow(CAPTURE_ERROR);
    });
  },
);

describe('a non-object captureContent keeps Boolean() at every entry point', () => {
  it('startInteraction and aiTask coerce instead of throwing', async () => {
    setup();
    expect(startInteraction({ userId: 'u', captureContent: 'false' as any }).captureContent).toBe(
      true,
    );
    await aiTask('digest', { captureContent: 0 as any }, (i) => {
      expect(i.captureContent).toBe(false);
    });
  });
});
