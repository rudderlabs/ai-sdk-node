import { expect, it } from 'vitest';
import { startInteraction, type LlmCall, type PausedInteraction } from '../src/index.ts';
import { setup } from './helpers.ts';

const span = {
  provider: 'openai',
  model: 'gpt-4o',
  responseId: 'r',
  integration: 'tracing',
  inputTokens: 10,
  startedAt: 100,
  endedAt: 110,
} as const;
function pending(a: ReturnType<typeof setup>, mode: string, call: LlmCall) {
  let i = startInteraction({ userId: 'u' });
  if (mode === 'segment') {
    i.recordCall(call);
    return i;
  }
  const track = a.track.bind(a);
  a.track = (m) => {
    track(m);
    if (m.event === 'ai_response_received' && m.properties?.response_status === 'paused')
      i.recordCall(call);
  };
  const snapshot = i.pause();
  a.track = track;
  if (mode === 'json')
    i = startInteraction({ resume: JSON.parse(JSON.stringify(snapshot)) as PausedInteraction });
  else i.resume();
  return i;
}
it.each(['error_type', 'pause_reason'])(
  'canonical outcome keys do not evaluate legacy getters (%s)',
  (alias) => {
    const a = setup();
    const snapshot = startInteraction({ userId: 'u' }).pause()!;
    snapshot.outcome_hint = {
      status: 'success',
      calls: 0,
      errorType: undefined,
      pauseReason: undefined,
    };
    Object.defineProperty(snapshot.outcome_hint, alias, {
      get() {
        throw new Error('UNUSED_ALIAS');
      },
    });
    let error: unknown;
    try {
      startInteraction({ resume: snapshot }).end();
    } catch (e) {
      error = e;
    }
    console.log(
      'ALIAS_RESULT',
      error instanceof Error ? error.message : 'ok',
      a.named('ai_response_received').length,
    );
    expect(error).toBeUndefined();
  },
);
it('refused retry pause keeps merged metadata and credits', () => {
  let armed = false,
    attempt = 0;
  const priced: unknown[] = [];
  const a = setup({
    emitLlmCalls: true,
    credits: (c) => {
      priced.push([c.inputTokens, c.agentName, c.byok]);
      if (armed && ++attempt === 1) i.recordCall({ ...span, byok: true });
      else if (armed && attempt === 2) i.pause();
      return c.inputTokens * (c.byok ? 2 : 1);
    },
  });
  const i = startInteraction({ userId: 'u' });
  i.recordCall({ ...span, agentName: 'retained', byok: false });
  armed = true;
  i.recordCall({ ...span, integration: 'openai', inputTokens: 100, agentName: 'own', byok: false });
  i.end();
  const p = a.named('ai_response_received').at(-1)!.properties;
  console.log(
    'DETACHED_RESULT',
    JSON.stringify({ priced, credits: p.total_credits, usage: p.usage_breakdown }),
  );
  expect(p).toMatchObject({
    total_input_tokens: 100,
    total_credits: 200,
    usage_breakdown: [{ agent_name: 'retained' }],
  });
  expect(a.named('ai_llm_response_received').at(-1)!.properties).toMatchObject({
    agent_name: 'retained',
    byok: true,
  });
});
it.each(['segment', 'in-process', 'json'])(
  'an inner authoritative twin keeps its newer flags (%s)',
  (mode) => {
    let armed = false,
      nested = false;
    const priced: unknown[] = [];
    const a = setup({
      emitLlmCalls: true,
      credits: (c) => {
        priced.push([c.inputTokens, c.byok, c.fallbackUsed]);
        if (armed && !nested) {
          nested = true;
          i.recordCall({ ...span, integration: 'openai', inputTokens: 1000 });
          i.recordCall({ ...span, byok: true, fallbackUsed: true });
        }
        return c.inputTokens * (c.byok ? 2 : 1);
      },
    });
    const i = pending(a, mode, { ...span, byok: false, fallbackUsed: false });
    armed = true;
    i.recordCall({
      ...span,
      integration: 'openai',
      inputTokens: 100,
      byok: false,
      fallbackUsed: false,
    });
    i.end();
    const p = a.named('ai_response_received').at(-1)!.properties;
    console.log(
      'INNER_TWIN_RESULT',
      JSON.stringify({
        priced,
        credits: p.total_credits,
        usage: p.usage_breakdown,
        events: a.named('ai_llm_response_received').map((e) => e.properties),
      }),
    );
    expect(p).toMatchObject({ total_input_tokens: 1000, total_credits: 2000 });
    expect(a.named('ai_llm_response_received').at(-1)!.properties).toMatchObject({
      byok: true,
      fallback_used: true,
    });
  },
);

it.each(['segment', 'in-process', 'json'])(
  'capture enrichment keeps credits on the published twin basis (%s)',
  (mode) => {
    let armed = false;
    const a = setup({
      emitLlmCalls: true,
      captureContent: true,
      credits: (c) => c.inputTokens * (c.byok ? 2 : 1),
      redact: (text) => {
        if (armed && text === 'older') {
          armed = false;
          i.recordCall({ ...span, byok: true, fallbackUsed: true });
        }
        return text;
      },
    });
    const i = pending(a, mode, { ...span, byok: false, fallbackUsed: false });
    armed = true;
    i.recordCall({ ...span, integration: 'openai', inputTokens: 1000, outputText: 'older' });
    i.end();
    expect(a.named('ai_llm_response_received').at(-1)!.properties).toMatchObject({
      input_tokens: 1000,
      byok: true,
      fallback_used: true,
      credits: 2000,
    });
    expect(a.named('ai_response_received').at(-1)!.properties.total_credits).toBe(2000);
  },
);

it.each(['error_type', 'pause_reason'])(
  'a bad used alias preserves restored identity (%s)',
  (alias) => {
    const a = setup({ emitLlmCalls: true });
    const original = pending(a, 'in-process', span);
    const track = a.track.bind(a);
    a.track = (message) => {
      track(message);
      if (message.event === 'ai_response_received')
        original.recordCall({ ...span, responseId: 'pending', inputTokens: 31 });
    };
    const snapshot = original.pause()!;
    a.track = track;
    snapshot.outcome_hint = { status: 'success', calls: 1 };
    Object.defineProperty(snapshot.outcome_hint, alias, {
      get() {
        throw new Error('BAD_ALIAS');
      },
    });
    const restored = startInteraction({ resume: snapshot });
    restored.end();
    expect(restored.id).toBe(original.id);
    expect(a.named('ai_response_received').at(-1)!.properties.total_input_tokens).toBe(31);
  },
);
