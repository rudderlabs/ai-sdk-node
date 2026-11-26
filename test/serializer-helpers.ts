/* eslint-disable @typescript-eslint/no-explicit-any -- native views exercise hostile serializers */

export const nativeByteView = (kind: string): any =>
  kind === 'Uint8Array'
    ? new Uint8Array([1, 2])
    : kind === 'DataView'
      ? new DataView(new ArrayBuffer(2))
      : new ArrayBuffer(2);
