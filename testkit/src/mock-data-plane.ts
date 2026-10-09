// A local stand-in for a RudderStack data plane. It accepts the batches the real
// `@rudderstack/rudder-sdk-node` client sends (POST /v1/batch, gzip or plain JSON).

import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gunzipSync } from 'node:zlib';
import type { TrackedEvent } from './schema.ts';

export interface MockDataPlane {
  /** Data plane URL to give the RudderStack client. */
  readonly url: string;
  /** Every message received, in order. */
  readonly events: TrackedEvent[];
  /** Write keys seen in Basic auth headers. */
  readonly writeKeys: Set<string>;
  /** Resolves once `predicate(events)` holds; rejects after `timeoutMs`. */
  waitFor(
    predicate: (events: TrackedEvent[]) => boolean,
    timeoutMs?: number,
  ): Promise<TrackedEvent[]>;
  close(): Promise<void>;
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const raw = Buffer.concat(chunks);
  return req.headers['content-encoding'] === 'gzip' ? gunzipSync(raw) : raw;
}

/** Starts the mock data plane on 127.0.0.1 (a random port unless `port` is given). */
export async function startMockDataPlane({ port }: { port?: number } = {}): Promise<MockDataPlane> {
  const events: TrackedEvent[] = [];
  const writeKeys = new Set<string>();
  const waiters = new Set<() => void>();
  const server = createServer((req, res) => {
    void (async () => {
      const body = await readBody(req);
      const auth = req.headers.authorization;
      if (auth?.startsWith('Basic ')) {
        writeKeys.add(Buffer.from(auth.slice(6), 'base64').toString('utf8').replace(/:$/, ''));
      }
      if (req.method === 'POST' && req.url?.startsWith('/v1/batch')) {
        try {
          const parsed = JSON.parse(body.toString('utf8')) as { batch?: TrackedEvent[] };
          events.push(...(parsed.batch ?? []));
        } catch {
          res.writeHead(400).end('bad json');
          return;
        }
        for (const notify of waiters) notify();
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    })();
  });
  await new Promise<void>((resolve) => server.listen(port ?? 0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    events,
    writeKeys,
    waitFor(predicate, timeoutMs = 10_000) {
      return new Promise((resolve, reject) => {
        const check = () => {
          if (!predicate(events)) return;
          cleanup();
          resolve(events);
        };
        const timer = setTimeout(() => {
          cleanup();
          reject(
            new Error(
              `timed out waiting for events; got ${JSON.stringify(events.map((e) => e.event))}`,
            ),
          );
        }, timeoutMs);
        const cleanup = () => {
          clearTimeout(timer);
          waiters.delete(check);
        };
        waiters.add(check);
        check();
      });
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
