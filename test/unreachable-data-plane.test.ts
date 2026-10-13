import Analytics from '@rudderstack/rudder-sdk-node';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { aiInteraction, configure } from '../src/index.ts';

const WRITE_KEY = 'WRITE_KEY_SENTINEL';
const UNREACHABLE_DATA_PLANE = 'http://127.0.0.1:1';

describe('unreachable RudderStack data plane', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('does not cause an unhandled rejection or expose the write key in host logs', async () => {
    const output: string[] = [];
    for (const method of ['debug', 'warn', 'error'] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        output.push(args.map(String).join(' '));
      });
    }
    vi.stubEnv('RUDDERSTACK_AI_DEBUG', '1');
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    const analytics = new Analytics(WRITE_KEY, {
      dataPlaneUrl: UNREACHABLE_DATA_PLANE,
      flushAt: 1,
      retryCount: 0,
      axiosConfig: { timeout: 100 },
    });
    configure({ analytics });

    try {
      await expect(aiInteraction({ userId: 'user_42' }, () => 'ok')).resolves.toBe('ok');
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(unhandled).toEqual([]);
      const logs = output.join('\n');
      expect(logs).not.toContain(WRITE_KEY);
      expect(logs).not.toContain('Authorization');
      expect(logs).not.toContain('Basic');
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await analytics.flush().catch(() => undefined);
    }
  });
});
