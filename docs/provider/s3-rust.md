# Read an S3 range through Rust

Use `readS3Range` from `@okikio/opfs/s3/rust` when an application needs an owned, bounded range with its source
revision. Supply the same S3 client you already use and a loaded Node-API, C ABI, or Wasm adapter. The client still owns
the endpoint, signing, credentials, and HTTP retries.

```ts
import { createEmbeddedWasmNative } from "@okikio/opfs/native/embedded";
import { readS3Range } from "@okikio/opfs/s3/rust";

const rust = await createEmbeddedWasmNative();
try {
  const selected = await readS3Range(client, rust, "records/2026.json", 128, 4096);
  console.log(selected.bytes.length, selected.etag);
} finally {
  rust[Symbol.dispose]();
}
```

The operation performs HEAD, then sends an inclusive Range and the strong ETag as If-Match. Rust admits the response
only when the revision, size, reported offsets, and identity encoding agree. A selection that extends beyond the end of
the object stops at EOF. The output becomes visible after the host observes exactly the expected number of bytes and
EOF. A zero-byte read is local and returns an empty array and a null revision. The foreign read profile caps output at
16 MiB. Errors and cancellation retire the response body.
[S3 conditional read behavior](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-reads.html)

Only the bounded metadata frame crosses foreign memory. The TypeScript host moves response chunks into one owned result.
Cargo callers use `opfs_s3::transport::read_range` with a transport that owns its deadline, authentication, and response
cleanup. The crate example supplies curl's established S3 signing on a disposable endpoint. The Rust library has no HTTP
or runtime dependency.

## Upload a known-size stream within a part-body budget

Set `multipart.maxInFlightBytes` on the S3 client and pass the exact source size to `put()`. Set `multipart.native` to
use a loaded Rust backend for the same admission. Earlier backends fall back to TypeScript. For C ABI, open the library
with `{ s3Multipart: true }`.

```ts
const client = createS3Client({
  ...connection,
  partSize: 5 * 1024 * 1024,
  concurrency: 4,
  multipart: { maxInFlightBytes: 10 * 1024 * 1024, native: rust },
});

const receipt = await client.put(key, stream, { size, signal });
```

The client computes the part size, count, and available slots before locking the source. The budget covers active part
bodies, including their retries. The producer and HTTP runtime own their own buffers. The known-size path checks input
against the declared size and waits for an acknowledged completion before returning a receipt. Empty streams use
PutObject. A budgeted nonempty stream uses multipart even when it fits in one part.

On a part or source failure, the client stops input, joins admitted parts, and attempts remote abort. A lost completion
receipt leaves publication uncertain. The client preserves that outcome for inspection. For durable recovery, start with
a [persisted S3 transfer session](../transfer/s3.md), which can use the same planner and establish publication with its
session marker and exact size.
[AWS completion response contract](https://docs.aws.amazon.com/AmazonS3/latest/API/API_CompleteMultipartUpload.html)

Cargo uses `opfs_s3::upload::Plan` and `opfs_s3::put::put` with a stable addressable source and a caller-owned
transport. The synchronous Rust path reuses one part buffer and returns the upload identity when completion is
uncertain. The transport supplies signing, response validation and a separate abort deadline.

## Reproduce the endpoint test

Run `mise run test:silo` on a host with Docker and curl. The task starts a pinned Silo container, checks Cargo and the
JavaScript adapters against its bucket, then stops the container. CI runs this task on Linux x86-64 and ARM64.

To run either consumer against an existing disposable bucket, place a 1 MiB file named `payload` in the bucket for the
Cargo example, where byte `i` is `i % 251`. The Cargo example also writes `cargo-multipart`; use a disposable bucket.
The JavaScript suites each create and remove their own Unicode-keyed object.

```sh
mise run build:native
mise run check:wasm
cargo run --locked -p opfs-s3 --example silo
node --permission '--allow-fs-read=*' --allow-net --allow-addons --allow-ffi tests/native/s3-live.ts
```

Set `OPFS_SILO_CREDENTIALS` to the disposable user and password separated by a colon. Cargo uses `OPFS_SILO_BUCKET_URL`.
The JavaScript suites use `OPFS_SILO_ENDPOINT` and `OPFS_SILO_BUCKET`. On a host without Node's C FFI, build
`tools/native/s3-c-host.c` against the produced library, pass its absolute path as `OPFS_SILO_C_HOST`, and grant
`--allow-child-process` if running Node in permission mode. That C executable covers the ranged-read ABI. Multipart
through the JavaScript C ABI adapter needs a Node build with FFI support.

## Benchmark the ranged read

```sh
node --permission '--allow-fs-read=*' --allow-net --allow-addons --allow-ffi --expose-gc bench/provider/s3-range.bench.ts
```

Mitata expands the backend, artifact, instruction-set, and size parameters and records the timing distribution. Module
loading and fixture upload happen before timing. Each sample includes HEAD, conditional GET, signing, and body
consumption. The separate Silo suite verifies expected bytes and failure behavior. The benchmark measures the same
workload without that assertion work. Development imports use private package subpaths for source, tests, shared
harnesses, and benchmark tooling. Set `BENCH_JSON=1` to use the repository's native Mitata JSON report.

## Initial cross-architecture evidence

Silo release `2026-10-18T00-00-00Z` served loopback requests on native ARM64 macOS and Linux x86-64 under QEMU. The JS
harness used Node 26 on ARM64 and Alpine Node 22 on x86-64. Cargo read through a disposable curl transport. The x86-64 C
ABI path used a dynamically linked C executable for each metadata call. Every adapter checked exact bytes, the EOF
clamp, empty reads, and HTTP 412 after replacing the object between HEAD and GET.

The historical smoke run used 20 timed sequential reads per size after five warmups. The table reports p50 / p95 in
milliseconds. Timing includes HEAD, GET, signing and complete body consumption. Wasm loading happens before measurement.
The Cargo example launches curl for each request, and the x86 C ABI rows include C process startup. QEMU rows describe
the guest and should not be compared with native ARM64 to select an architecture or adapter.

| Adapter                          |   ARM64 4 KiB | ARM64 256 KiB |    x86-64 4 KiB |  x86-64 256 KiB |
| -------------------------------- | ------------: | ------------: | --------------: | --------------: |
| TypeScript client                |   2.13 / 2.75 |   2.89 / 5.80 |   50.83 / 55.90 |   68.30 / 95.28 |
| Cargo and curl                   | 23.87 / 26.25 | 24.63 / 28.70 | 104.14 / 122.70 | 107.41 / 119.43 |
| Node-API                         |   2.08 / 2.59 |   2.41 / 2.88 |   61.64 / 71.97 |  70.80 / 108.97 |
| C ABI                            |   2.23 / 2.87 |   2.35 / 3.11 |  96.30 / 136.55 | 111.41 / 119.85 |
| Raw Wasm scalar                  |   2.56 / 3.49 |   2.46 / 3.43 |   54.56 / 64.18 |   64.31 / 80.24 |
| Uncompressed embedded scalar     |   2.35 / 3.61 |   2.33 / 2.97 |   50.17 / 56.63 |   62.86 / 84.75 |
| Gzip embedded scalar             |   2.07 / 3.32 |   2.39 / 3.11 |   48.65 / 58.00 |   61.98 / 75.42 |
| Raw Wasm SIMD build              |   2.03 / 2.36 |   2.62 / 4.21 |   51.30 / 67.71 |   67.41 / 79.69 |
| Uncompressed embedded SIMD build |   2.08 / 2.63 |   2.94 / 4.98 |   60.77 / 97.07 |  72.28 / 119.76 |
| Gzip embedded SIMD build         |   1.92 / 2.26 |   2.53 / 3.85 |   56.69 / 76.11 |   66.53 / 86.85 |

The S3 work in the Wasm variants runs the same scalar metadata logic. The measurements give no reason to enable a
different S3 ranged-read dispatch policy. Measure budgeted upload separately with `mise run bench:silo`. That run
compares one and two active slots over the same object and includes part formation, signing, transport and completion.
Module loading and fixture setup happen before timing.
