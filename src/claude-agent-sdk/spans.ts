import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { BoundedMap, BoundedSet } from '../core/bounded.js';
import { contentProjection } from '../core/capture-value.js';
import { safe } from '../core/debug.js';
import type { Interaction } from '../core/interaction.js';
import { beginIntegrationSpan, type IntegrationSpan } from '../core/span.js';

/** Message-level observation: the CLI owns provider execution and exposes no provider context. */
export class ClaudeIntegrationSpans {
  readonly #background = new BoundedSet<string>('claude.spans.background');
  readonly #roots = new WeakMap<Interaction, IntegrationSpan>();
  readonly #tools = new BoundedMap<string, IntegrationSpan>('claude.spans.tools');
  readonly #taskTools = new BoundedMap<string, string>('claude.spans.taskTools');
  readonly #models = new BoundedMap<string, IntegrationSpan>('claude.spans.models');
  readonly #threads = new BoundedMap<string, string>('claude.spans.threads');
  readonly #subagentUsage = new BoundedMap<string, Record<string, unknown>>(
    'claude.spans.subagentUsage',
  );

  constructor(private readonly ownsTurns: () => boolean = () => false) {}

  start(interaction: Interaction): IntegrationSpan | undefined {
    let root = this.#roots.get(interaction);
    if (!root) {
      root = beginIntegrationSpan(interaction, 'Claude query', 'invoke_agent');
      if (root) {
        this.#roots.set(interaction, root);
        interaction.beforeEnd(() => this.finish(interaction, 'cancelled', !this.ownsTurns()));
      }
    }
    return root;
  }

  observe(interaction: Interaction, message: SDKMessage): void {
    safe(() => {
      this.settleTask(message);
      const root = this.start(interaction);
      if (!root) return;
      const raw = message as unknown as Record<string, unknown>;
      const parentId = typeof raw.parent_tool_use_id === 'string' ? raw.parent_tool_use_id : '';
      const parent = this.#tools.get(parentId) ?? root;
      const thread = `${interaction.id}:${parentId}`;
      const event = raw.event as Record<string, unknown> | undefined;
      const data = (raw.type === 'assistant' ? raw.message : event?.message) as
        Record<string, unknown> | undefined;
      if (data && (raw.type === 'assistant' || event?.type === 'message_start')) {
        const id = typeof data.id === 'string' ? data.id : thread;
        const previous = this.#threads.get(thread);
        if (previous && previous !== id) this.#models.get(previous)?.end();
        this.#threads.set(thread, id);
        let model = this.#models.get(id);
        if (!model) {
          model = beginIntegrationSpan(
            interaction,
            `chat ${typeof data.model === 'string' ? data.model : ''}`.trim(),
            'chat',
            parent,
            { 'gen_ai.provider.name': 'anthropic', 'gen_ai.request.model': data.model },
          );
          if (model) {
            if (this.#background.has(parentId)) model.detachFromInteraction();
            this.#models.set(id, model);
          }
        }
        const usage = data.usage as Record<string, unknown> | undefined;
        if (parentId && usage) this.#subagentUsage.set(parentId, usage);
        model?.setAttributes({
          'gen_ai.usage.input_tokens': usage?.input_tokens,
          'gen_ai.usage.output_tokens': usage?.output_tokens,
          ...(interaction.capturesSpanContent ? { 'gen_ai.output.messages': data.content } : {}),
        });
        for (const block of (Array.isArray(data.content) ? data.content : []) as Array<
          Record<string, unknown>
        >) {
          if (!['tool_use', 'server_tool_use', 'mcp_tool_use'].includes(String(block.type)))
            continue;
          const toolId = String(block.id);
          if (this.#tools.has(toolId)) continue;
          const agent = block.name === 'Task' || block.name === 'Agent';
          const input = block.input as Record<string, unknown> | undefined;
          const tool = beginIntegrationSpan(
            interaction,
            String(agent ? (input?.subagent_type ?? block.name) : block.name),
            agent ? 'invoke_agent' : 'execute_tool',
            parent,
            {
              'gen_ai.tool.name': block.name,
              ...(agent ? { 'gen_ai.agent.name': input?.subagent_type } : {}),
              ...(interaction.capturesSpanContent
                ? {
                    'gen_ai.tool.call.arguments': contentProjection(block, (view) => view?.input),
                  }
                : {}),
            },
          );
          if (tool) this.#tools.set(toolId, tool);
        }
      }
      if (raw.type === 'stream_event' && event?.type === 'message_delta') {
        const id = this.#threads.get(thread);
        const usage = event.usage as Record<string, unknown> | undefined;
        if (id)
          this.#models
            .get(id)
            ?.setAttributes({ 'gen_ai.usage.output_tokens': usage?.output_tokens });
      }
      if (raw.type === 'user') {
        const content = (raw.message as { content?: unknown } | undefined)?.content;
        for (const block of (Array.isArray(content) ? content : []) as Array<
          Record<string, unknown>
        >) {
          if (block.type !== 'tool_result') continue;
          const tool = this.#tools.get(String(block.tool_use_id));
          if (
            (raw.tool_use_result as { detachedToolCall?: unknown } | undefined)?.detachedToolCall
          ) {
            this.#background.add(String(block.tool_use_id));
            // Owned interactions end at each query result; detached tasks belong to the stream.
            tool?.detachFromInteraction();
            for (const model of this.#models.values())
              if (model.ctx.parent === tool?.ctx) model.detachFromInteraction();
            continue;
          }
          if (interaction.capturesSpanContent)
            tool?.setAttributes({
              'gen_ai.tool.call.result': contentProjection(block, (view) => view?.content),
            });
          const detail = raw.tool_use_result as
            { resolvedModel?: unknown; usage?: Record<string, unknown> } | undefined;
          if (
            tool?.operation === 'invoke_agent' &&
            typeof detail?.resolvedModel === 'string' &&
            detail.usage
          ) {
            const last = this.#subagentUsage.get(String(block.tool_use_id));
            const usage = detail.usage;
            const same =
              last &&
              ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'].every(
                (key) => (last[key] ?? 0) === (usage[key] ?? 0),
              );
            if (!same) {
              const answer = beginIntegrationSpan(
                interaction,
                `chat ${detail.resolvedModel}`,
                'chat',
                tool,
                {
                  'gen_ai.provider.name': 'anthropic',
                  'gen_ai.request.model': detail.resolvedModel,
                  'gen_ai.usage.input_tokens': usage.input_tokens,
                  'gen_ai.usage.output_tokens': usage.output_tokens,
                  ...(interaction.capturesSpanContent
                    ? { 'gen_ai.output.messages': block.content }
                    : {}),
                },
              );
              answer?.end();
            }
          }
          // Settle model turns before their launching subagent ends.
          for (const model of this.#models.values())
            if (model.ctx.parent === tool?.ctx) model.end();
          tool?.end(block.is_error ? 'tool_error' : undefined);
          this.#background.delete(String(block.tool_use_id));
        }
      }
      if (raw.type === 'result')
        this.finish(interaction, raw.is_error ? 'query_error' : undefined, false);
    }, 'claude.integration.spans');
  }

  /** Reuse the message report's pass for every span that holds its content. */
  captureAttributes(interaction: Interaction, resolve: (value: unknown) => unknown): void {
    for (const span of [...this.#models.values(), ...this.#tools.values()])
      if (span.ctx.interaction === interaction && !span.ctx.ended) span.captureAttributes(resolve);
  }

  settleTask(message: SDKMessage): void {
    if (message.type !== 'system') return;
    if (message.subtype === 'task_started') {
      if (message.tool_use_id) this.#taskTools.set(message.task_id, message.tool_use_id);
      return;
    }
    if (message.subtype !== 'task_notification' && message.subtype !== 'task_updated') return;
    const status = message.subtype === 'task_updated' ? message.patch.status : message.status;
    if (!status || !['completed', 'failed', 'killed', 'stopped'].includes(status)) return;
    const id =
      (message.subtype === 'task_notification' ? message.tool_use_id : undefined) ??
      this.#taskTools.get(message.task_id);
    if (!id) return;
    const tool = this.#tools.get(id);
    if (!tool || tool.ctx.ended) return;
    const error = status === 'completed' ? undefined : status === 'failed' ? 'failed' : 'cancelled';
    for (const model of this.#models.values()) if (model.ctx.parent === tool?.ctx) model.end(error);
    tool?.end(error);
    this.#background.delete(id);
  }

  close(error?: unknown): void {
    for (const model of this.#models.values()) model.end(error ?? 'cancelled');
    for (const tool of this.#tools.values()) tool.end(error ?? 'cancelled');
    this.#models.clear();
    this.#tools.clear();
    this.#taskTools.clear();
    this.#background.clear();
    this.#threads.clear();
    this.#subagentUsage.clear();
  }

  finish(interaction: Interaction, error?: unknown, final = true): void {
    safe(() => {
      for (const [id, model] of this.#models)
        if (model.ctx.interaction === interaction) {
          if (
            !final &&
            model.ctx.parent &&
            [...this.#background].some(
              (taskId) => this.#tools.get(taskId)?.ctx === model.ctx.parent,
            )
          )
            continue;
          const background = [...this.#background].some(
            (taskId) => this.#tools.get(taskId)?.ctx === model.ctx.parent,
          );
          model.end(background ? (error ?? 'cancelled') : error);
          this.#models.delete(id);
        }
      for (const [id, tool] of this.#tools)
        if (tool.ctx.interaction === interaction) {
          if (!final && this.#background.has(id)) continue;
          tool.end(this.#background.has(id) ? (error ?? 'cancelled') : error);
          // Task IDs remain parents for later turns until the stream closes.
          if (tool.operation !== 'invoke_agent') this.#tools.delete(id);
        }
      this.#roots.get(interaction)?.end(error);
      this.#roots.delete(interaction);
      this.#subagentUsage.clear();
      for (const key of this.#threads.keys())
        if (key.startsWith(`${interaction.id}:`)) this.#threads.delete(key);
    }, 'claude.integration.finish');
  }
}
