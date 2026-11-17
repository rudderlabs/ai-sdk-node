/** Read a caller-owned field without letting one getter discard unrelated telemetry. */
export function readField<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}
