# Read and write raw LZO1X blocks

Use `@okikio/opfs/codec/lzo` when another format tells you where one raw LZO1X block begins and ends. The codec reads
legacy blocks and Linux's version 1 zero-run extension. The encoder writes legacy blocks readable by liblzo2. The `lzop`
file format has a separate header, block lengths, and optional checksums.

```ts
import { decodeLzo1x, encodeLzo1x } from "@okikio/opfs/codec/lzo";
import { createByteSource } from "@okikio/opfs/source";

const plain = new TextEncoder().encode("hello hello hello");
const packed = encodeLzo1x(plain, { maxOutputBytes: 1024 });
const restored = await decodeLzo1x(createByteSource(packed), {
  decodedBytes: plain.length,
  maxOutputBytes: 1024,
});
console.log(new TextDecoder().decode(restored));
```

Use `readLzo1x` for a range source or when decoded bytes should be consumed in chunks. It borrows the source, which must
supply one stable block extent. It reads bounded windows, keeps 64 KiB of history, and yields owned chunks. `readBytes`
controls the input window and `chunkBytes` controls output granularity. Passing a signal interrupts the wait for an
outstanding source request.

Consume the iterator to completion before treating the block as structurally verified. A valid prefix may already have
been emitted when a bad terminal marker or a truncated block is detected. Use `decodeLzo1x` when the result must be
returned only after validation. The buffered result is capped at 64 MiB. Supply the enclosing format's plaintext size as
`decodedBytes` when available. Raw LZO1X has no checksum. The enclosing format owns integrity verification.

## Verify against liblzo2

The tests retain raw bytes from liblzo2 2.10 and reload those files without a native dependency. To regenerate and
verify them on a system with the liblzo2 headers and library, compile the test-only oracle and run the fixture tool. The
tool also decodes OPFS's output using liblzo2. The version 1 fixture exercises the Linux-documented encoding.

```sh
mkdir -p .tmp/lzo
lzo_include=$(pkg-config --variable=includedir lzo2)
lzo_lib=$(pkg-config --variable=libdir lzo2)
cc -std=c11 -I "$lzo_include" tests/fixtures/lzo/oracle.c -L "$lzo_lib" -llzo2 -o .tmp/lzo/oracle
node tests/fixtures/lzo/prepare.ts .tmp/lzo/oracle
```

Pass `--write` as the last argument to regenerate the retained fixture bytes.

[Linux LZO format notes](https://www.kernel.org/doc/html/latest/staging/lzo.html)
