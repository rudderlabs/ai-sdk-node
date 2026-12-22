import { types } from 'node:util';
import { AsyncLocalStorage } from 'node:async_hooks';
import { isObject, type Json } from './util.js';
import { safe } from '../core/debug.js';

export interface DeliveredMessage {
  id: unknown;
  message?: Json;
  /** True for bytes already encoded by the transport. */
  serialized?: boolean;
  ready?: Promise<void>;
  others?: ReadonlyMap<unknown, DeliveredMessage>;
  delivered?: () => void;
  delivery?: Promise<void>;
  snapshot?: (message: Json) => Json | undefined;
}

const writing = new AsyncLocalStorage<DeliveredMessage>();
const hooks = new WeakMap<object, Map<string, unknown>>();
const observed = new WeakSet<object>();

function remember(value: unknown, serialized: boolean, report = writing.getStore()): void {
  if (!report) return;
  if (Array.isArray(value)) {
    for (const message of value) remember(message, serialized, report);
  } else if (isObject(value) && !types.isProxy(value)) {
    const target = value.id === report.id ? report : report.others?.get(value.id);
    if (!target) return;
    const snapshot = serialized ? undefined : target.snapshot?.(value);
    target.message = snapshot ?? value;
    if (serialized || snapshot !== undefined) target.serialized = serialized;
    else delete target.serialized;
    target.delivered?.();
  }
}

export const canObserveTransportWrites = (transport: object): boolean => observed.has(transport);

function bytes(value: unknown, report = writing.getStore()): void {
  if (!report) return;
  const text =
    typeof value === 'string'
      ? value
      : value instanceof Uint8Array
        ? Buffer.from(value).toString('utf8')
        : undefined;
  if (!text) return;
  safe(() => {
    for (const line of text.split('\n')) {
      const json = line.startsWith('data: ') ? line.slice(6) : line;
      if (json.startsWith('{') || json.startsWith('[')) remember(JSON.parse(json), true, report);
    }
  }, 'mcp');
}

function hook(
  target: unknown,
  method: string,
  observe: (args: unknown[]) => void,
  before = true,
): boolean {
  if (!isObject(target) || typeof target[method] !== 'function') return false;
  const methods = hooks.get(target) ?? new Map<string, unknown>();
  if (methods.get(method) === target[method]) return true;
  const original = target[method] as (...args: unknown[]) => unknown;
  target[method] = function (...args: unknown[]): unknown {
    if (before) safe(() => observe(args), 'mcp');
    const result = original.apply(target, args);
    if (!before) safe(() => observe([result]), 'mcp');
    return result;
  };
  methods.set(method, target[method]);
  hooks.set(target, methods);
  return true;
}

/** Observe the supported transports' delivery boundaries, below app send middleware. */
export function observeTransportWrites(transport: unknown, seen = new Set<object>()): boolean {
  if (!isObject(transport) || seen.has(transport)) return false;
  seen.add(transport);
  observed.delete(transport);
  const installed = (active: boolean): void => {
    if (active) observed.add(transport);
  };
  // Channels and Node HTTP adapters delegate to their underlying transport.
  for (const key of ['_wire', '_webStandardTransport'])
    installed(observeTransportWrites(transport[key], seen));
  installed(hook(transport._stdout, 'write', (args) => bytes(args[0])));
  installed(hook(transport._sseResponse, 'write', (args) => bytes(args[0])));
  const peer: unknown = transport._otherTransport;
  if (isObject(peer)) {
    installed(hook(peer, 'onmessage', (args) => remember(args[0], false)));
    hook(peer._messageQueue, 'push', (args) => {
      for (const entry of args) if (isObject(entry)) remember(entry.message, false);
    });
  }
  const streams: unknown = transport._streamMapping;
  if (streams instanceof Map) {
    const observeStream = (stream: unknown): void => {
      if (!isObject(stream)) return;
      installed(hook(stream.controller, 'enqueue', (args) => bytes(args[0])));
      installed(
        hook(stream, 'resolveJson', (args) => {
          const response = args[0];
          const report = writing.getStore();
          if (report && response instanceof Response) {
            const ready = response
              .clone()
              .text()
              .then((text) => bytes(text, report));
            report.ready = ready;
            for (const sibling of report.others?.values() ?? []) sibling.ready = ready;
          }
        }),
      );
    };
    hook(streams, 'set', (args) => observeStream(args[1]));
    hook(streams, 'get', (args) => observeStream(args[0]), false);
    for (const stream of streams.values() as MapIterator<unknown>) observeStream(stream);
  }
  return observed.has(transport);
}

export function withWriteObservation<T>(report: DeliveredMessage, send: () => T): T {
  return writing.run(report, send);
}

/** A JSON batch is written only when all correlated replies have arrived. */
export function waitsForBatch(transport: unknown, id: unknown): boolean {
  if (!isObject(transport)) return false;
  for (const key of ['_wire', '_webStandardTransport'])
    if (waitsForBatch(transport[key], id)) return true;
  const mapping: unknown = transport._requestToStreamMapping;
  const responses: unknown = transport._requestResponseMap;
  if (
    !(responses instanceof Map) ||
    !responses.has(id) ||
    !(mapping instanceof Map) ||
    !mapping.has(id)
  )
    return false;
  const stream: unknown = mapping.get(id);
  return [...mapping.values()].filter((value) => value === stream).length > 1;
}
