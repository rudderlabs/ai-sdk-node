// When the simulated user presses stop: once the second parallel tool call starts streaming its
// input, or at the final message_delta when the model made fewer calls. Shared with the tests,
// which cut the recorded stream at the same event to derive what the SDK saw.

export interface StreamEvent {
  type?: string;
  index?: number;
  content_block?: { type?: string };
  delta?: { type?: string; stop_reason?: string | null };
}

export function stopRule(): (event: StreamEvent) => boolean {
  const toolBlocks: number[] = [];
  return (event) => {
    if (event.type === 'content_block_start' && event.content_block?.type === 'tool_use')
      toolBlocks.push(event.index ?? -1);
    if (
      event.type === 'content_block_delta' &&
      event.delta?.type === 'input_json_delta' &&
      toolBlocks.length >= 2 &&
      event.index === toolBlocks[1]
    )
      return true;
    return event.type === 'message_delta';
  };
}
