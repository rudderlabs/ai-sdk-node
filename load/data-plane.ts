// A data plane for the load test that only counts events by name: the testkit one keeps every
// event, which would grow this process's heap and hide the SDK's own growth.

import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gunzipSync } from 'node:zlib';

export interface CountingDataPlane {
  readonly url: string;
  /** Events received, by name. */
  readonly counts: Map<string, number>;
  /** Batches answered with HTTP 500 while `failing` was set. */
  rejectedBatches: number;
  /** Answer every batch with HTTP 500 while set. */
  failing: boolean;
  close(): Promise<void>;
}

export async function startCountingDataPlane(): Promise<CountingDataPlane> {
  const plane: CountingDataPlane = {
    url: '',
    counts: new Map(),
    rejectedBatches: 0,
    failing: false,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      if (plane.failing) {
        plane.rejectedBatches += 1;
        res.writeHead(500).end();
        return;
      }
      const raw = Buffer.concat(chunks);
      const body = req.headers['content-encoding'] === 'gzip' ? gunzipSync(raw) : raw;
      const { batch = [] } = JSON.parse(body.toString('utf8')) as {
        batch?: Array<{ event?: string }>;
      };
      for (const { event = '' } of batch)
        plane.counts.set(event, (plane.counts.get(event) ?? 0) + 1);
      res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  Object.assign(plane, {
    url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
  });
  return plane;
}
