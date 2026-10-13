import { AsyncLocalStorage } from 'node:async_hooks';
import type { ClassifierConfig, ClassifierOptions, ClassifyFn } from './classify.js';
import type { CookieInput, RequestLike } from './cookies.js';
import type { Interaction } from './interaction.js';
import type { RedactFn } from './redact.js';
import type { ToolEventRule } from './tool-rules.js';
import type { AnalyticsClient, MessageContext } from './types.js';

/** Request-scoped defaults set with `aiContext()`. */
export interface AiContextValues {
  userId?: string | undefined;
  anonymousId?: string | undefined;
  conversationId?: string | undefined;
  feature?: string | undefined;
  /** Customer, workspace or tenant the work is for (`account_id`). */
  accountId?: string | undefined;
  /** The human who requested or owns the work (`on_behalf_of`); not the actor. */
  onBehalfOf?: string | undefined;
  analytics?: AnalyticsClient | undefined;
  context?: MessageContext | undefined;
  /**
   * The incoming request: its RudderStack JavaScript SDK cookies supply `anonymousId`,
   * `context.sessionId` and a fallback `userId`. Explicit values always win.
   */
  request?: RequestLike | undefined;
  /** The same cookies as a raw `Cookie` header or a name-to-value map. Wins over `request`. */
  cookies?: CookieInput | undefined;
  /**
   * Overrides the global `identityFromCookies` for interactions inside.
   * @internal
   */
  identityFromCookies?: boolean | undefined;
}

export interface Price {
  input: number;
  output: number;
  cachedInput?: number;
  cacheWrite?: number;
}

interface State {
  config: {
    analytics: AnalyticsClient | null;
    captureContent: boolean;
    emitLlmCalls: boolean;
    toolBreakdown: boolean;
    identityFromCookies: boolean;
    /** `true`: built-in masking; a function: built-ins then the hook; `false`: off. */
    redact: boolean | RedactFn;
    /** Declared tool events, by tool name. */
    toolRules: Map<string, ToolEventRule>;
    /** Intent classification; `null` when off. */
    classifier: ClassifierConfig | null;
    /** The customer's own classifier, used instead of the model client. */
    classify: ClassifyFn | null;
    /** The `classifier` options as passed, so `classify` can change on its own. */
    classifierOptions: ClassifierOptions | null;
  };
  contextStore: AsyncLocalStorage<AiContextValues>;
  interactionStore: AsyncLocalStorage<Interaction>;
  prices: Map<string, Price>;
  /** Errors already recorded as a failed call, so a second observer of the same call skips them. */
  recordedErrors: WeakSet<object>;
  /** Interactions not yet ended, by id, so finished spans can report into them. */
  openInteractions: Map<string, WeakRef<Interaction>>;
  /** Set while the SDK makes its own model calls (the classifier): nothing inside is tracked. */
  untracked: AsyncLocalStorage<boolean>;
}

// Shared through globalThis so an app that loads both the ESM and the CJS build
// (dual package hazard) still has one config, one price table and one context.
const KEY = Symbol.for('@rudderstack/ai.state');
const holder = globalThis as typeof globalThis & { [KEY]?: State };

export const state: State = (holder[KEY] ??= {
  config: {
    analytics: null,
    captureContent: false,
    emitLlmCalls: false,
    toolBreakdown: false,
    identityFromCookies: true,
    redact: true,
    toolRules: new Map(),
    classifier: null,
    classify: null,
    classifierOptions: null,
  },
  contextStore: new AsyncLocalStorage<AiContextValues>(),
  interactionStore: new AsyncLocalStorage<Interaction>(),
  prices: new Map<string, Price>(),
  recordedErrors: new WeakSet<object>(),
  openInteractions: new Map<string, WeakRef<Interaction>>(),
  untracked: new AsyncLocalStorage<boolean>(),
});
