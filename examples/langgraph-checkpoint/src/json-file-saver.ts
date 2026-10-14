import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { RunnableConfig } from '@langchain/core/runnables';
import {
  BaseCheckpointSaver,
  WRITES_IDX_MAP,
  type Checkpoint,
  type CheckpointListOptions,
  type CheckpointMetadata,
  type CheckpointTuple,
  type PendingWrite,
} from '@langchain/langgraph-checkpoint';

interface Blob {
  type: string;
  data: string;
}

interface StoredCheckpoint {
  checkpoint: Blob;
  metadata: Blob;
  parentId?: string;
}

interface StoredWrite {
  taskId: string;
  channel: string;
  value: Blob;
}

interface Store {
  checkpoints: Record<string, StoredCheckpoint>;
  writes: Record<string, Record<string, StoredWrite>>;
}

const EMPTY_STORE = (): Store => ({ checkpoints: {}, writes: {} });
const keyOf = (threadId: string, namespace: string, checkpointId: string): string =>
  JSON.stringify([threadId, namespace, checkpointId]);
const parseKey = (key: string): [string, string, string] =>
  JSON.parse(key) as [string, string, string];

/** Example-only durable saver for sequential pause/resume processes. */
export class JsonFileSaver extends BaseCheckpointSaver {
  readonly #path: string;
  #writeQueue: Promise<void> = Promise.resolve();

  constructor(path: string) {
    super();
    this.#path = path;
  }

  async #serialize(value: unknown): Promise<Blob> {
    const [type, data] = await this.serde.dumpsTyped(value);
    return { type, data: Buffer.from(data).toString('base64') };
  }

  async #deserialize<T>(blob: Blob): Promise<T> {
    return this.serde.loadsTyped(blob.type, Buffer.from(blob.data, 'base64')) as Promise<T>;
  }

  async #read(): Promise<Store> {
    try {
      return JSON.parse(await readFile(this.#path, 'utf8')) as Store;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return EMPTY_STORE();
      throw error;
    }
  }

  async #mutate(update: (store: Store) => void | Promise<void>): Promise<void> {
    const write = this.#writeQueue.then(async () => {
      const store = await this.#read();
      await update(store);
      await mkdir(dirname(this.#path), { recursive: true });
      const temporary = `${this.#path}.${process.pid}.${randomUUID()}.tmp`;
      await writeFile(temporary, JSON.stringify(store));
      await rename(temporary, this.#path);
    });
    this.#writeQueue = write.catch(() => undefined);
    await write;
  }

  async #tuple(
    store: Store,
    threadId: string,
    namespace: string,
    checkpointId: string,
  ): Promise<CheckpointTuple | undefined> {
    const saved = store.checkpoints[keyOf(threadId, namespace, checkpointId)];
    if (!saved) return undefined;
    const config = {
      configurable: {
        thread_id: threadId,
        checkpoint_ns: namespace,
        checkpoint_id: checkpointId,
      },
    };
    const pendingWrites = await Promise.all(
      Object.values(store.writes[keyOf(threadId, namespace, checkpointId)] ?? {}).map(
        async ({ taskId, channel, value }) =>
          [taskId, channel, await this.#deserialize(value)] as [string, string, unknown],
      ),
    );
    return {
      config,
      checkpoint: await this.#deserialize<Checkpoint>(saved.checkpoint),
      metadata: await this.#deserialize<CheckpointMetadata>(saved.metadata),
      pendingWrites,
      ...(saved.parentId
        ? {
            parentConfig: {
              configurable: {
                thread_id: threadId,
                checkpoint_ns: namespace,
                checkpoint_id: saved.parentId,
              },
            },
          }
        : {}),
    };
  }

  override async getTuple(config: RunnableConfig): Promise<CheckpointTuple | undefined> {
    const threadId = String(config.configurable?.thread_id ?? '');
    const namespace = String(config.configurable?.checkpoint_ns ?? '');
    if (!threadId) throw new Error('checkpoint config requires thread_id');
    const store = await this.#read();
    const requested = config.configurable?.checkpoint_id;
    const checkpointId =
      typeof requested === 'string'
        ? requested
        : Object.keys(store.checkpoints)
            .map(parseKey)
            .filter(([thread, ns]) => thread === threadId && ns === namespace)
            .map(([, , id]) => id)
            .sort((a, b) => b.localeCompare(a))[0];
    return checkpointId ? this.#tuple(store, threadId, namespace, checkpointId) : undefined;
  }

  override async *list(
    config: RunnableConfig,
    options: CheckpointListOptions = {},
  ): AsyncGenerator<CheckpointTuple> {
    const store = await this.#read();
    const threadId = config.configurable?.thread_id;
    const namespace = config.configurable?.checkpoint_ns;
    const checkpointId = config.configurable?.checkpoint_id;
    const before = options.before?.configurable?.checkpoint_id;
    let remaining = options.limit ?? Number.POSITIVE_INFINITY;
    const keys = Object.keys(store.checkpoints)
      .map(parseKey)
      .filter(
        ([thread, ns, id]) =>
          (threadId === undefined || thread === threadId) &&
          (namespace === undefined || ns === namespace) &&
          (checkpointId === undefined || id === checkpointId) &&
          (typeof before !== 'string' || id < before),
      )
      .sort((a, b) => b[2].localeCompare(a[2]));
    for (const [thread, ns, id] of keys) {
      if (remaining-- <= 0) break;
      const tuple = await this.#tuple(store, thread, ns, id);
      if (
        tuple &&
        (!options.filter ||
          Object.entries(options.filter).every(
            ([key, value]) =>
              (tuple.metadata as Record<string, unknown> | undefined)?.[key] === value,
          ))
      )
        yield tuple;
    }
  }

  override async put(
    config: RunnableConfig,
    checkpoint: Checkpoint,
    metadata: CheckpointMetadata,
  ): Promise<RunnableConfig> {
    const threadId = String(config.configurable?.thread_id ?? '');
    const namespace = String(config.configurable?.checkpoint_ns ?? '');
    if (!threadId) throw new Error('checkpoint config requires thread_id');
    const [savedCheckpoint, savedMetadata] = await Promise.all([
      this.#serialize(checkpoint),
      this.#serialize(metadata),
    ]);
    await this.#mutate((store) => {
      store.checkpoints[keyOf(threadId, namespace, checkpoint.id)] = {
        checkpoint: savedCheckpoint,
        metadata: savedMetadata,
        ...(typeof config.configurable?.checkpoint_id === 'string'
          ? { parentId: config.configurable.checkpoint_id }
          : {}),
      };
    });
    return {
      configurable: {
        thread_id: threadId,
        checkpoint_ns: namespace,
        checkpoint_id: checkpoint.id,
      },
    };
  }

  override async putWrites(
    config: RunnableConfig,
    writes: PendingWrite[],
    taskId: string,
  ): Promise<void> {
    const threadId = String(config.configurable?.thread_id ?? '');
    const namespace = String(config.configurable?.checkpoint_ns ?? '');
    const checkpointId = String(config.configurable?.checkpoint_id ?? '');
    if (!threadId || !checkpointId)
      throw new Error('checkpoint writes require thread_id and checkpoint_id');
    const serialized = await Promise.all(
      writes.map(async ([channel, value], index) => ({
        storageKey: `${taskId}:${WRITES_IDX_MAP[channel] ?? index}`,
        saved: { taskId, channel, value: await this.#serialize(value) },
      })),
    );
    await this.#mutate((store) => {
      const key = keyOf(threadId, namespace, checkpointId);
      const pending = (store.writes[key] ??= {});
      for (const { storageKey, saved } of serialized) pending[storageKey] ??= saved;
    });
  }

  override async deleteThread(threadId: string): Promise<void> {
    await this.#mutate((store) => {
      store.checkpoints = Object.fromEntries(
        Object.entries(store.checkpoints).filter(([key]) => parseKey(key)[0] !== threadId),
      );
      store.writes = Object.fromEntries(
        Object.entries(store.writes).filter(([key]) => parseKey(key)[0] !== threadId),
      );
    });
  }
}
