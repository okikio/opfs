/** Compile-only buffered Lzip contracts from the installed package. */
import { type LzipBufferedOptionsType, readLzipBuffered } from "@okikio/opfs/archive/lzip";

declare const source: Uint8Array;
const options: LzipBufferedOptionsType = { maxOutputBytes: 47, native: { backend: "pure" } };
const output: Promise<Uint8Array> = readLzipBuffered(source, options);
// @ts-expect-error Buffered decoding accepts bytes, not a ByteSource.
readLzipBuffered({ size: 0, read: () => Promise.resolve(new Uint8Array()) });
void output;
