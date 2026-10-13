/**
 * Implementation details exported in 0.2.0, kept working for compatibility. Not part of the API:
 * each is removed in 1.0.
 */
import { asCount as count, asString as string } from './attributes.js';
import * as constants from './constants.js';
import { summarizeGenAi as summarize } from './genai.js';
import { spanToTrackMessage as toTrackMessage } from './mapper.js';
import type { IntegrationPreset as Preset } from './types.js';

/** @deprecated Internal, removed in 1.0. */
export const asCount: typeof count = count;
/** @deprecated Internal, removed in 1.0. */
export const asString: typeof string = string;
/** @deprecated Internal, removed in 1.0. Use `RudderStackSpanExporter`. */
export const spanToTrackMessage: typeof toTrackMessage = toTrackMessage;
/** @deprecated Internal, removed in 1.0. */
export const summarizeGenAi: typeof summarize = summarize;
/** @deprecated Internal, removed in 1.0. */
export const ANONYMOUS_ID_ATTRIBUTE: string = constants.ANONYMOUS_ID_ATTRIBUTE;
/** @deprecated Internal, removed in 1.0. */
export const INTERACTION_ID_ATTRIBUTE: string = constants.INTERACTION_ID_ATTRIBUTE;
/** @deprecated Internal, removed in 1.0. */
export const TRACELOOP_USER_ID_ATTRIBUTE: string = constants.TRACELOOP_USER_ID_ATTRIBUTE;
/** @deprecated Internal, removed in 1.0. */
export const TRACELOOP_SESSION_ID_ATTRIBUTE: string = constants.TRACELOOP_SESSION_ID_ATTRIBUTE;
/** @deprecated Internal, removed in 1.0. */
export const TRACING_INTEGRATION: string = constants.TRACING_INTEGRATION;
/** @deprecated Internal (framework integrations), removed in 1.0. */
export type IntegrationPreset = Preset;
