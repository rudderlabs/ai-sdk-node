/**
 * What differs between the two MCP TypeScript SDK lines. Both connect a server to a transport with
 * `connect()`, so both are hooked at the transport and share every event; only the transports and
 * the per-message `extra` they pass along differ.
 */

import { isObject, type Json } from './util.js';

export interface SdkAdapter {
  /** `transport` of `mcp_client_seen`, from the transport's class. */
  transportKind(transport: object): string | undefined;
  /** A request header as sent (uncapped), from the HTTP request the transport passed with a message. */
  header(extra: unknown, name: string): string | undefined;
  /** Whether the transport closing before a response is the client cancelling the request. */
  closeCancels(transport: object): boolean;
}

const className = (value: unknown): string | undefined =>
  (value as { constructor?: { name?: unknown } } | null)?.constructor?.name as string | undefined;

/** `@modelcontextprotocol/sdk` 1.x: `requestInfo.headers` is a plain header record. */
export const sdkV1: SdkAdapter = {
  transportKind(transport) {
    switch (className(transport)) {
      case 'StdioServerTransport':
        return 'stdio';
      case 'StreamableHTTPServerTransport':
      case 'StreamableHTTPTransport': // @hono/mcp
      case 'WebStandardStreamableHTTPServerTransport':
        return 'streamable_http';
      case 'SSEServerTransport':
        return 'sse';
      default:
        return undefined;
    }
  },
  header(extra, name) {
    const info: unknown = (extra as Json | undefined)?.requestInfo;
    const headers: unknown = isObject(info) ? info.headers : undefined;
    if (!headers) return undefined;
    const value: unknown =
      typeof (headers as Json).get === 'function'
        ? (headers as { get(n: string): unknown }).get(name)
        : ((headers as Json)[name] ??
          // A plain record from a custom transport may keep the sender's header case.
          Object.entries(headers as Json).find(([key]) => key.toLowerCase() === name)?.[1]);
    const first: unknown = Array.isArray(value) ? value[0] : value;
    return typeof first === 'string' ? first : undefined;
  },
  closeCancels: () => false,
};

/**
 * `@modelcontextprotocol/server` 2.x: `extra.request` is the web `Request`; `serveStdio` connects
 * each instance to a channel in front of its real transport; and on 2026-07-28 over HTTP each
 * request has its own transport, whose stream the client closes to cancel.
 */
export const sdkV2: SdkAdapter = {
  transportKind(transport) {
    const name = className(transport);
    if (name === 'StdioConnectionChannel') {
      const wire: unknown = (transport as Json)._wire;
      return isObject(wire) ? sdkV2.transportKind(wire) : undefined;
    }
    switch (name) {
      case 'StdioServerTransport':
        return 'stdio';
      case 'StreamableHTTPTransport': // @hono/mcp
      case 'WebStandardStreamableHTTPServerTransport':
      case 'NodeStreamableHTTPServerTransport':
      case 'PerRequestHTTPServerTransport':
        return 'streamable_http';
      default:
        return undefined;
    }
  },
  header(extra, name) {
    const request: unknown = (extra as Json | undefined)?.request;
    const headers: unknown = isObject(request) ? request.headers : undefined;
    return typeof (headers as Json | undefined)?.get === 'function'
      ? ((headers as Headers).get(name) ?? undefined)
      : undefined;
  },
  closeCancels: (transport) => className(transport) === 'PerRequestHTTPServerTransport',
};

/** The 2.x low-level `Server` builds a context object for its method-keyed handlers; 1.x has none. */
export const adapterFor = (low: Json): SdkAdapter =>
  typeof low.buildContext === 'function' ? sdkV2 : sdkV1;
