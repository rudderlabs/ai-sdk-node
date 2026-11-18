export const model = {
  'gen_ai.operation.name': 'chat',
  'gen_ai.provider.name': 'openai',
  'gen_ai.request.model': 'owner-mock',
  'gen_ai.usage.input_tokens': 2,
  'gen_ai.usage.output_tokens': 3,
  'gen_ai.completion.0.content': 'A_PRIVATE_OUTPUT',
};

// Do not dereference targets in this loop: deref keeps them alive for the current job.
export async function collect(): Promise<void> {
  for (let n = 0; n < 12; n++) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    globalThis.gc!();
  }
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}
