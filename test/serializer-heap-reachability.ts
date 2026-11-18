import { getHeapSnapshot } from 'node:v8';

/** Count tagged receivers reachable through SDK storage, excluding weak references and prototypes. */
export async function retainedReceivers(rootTag: string, receiverTag: string): Promise<number> {
  const chunks: Buffer[] = [];
  for await (const chunk of getHeapSnapshot()) chunks.push(Buffer.from(chunk));
  const heap = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
    snapshot: {
      meta: {
        node_fields: string[];
        edge_fields: string[];
        node_types: string[][];
        edge_types: string[][];
      };
    };
    nodes: number[];
    edges: number[];
    strings: string[];
  };
  const { nodes, edges, strings } = heap;
  const meta = heap.snapshot.meta;
  const nw = meta.node_fields.length,
    ew = meta.edge_fields.length;
  const count = meta.node_fields.indexOf('edge_count');
  const nt = meta.node_fields.indexOf('type');
  const et = meta.edge_fields.indexOf('type'),
    en = meta.edge_fields.indexOf('name_or_index'),
    to = meta.edge_fields.indexOf('to_node');
  const nodeTypes = meta.node_types[nt]!;
  const edgeTypes = meta.edge_types[et]!;
  const rootKey = strings.indexOf(rootTag),
    receiverKey = strings.indexOf(receiverTag);
  const starts = new Map<number, number>();
  const receivers = new Set<number>();
  const roots: number[] = [];
  let edge = 0;
  for (let node = 0; node < nodes.length; node += nw) {
    starts.set(node, edge);
    for (let end = edge + nodes[node + count]! * ew; edge < end; edge += ew) {
      if (edgeTypes[edges[edge + et]!] !== 'property') continue;
      if (edges[edge + en] === rootKey) roots.push(node);
      if (edges[edge + en] === receiverKey) receivers.add(node);
    }
  }
  const visited = new Set<number>(),
    pending = [...roots];
  while (pending.length) {
    const node = pending.pop()!;
    if (visited.has(node)) continue;
    visited.add(node);
    if (['code', 'string', 'number'].includes(nodeTypes[nodes[node + nt]!]!)) continue;
    const start = starts.get(node)!;
    for (let e = start, end = start + nodes[node + count]! * ew; e < end; e += ew) {
      const type = edgeTypes[edges[e + et]!]!;
      if (!['property', 'element', 'internal', 'hidden', 'context'].includes(type)) continue;
      const name = type === 'element' ? '' : strings[edges[e + en]!]!;
      // Follow stored values and closure locals, not shared prototypes, module or VM ownership.
      if (
        [
          '__proto__',
          'prototype',
          'constructor',
          'map',
          'native_context',
          'previous',
          'shared',
          'code',
          'feedback_cell',
        ].includes(name)
      )
        continue;
      pending.push(edges[e + to]!);
    }
  }
  return [...receivers].filter((node) => visited.has(node)).length;
}
