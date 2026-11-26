import type { RudderStackAgentsTraceProcessor } from '../../src/openai-agents/index.ts';
import type { Tracer } from '@opentelemetry/api';

export const agentsSdkSpan = (spanId: string, parentId: string | null, type: string) =>
  ({
    spanId,
    parentId,
    traceId: 'sdk-trace',
    startedAt: new Date().toISOString(),
    endedAt: null,
    error: null,
    spanData: { type, name: spanId, model: 'gpt-4o-mini' },
  }) as unknown as Parameters<RudderStackAgentsTraceProcessor['onSpanStart']>[0];

export const nestedSpanWork =
  (onCall: () => void, inner: boolean, tracer: Tracer, model: Record<string, string>) => () => {
    onCall();
    if (inner) tracer.startSpan('inner', { attributes: model }).end();
  };
