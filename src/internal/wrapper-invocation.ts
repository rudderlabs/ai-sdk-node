import type { Interaction } from '../core/interaction.js';
import type { WrapperSpan } from '../core/span.js';

interface WrapperInvocation {
  interaction: Interaction;
  ephemeral: boolean;
  wrapperSpan: WrapperSpan | undefined;
}

const methods = new WeakSet<object>();
let pending: WrapperInvocation | undefined;

/** Marks provider interceptors so only another wrapper can inherit an invocation. */
export function wrapperMethod<T extends (...args: never[]) => unknown>(method: T): T {
  methods.add(method);
  return method;
}

export function isWrapperMethod(method: object): boolean {
  const seen = new Set<object>();
  let current: unknown = method;
  while (typeof current === 'function' && !seen.has(current)) {
    if (methods.has(current)) return true;
    seen.add(current);
    current = (current as { __wrapped__?: unknown }).__wrapped__;
  }
  return false;
}

/** Preserve the marker when a proxy binds an intercepted method to its resource. */
export function bindWrapperMethod<T extends (...args: never[]) => unknown>(
  method: T,
  owner: object,
): T {
  const bound = method.bind(owner) as T;
  return isWrapperMethod(method) ? wrapperMethod(bound) : bound;
}

/** A synchronous, single-use handoff to the next wrapper, never to provider callbacks. */
export function withWrapperInvocation<T>(invocation: WrapperInvocation, cb: () => T): T {
  const outer = pending;
  pending = invocation;
  try {
    return cb();
  } finally {
    pending = outer;
  }
}

export function takeWrapperInvocation(): WrapperInvocation | undefined {
  const invocation = pending;
  pending = undefined;
  return invocation;
}
