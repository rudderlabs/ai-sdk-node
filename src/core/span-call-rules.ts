/** Portable internal evidence attached only to recorded span-sourced calls. */
export interface SpanSource {
  traceId: string;
  spanId: string;
  parentSpanId?: string | undefined;
  responseId?: string | undefined;
  requestModel?: string | undefined;
  responseModel?: string | undefined;
  start: number;
  end: number;
  usage: boolean;
  output: boolean;
  error: boolean;
  llm: boolean;
  ancestors: string[];
  /** True only when the known parent edges reach a root. Missing edges stay unknown. */
  ancestorsComplete?: boolean | undefined;
}

export function validSpanSource(value: unknown): value is SpanSource {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const s = value as Record<string, unknown>;
  return (
    ['traceId', 'spanId'].every((k) => typeof s[k] === 'string') &&
    ['parentSpanId', 'responseId', 'requestModel', 'responseModel'].every(
      (k) => s[k] === undefined || typeof s[k] === 'string',
    ) &&
    ['start', 'end'].every((k) => typeof s[k] === 'number' && Number.isFinite(s[k]) && s[k] >= 0) &&
    ['usage', 'output', 'error', 'llm'].every((k) => typeof s[k] === 'boolean') &&
    Array.isArray(s.ancestors) &&
    s.ancestors.every((id) => typeof id === 'string') &&
    (s.ancestorsComplete === undefined || typeof s.ancestorsComplete === 'boolean')
  );
}

/** Wrappers, framework reports and merged wrapper twins are always authoritative. */
function isSkippableSpanCall(call: Call): boolean {
  return Boolean(call.spanSource) && call.fromSpan && !call.matched && !call.callEventEmitted;
}

interface Call {
  spanSource?: SpanSource | undefined;
  callEventEmitted?: boolean | undefined;
  fromSpan: boolean;
  matched: boolean;
}

/** Decide once from recorded calls, resolving surviving evidence before its users. */
export function skippedSpanCalls<T extends Call>(calls: T[], endedAt: number): Set<T> {
  const tagged = calls.filter((c) => c.spanSource);
  const decisions = new Map<T, 'keep' | 'skip'>();
  const visiting = new Set<T>();
  const descendant = (child: SpanSource, parent: SpanSource): boolean | undefined => {
    if (child.traceId !== parent.traceId) return false;
    if (child.ancestors.includes(parent.spanId)) return true;
    // A shared ancestor proves separate branches without needing its own parent edge.
    if (child.ancestorsComplete || child.ancestors.some((id) => parent.ancestors.includes(id)))
      return false;
    return undefined;
  };
  const decide = (call: T): 'keep' | 'skip' | 'cycle' => {
    // Wrapper reports are authoritative, even before their call event is released.
    // Keep their span tags available as evidence for pure, unmatched span calls.
    if (!isSkippableSpanCall(call)) return 'keep';
    const known = decisions.get(call);
    if (known) return known;
    if (visiting.has(call)) return 'cycle';
    visiting.add(call);
    const node = call.spanSource;
    if (!node) return 'keep';
    let result: 'keep' | 'skip' = 'keep';
    for (const other of tagged) {
      const evidence = other.spanSource;
      if (!evidence) continue;
      if (other === call || evidence.traceId !== node.traceId) continue;
      const prep =
        node.llm &&
        !node.usage &&
        !node.responseId &&
        !node.output &&
        !node.error &&
        evidence.usage &&
        evidence.start >= node.start - 1 &&
        evidence.start <= endedAt &&
        descendant(evidence, node) === false &&
        descendant(node, evidence) === false;
      const models = [node.requestModel, node.responseModel].filter(Boolean);
      const sameModel = [evidence.requestModel, evidence.responseModel].some(
        (model) => model !== undefined && models.includes(model),
      );
      const overlaps = evidence.start <= node.end && node.start <= evidence.end;
      const nested =
        descendant(evidence, node) === true &&
        (!node.responseId || node.responseId === evidence.responseId) &&
        (Boolean(evidence.responseId) || evidence.usage) &&
        (node.error
          ? evidence.error && sameModel && overlaps
          : Boolean(evidence.responseId) || (sameModel && overlaps));
      if ((prep || nested) && decide(other) === 'keep') {
        result = 'skip';
        break;
      }
    }
    visiting.delete(call);
    decisions.set(call, result);
    return result;
  };
  for (const call of tagged) decide(call);
  return new Set([...decisions].filter(([, d]) => d === 'skip').map(([call]) => call));
}
