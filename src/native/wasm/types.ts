/** Numeric Wasm exports. Offsets refer to linear memory, and capacities are bytes unless stated otherwise. @module */
import type { XarBatchExportsType } from "../xar-wasm.ts";

/** The exports of `opfs.wasm`, protocol version 1. */
export interface ExportsType extends XarBatchExportsType {
  readonly memory: WebAssembly.Memory;
  opfs_abi_version(): number;
  opfs_xz_simd?(): number;
  opfs_s3_plan_upload?(frame: number, length: number, output: number): number;
  opfs_s3_check?(frame: number, length: number): number;
  opfs_deflate_gzip_members?(): number;
  opfs_zlib_dictionary_open?(
    id: number,
    suffix: number,
    length: number,
    source: number,
    output: number,
    blocks: number,
  ): number;
  opfs_deflate_open?(format: number, input: number, output: number, blocks: number): number;
  opfs_zlib_dictionary_write_open?: NonNullable<ExportsType["opfs_zlib_dictionary_open"]>;
  opfs_deflate_write_open?(format: number, input: number, output: number, blocks: number): number;
  opfs_deflate_fixed_open?(format: number, input: number, output: number, blocks: number): number;
  opfs_deflate_step?(
    handle: number,
    input: number,
    length: number,
    output: number,
    capacity: number,
    finalInput: number,
    receipt: number,
  ): number;
  opfs_deflate_read?(source: number, size: number, format: number, out: number, length: number): number;
  opfs_deflate_write?(source: number, size: number, format: number, out: number, length: number): number;
  opfs_deflate_fixed_write?(source: number, size: number, format: number, out: number, length: number): number;
  opfs_deflate_fixed_prepare?(source: number, size: number, flags: number, out: number, capacity: number): number;
  opfs_deflate_fixed_dictionary_prepare?(
    source: number,
    size: number,
    flags: number,
    suffix: number,
    suffixLength: number,
    out: number,
    capacity: number,
  ): number;
  opfs_snappy_write_chunk?(strategy: number, source: number, size: number, out: number, capacity: number): number;
  opfs_lzip_member?(source: number, size: number, out: number, length: number): number;
  opfs_lzip_write_member?(source: number, size: number, out: number, capacity: number): number;
  opfs_lzo1x_read?(source: number, size: number, out: number, length: number): number;
  opfs_lzo1x_write?(source: number, size: number, out: number, capacity: number): number;
  opfs_snappy_chunk?(kind: number, body: number, size: number, out: number, length: number): number;
  opfs_binhex_read?(source: number, size: number, offset: number, flags: number, out: number, length: number): number;
  opfs_xar_index?(source: number, size: number, out: number, capacity: number): number;
  opfs_xar_read?(
    source: number,
    size: number,
    path: number,
    pathSize: number,
    offset: bigint,
    out: number,
    length: number,
    flags: number,
    receipt: number,
  ): number;
  opfs_xz_read?(source: number, size: number, offset: bigint, out: number, length: number): number;
  opfs_alloc(length: number): number;
  opfs_free(pointer: number, length: number): void;
  opfs_crc32(pointer: number, length: number, state: number): number;
  opfs_crc64_open(): number;
  opfs_sha256_open(): number;
  opfs_update(handle: number, pointer: number, length: number): number;
  opfs_reset(handle: number): number;
  opfs_finish(handle: number, out: number): number;
  opfs_close(handle: number): number;
  opfs_xxh32_open(): number;
  opfs_lz4_dictionary?(handle: number, operation: number, input: number, length: number): number;
  opfs_lz4_legacy_frame_open?(source: number, output: number, blockBytes: number, blocks: number): number;
  opfs_lz4_legacy_write_open?(source: number, output: number, blocks: number): number;
  opfs_lz4_frame_open?(source: number, output: number, blockBytes: number, blocks: number): number;
  opfs_lz4_frame_step?(
    handle: number,
    input: number,
    length: number,
    output: number,
    capacity: number,
    final: number,
    receipt: number,
  ): number;
  opfs_lz4_frame_offer?(
    handle: number,
    input: number,
    length: number,
    output: number,
    capacity: number,
    final: number,
    grant: number,
    receipt: number,
  ): number;
  opfs_lz4_sequence_open?(source: number, output: number, blockBytes: number, blocks: number, frames: number): number;
  opfs_lz4_sequence_offer?(
    handle: number,
    input: number,
    length: number,
    output: number,
    capacity: number,
    final: number,
    grant: number,
    receipt: number,
  ): number;
  opfs_lz4_mixed_sequence_open?: ExportsType["opfs_lz4_sequence_open"];
  opfs_lz4_mixed_sequence_offer?: ExportsType["opfs_lz4_sequence_offer"];
  opfs_lz4_encode_open?(): number;
  opfs_lz4_encode_dictionary_open?(preset: number, length: number): number;
  opfs_lz4_encode_history?(
    handle: number,
    input: number,
    length: number,
    output: number,
    capacity: number,
    history: number,
    historyLength: number,
  ): number;
  opfs_lz4_encode?(handle: number, input: number, length: number, output: number, capacity: number): number;
  opfs_lz4_legacy_encode?(handle: number, input: number, length: number, output: number, capacity: number): number;
  opfs_lz4_write_dictionary_open?(
    input: number,
    output: number,
    blockBytes: number,
    blocks: number,
    flags: number,
    size: number,
    id: number,
    preset: number,
    length: number,
    workers: number,
  ): number;
  opfs_lz4_write_open?(
    source: number,
    output: number,
    blockBytes: number,
    blocks: number,
    flags: number,
    size: number,
  ): number;
  opfs_lz4_write_step?(
    handle: number,
    input: number,
    length: number,
    output: number,
    capacity: number,
    final: number,
    receipt: number,
  ): number;
  opfs_lz4_measure(pointer: number, length: number, history: number, maximum: number): number;
  opfs_lz4_decode(
    pointer: number,
    length: number,
    history: number,
    historyLength: number,
    out: number,
    outLength: number,
  ): number;
  opfs_bzip_verify_block?(
    table: number,
    position: number,
    origin: number,
    frequencies: number,
    maxSteps: number,
    maxDecoded: number,
    receipt: number,
  ): number;
  opfs_bzip_prepare_open?(maximum: number): number;
  opfs_bzip_prepare_block?(
    handle: number,
    source: number,
    length: number,
    destination: number,
    capacity: number,
    maxSteps: bigint,
  ): number;
  opfs_bzip_stream_open?(limits: number): number;
  opfs_bzip_stream_step?(
    handle: number,
    source: number,
    length: number,
    destination: number,
    capacity: number,
    final: number,
    receipt: number,
  ): number;
  opfs_bzip_write_open?(limits: number): number;
  opfs_bzip_write_step?(
    handle: number,
    source: number,
    length: number,
    destination: number,
    capacity: number,
    final: number,
    receipt: number,
  ): number;
  opfs_bzip_open(blockBytes: number): number;
  opfs_bzip_start(
    handle: number,
    alphabet: number,
    alphabetLength: number,
    selectors: number,
    selectorsLength: number,
    lengths: number,
    lengthsLength: number,
    trees: number,
    origin: number,
  ): number;
  opfs_lzma_open(dictionary: number): number;
  opfs_lzma_call(
    handle: number,
    op: number,
    window: number,
    windowLength: number,
    out: number,
    outLength: number,
    numbers: number,
  ): number;
  opfs_bzip_run(
    handle: number,
    op: number,
    window: number,
    windowLength: number,
    bit: number,
    out: number,
    outLength: number,
    numbers: number,
  ): number;
}
