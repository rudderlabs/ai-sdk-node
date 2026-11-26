import { randomUUID } from 'node:crypto';
import type { SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';

export const langchainUsageChunk = (input: number, output: number) => ({
  chunk: {
    message: {
      usage_metadata: {
        input_tokens: input,
        output_tokens: output,
        total_tokens: input + output,
      },
    },
  },
});

export const twoPrompts = async function* (): AsyncGenerator<SDKUserMessage> {
  for (const text of ['first', 'second'])
    yield {
      type: 'user',
      message: { role: 'user', content: text },
      parent_tool_use_id: null,
    };
};

export async function* messageStream<T>(items: T[]) {
  yield* items;
}

export const hostileMessageStream = async function* (
  items: SDKMessage[],
  fail?: unknown,
): AsyncGenerator<SDKMessage> {
  for (const item of items) yield item;
  // eslint-disable-next-line @typescript-eslint/only-throw-error -- a hostile non-Error value on purpose
  if (fail !== undefined) throw fail;
};

export const consumeMessages = async function (
  messages: AsyncIterable<SDKMessage>,
): Promise<SDKMessage[]> {
  const seen = [];
  for await (const message of messages) seen.push(message);
  return seen;
};

export const errorStream = async function* (values: unknown[], error?: Error): AsyncGenerator {
  yield* values;
  if (error) throw error;
};

export const titleCallTurn = (titleFixture: { messages: object[] }) => {
  return function (): SDKMessage[] {
    const session_id = randomUUID();
    return structuredClone(titleFixture.messages).map((m) => ({
      ...m,
      session_id,
    })) as SDKMessage[];
  };
};

export const sdkErrorStream = async function* (
  items: SDKMessage[],
  error?: Error,
): AsyncGenerator<SDKMessage> {
  yield* items;
  if (error) throw error;
};
