// Next.js runs register() once per server start. RudderStack's span processor sits next to
// @vercel/otel's default processors ('auto'); add your other vendors' processors to the same list.
export async function register(): Promise<void> {
  // The tracing SDK needs Node.js APIs; skip the Edge runtime.
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;

  const { RUDDERSTACK_WRITE_KEY, RUDDERSTACK_DATA_PLANE_URL } = process.env;
  if (!RUDDERSTACK_WRITE_KEY || !RUDDERSTACK_DATA_PLANE_URL) {
    throw new Error('Set RUDDERSTACK_WRITE_KEY and RUDDERSTACK_DATA_PLANE_URL (see .env.example)');
  }
  const { LegacyOpenTelemetry } = await import('@ai-sdk/otel');
  const { configure } = await import('@rudderstack/ai');
  const { createVercelAISDKSpanProcessor } = await import('@rudderstack/ai/tracing/vercel-ai-sdk');
  const { default: Analytics } = await import('@rudderstack/rudder-sdk-node');
  const { registerOTel } = await import('@vercel/otel');
  const { registerTelemetry } = await import('ai');

  const analytics = new Analytics(RUDDERSTACK_WRITE_KEY, {
    dataPlaneUrl: RUDDERSTACK_DATA_PLANE_URL,
  });
  // Product events (aiInteraction) and span events share one client.
  configure({
    analytics,
    classifier: {
      // Replace this deterministic example classifier with your own model or function.
      classify: async () => ({ intent: 'order_status', outcome: 'resolved' }),
    },
  });
  registerOTel({
    serviceName: 'nextjs-chat',
    // The processor, not an exporter: it tags spans with the active interaction for the join.
    spanProcessors: ['auto', createVercelAISDKSpanProcessor({ analytics, linkTraceId: true })],
  });
  // The AI SDK side, as the AI SDK observability provider guides register it.
  registerTelemetry(new LegacyOpenTelemetry());
}
