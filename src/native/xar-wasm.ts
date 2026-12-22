/** Import-free positional XAR protocol used by private and shared Wasm lanes. @module */
import { isBytes } from "../bytes.ts";
import { assertExtent } from "../source.ts";
import { checkXarStatus, packXarBatch, type XarBatchReadSource, xarBatchSelections } from "./xar.ts";
import type { WasmCall } from "./wasm-memory.ts";

/** An older module can omit the positional batch protocol. */
export interface XarBatchExportsType {
  opfs_xar_batch_header?(prefix: number, size: bigint): number;
  opfs_xar_batch_open?(
    size: bigint,
    prefix: number,
    toc: number,
    tocLength: number,
    request: number,
    requestLength: number,
    flags: number,
    destination: number,
  ): number;
  opfs_xar_batch_next?(handle: number, destination: number): number;
  opfs_xar_batch_offer?(handle: number, bytes: number, length: number): number;
  opfs_xar_batch_result?(handle: number, destination: number, length: number): number;
  opfs_close(handle: number): number;
}

/** Bind the positional batch protocol to one instance and its handle lifetime. */
export function createXarWasmBatch(
  exports: XarBatchExportsType,
  memory: WebAssembly.Memory,
  call: WasmCall,
  open: Set<number>,
  live: () => void,
): XarBatchReadSource {
  return async (source, items, options) => {
    live();
    const {
      opfs_xar_batch_header: header,
      opfs_xar_batch_open: openBatch,
      opfs_xar_batch_next: next,
      opfs_xar_batch_offer: offer,
      opfs_xar_batch_result: result,
    } = exports;
    if (!header || !openBatch || !next || !offer || !result) {
      throw new TypeError("This Wasm build does not expose positional XAR batches.");
    }
    const { request, flags, capacity, lengths } = packXarBatch(items, options);
    const { size, stability } = source;
    const read = source.read.bind(source);
    const signal = options?.signal;
    const readOptions = signal ? { signal } : undefined;
    const guard = () => {
      live();
      signal?.throwIfAborted();
    };
    if (!["immutable", "provider", "caller"].includes(stability ?? "")) {
      throw new TypeError("XAR positional Wasm batches require a stable source.");
    }
    const fetchRange = async (offset: number, width: number) => {
      assertExtent(size, offset, width);
      const bytes = new Uint8Array(width);
      for (let at = 0; at < width; at += 65536) {
        guard();
        const length = Math.min(65536, width - at);
        const span = await read(offset + at, length, readOptions);
        guard();
        if (!isBytes(span) || span.byteLength !== length) {
          throw new RangeError("XAR source returned a short or oversized span.");
        }
        bytes.set(span, at);
      }
      return bytes;
    };
    const prefix = await fetchRange(0, 28);
    guard();
    const tocLength = call([prefix], 0, ([input]) => {
      const width = header(input!, BigInt(size));
      if (width < 0) checkXarStatus(width);
      return width;
    });
    const toc = await fetchRange(28, tocLength);
    guard();
    const handle = call([prefix, toc, request], 4, ([prefixAt, tocAt, requestAt], out) => {
      checkXarStatus(openBatch(BigInt(size), prefixAt!, tocAt!, tocLength, requestAt!, request.length, flags, out));
      return new DataView(memory.buffer, out, 4).getUint32(0, true);
    });
    open.add(handle);
    try {
      // No view into linear memory survives an allocation or an asynchronous source read.
      while (true) {
        guard();
        const range = call([], 12, (_, out) => {
          const code = next(handle, out);
          if (code < 0) checkXarStatus(code);
          if (code === 0) return undefined;
          const view = new DataView(memory.buffer, out, 12);
          return { offset: Number(view.getBigUint64(0, true)), width: view.getUint32(8, true) };
        });
        if (!range) break;
        const bytes = await fetchRange(range.offset, range.width);
        guard();
        call([bytes], 0, ([input]) => checkXarStatus(offer(handle, input!, bytes.length)));
      }
      return call([], capacity, (_, out) => {
        checkXarStatus(result(handle, out, capacity));
        return xarBatchSelections(new Uint8Array(memory.buffer, out, capacity), lengths, capacity);
      });
    } finally {
      if (open.delete(handle)) exports.opfs_close(handle);
    }
  };
}
