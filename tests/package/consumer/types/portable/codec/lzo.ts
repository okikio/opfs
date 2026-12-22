import { decodeLzo1x, encodeLzo1x, type Lzo1xReadOptionsType, readLzo1x } from "@okikio/opfs/codec/lzo";
import { createByteSource } from "@okikio/opfs/source";

const packed = encodeLzo1x(Uint8Array.of(0, 128, 255));
const source = createByteSource(packed);
const options: Lzo1xReadOptionsType = { decodedBytes: 3, readBytes: 1 };
const chunks: AsyncIterable<Uint8Array<ArrayBuffer>> = readLzo1x(source, options);
const output: Promise<Uint8Array<ArrayBuffer>> = decodeLzo1x(source, options);
void chunks;
void output;
