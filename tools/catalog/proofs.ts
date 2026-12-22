/** Maintained commands that exercise specific operations in the matrix. @module */
import type { LaneType } from "./matrix.ts";

type CommandType = readonly [program: string, ...args: string[]];
export interface ProofType {
  readonly id: string;
  readonly records: readonly string[];
  readonly lanes: readonly LaneType[];
  readonly scope: string;
  /** Narrow proof that leaves part of the catalog operation open in this lane. */
  readonly component?: true;
  readonly commands: readonly CommandType[];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly prerequisite?: CommandType;
}

const xz = ["compression-xz", "codec-xz"];
const deflate = [
  "compression-deflate",
  "codec-deflate",
  "compression-zlib",
  "codec-zlib",
  "compression-gzip",
  "codec-gzip",
];
const silo = ["amazon-s3"];
const deliveries = ["raw", "inline", "gzip"] as const;

const wasm = <Flags extends `simd${0 | 1}_workers${0 | 1}_threads${0 | 1}`>(flags: Flags[]) =>
  deliveries.flatMap((delivery) => flags.map((feature) => `wasm_${delivery}_${feature}` as const));

function restricted(
  id: string,
  records: readonly string[],
  scope: string,
  ...suites: string[]
): ProofType {
  return {
    id,
    records,
    scope: `${scope} Node with no Wasm, workers, shared memory, host compression, network or native addon access.`,
    lanes: ["ts_direct"],
    commands: [[
      "node",
      "--permission",
      "--allow-fs-read=*",
      "--import",
      "./harness/restricted.ts",
      "--test",
      "--test-isolation=none",
      ...suites,
    ]],
  };
}

function nativeXz(id: string, lane: LaneType, features: string): ProofType {
  return {
    id,
    records: xz,
    lanes: [lane],
    scope: `Cargo indexed LZMA2 range and corruption checks with ${features} on the current CPU.`,
    commands: [[
      "cargo",
      "test",
      "--locked",
      "-p",
      "opfs-core",
      "--no-default-features",
      "--features",
      features,
      "--lib",
      "xz::tests",
    ]],
  };
}

/** Ordered by the existing XZ and S3 slices, prerequisite codecs, and archive readers. */
export const proofs: readonly ProofType[] = [
  restricted(
    "xz-ts",
    xz,
    "Indexed LZMA2 ranges, integrity receipts, and refusal of unsupported framing.",
    "tests/archive/xz.test.ts",
  ),
  nativeXz("xz-cargo", "cargo_scalar", "alloc"),
  nativeXz("xz-native-simd", "native_simd", "native-simd"),
  nativeXz("xz-native-threads", "native_threads", "threads"),
  nativeXz("xz-native-simd-threads", "native_simd_threads", "native-simd,threads"),
  {
    id: "xz-wasi",
    records: xz,
    lanes: ["wasi_host"],
    scope: "Cargo indexed XZ range and corruption tests compiled to wasm32-wasip1 and executed in Node WASI Preview 1.",
    commands: [["node", "tools/catalog/wasi.ts", "alloc", "xz::tests"]],
  },
  {
    id: "xz-native-bindings",
    records: xz,
    lanes: ["c_abi", "napi_rs"],
    scope: "Selected XZ ranges through the freshly built C ABI library and Node-API addon on the current Node host.",
    commands: [
      ["mise", "run", "build:native"],
      ["node", "--experimental-ffi", "--test", "tests/native/ffi.native.test.ts", "tests/native/addon.native.test.ts"],
    ],
    env: { OPFS_NATIVE_DIR: undefined },
  },
  {
    id: "xz-wasm",
    records: xz,
    lanes: wasm(["simd0_workers0_threads0", "simd1_workers0_threads0"]),
    scope:
      "Node instantiates checked-in raw, inline and gzip artifacts and compares selected XZ ranges for both instruction sets.",
    commands: [["node", "--test", "tests/native/xz.test.ts"]],
  },
  {
    id: "xz-browser-workers",
    records: xz,
    lanes: ["ts_transfer_workers", "ts_sab_workers", ...wasm(["simd0_workers1_threads0", "simd1_workers1_threads0"])],
    scope:
      "Playwright projects exercise clone, transfer, binary strings and SharedArrayBuffer transport with independent TypeScript or Wasm workers.",
    commands: [["mise", "run", "test:browser", "--", "xz.spec.ts"]],
  },
  {
    id: "xz-browser-shared-wasm",
    records: xz,
    lanes: wasm(["simd0_workers1_threads1", "simd1_workers1_threads1"]),
    scope:
      "Indexed XZ range reads through the public shared-memory Worker batch and its underlying ABI. Exercises the selected check profiles with raw and embedded scalar and SIMD builds, verified output, cancellation and timeout.",
    commands: [
      ["mise", "run", "check:wasm", "--", "--shared"],
      ["mise", "run", "test:browser", "--", "xz-shared.spec.ts"],
    ],
    env: { OPFS_TEST_XZ_SHARED: "1" },
  },
  {
    ...restricted(
      "s3-ts-contract",
      silo,
      "Selected S3 object semantics with an injected fixture Fetch implementation.",
      "tests/backend/s3/objects.test.ts",
    ),
    component: true,
  },
  {
    id: "gzip-concatenated-browser",
    records: ["codec-gzip", "compression-gzip"],
    lanes: ["ts_direct"],
    component: true,
    scope: "Portable gzip decodes and validates two independent gzip members in Chromium, Firefox and WebKit.",
    commands: [["mise", "run", "test:browser", "--", "deflate.spec.ts", "--grep", "two members"]],
  },
  {
    ...restricted(
      "gzip-block-budget-portable",
      ["codec-gzip", "compression-gzip", "codec-deflate", "compression-deflate", "codec-zlib", "compression-zlib"],
      "An explicit block limit counts empty blocks across gzip members and applies to raw and zlib streams. Producer splits do not change the count.",
      "tests/codec/gzip.test.ts",
    ),
    component: true,
  },
  {
    id: "gzip-block-budget-rust-and-bindings",
    records: ["codec-gzip", "compression-gzip"],
    lanes: [
      "cargo_scalar",
      "wasi_host",
      "c_abi",
      "napi_rs",
      ...wasm(["simd0_workers0_threads0", "simd1_workers0_threads0"]),
    ],
    component: true,
    scope:
      "Cargo and WASI check cumulative gzip block admission. C ABI, Node-API and private Wasm stream tests refuse a second empty member when the caller budgets one block.",
    commands: [
      ["cargo", "test", "--locked", "-p", "opfs-core", "--features", "alloc", "gzip_members"],
      ["node", "tools/catalog/wasi.ts", "alloc", "gzip_members"],
      ["mise", "run", "build:native"],
      [
        "node",
        "--experimental-ffi",
        "--test",
        "--test-name-pattern=decodes exact buffered raw, zlib and gzip streams",
        "tests/native/addon.native.test.ts",
        "tests/native/ffi.native.test.ts",
      ],
      ["node", "--test", "tests/native/deflate.test.ts"],
    ],
  },
  {
    id: "gzip-block-budget-workers",
    records: ["codec-gzip", "compression-gzip"],
    lanes: [
      "ts_transfer_workers",
      "ts_sab_workers",
      ...wasm([
        "simd0_workers1_threads0",
        "simd1_workers1_threads0",
        "simd0_workers1_threads1",
        "simd1_workers1_threads1",
      ]),
    ],
    component: true,
    scope:
      "Browser Worker tests carry the same block budget through transferred input, ordinary shared buffers and imported shared Wasm memory, including raw and embedded scalar and SIMD artifacts.",
    commands: [["mise", "run", "test:browser", "--", "deflate.spec.ts", "shared-inflate.spec.ts"]],
  },
  {
    ...restricted(
      "zlib-ts",
      ["compression-zlib", "codec-zlib", "compression-deflate", "codec-deflate"],
      "Raw DEFLATE and zlib decode with exact EOF, window limits, explicit zlib dictionaries, Adler32, and compressed TAR scans. Fixed zlib writes with a preset dictionary match independent zlib decoding.",
      "tests/codec/zlib.test.ts",
    ),
    component: true,
  },
  {
    id: "s3-silo-range",
    component: true,
    records: silo,
    lanes: [
      "ts_direct",
      "cargo_scalar",
      "c_abi",
      "napi_rs",
      ...wasm(["simd0_workers0_threads0", "simd1_workers0_threads0"]),
    ],
    scope:
      "Revision-bound range reads and known-size multipart upload readback against disposable Silo. TypeScript and Rust planners retain scalar metadata logic. AWS and other endpoints need separate provider evidence.",
    commands: [["mise", "run", "test:silo"]],
    prerequisite: ["docker", "info", "--format", "{{.ServerVersion}}"],
  },
  {
    ...restricted(
      "s3-multipart-ts",
      silo,
      "Known-size part limits, one-slot streamed admission, ambiguous completion, and restart reconciliation.",
      "tests/backend/s3/multipart-budget.test.ts",
      "tests/backend/s3/transfer.test.ts",
    ),
    component: true,
  },
  {
    id: "s3-multipart-wasi",
    records: silo,
    lanes: ["wasi_host"],
    component: true,
    scope:
      "Node WASI Preview 1 runs the Rust multipart planner and upload lifecycle with a deterministic borrowed transport.",
    commands: [["node", "tools/catalog/wasi.ts", "-", "multipart", "opfs-s3"]],
  },
  restricted(
    "lz4-ts",
    ["compression-lz4", "codec-lz4"],
    "Selected LZ4 frames and modern/skippable sequences with block, history and aggregate work checks.",
    "tests/codec/lz4.test.ts",
  ),
  restricted(
    "lz4-write-ts",
    ["compression-lz4", "codec-lz4"],
    "The modern writer emits deterministic independent compressed or stored blocks and applies cumulative admission.",
    "tests/codec/lz4-write.test.ts",
  ),
  {
    id: "lz4-write-interop",
    records: ["compression-lz4", "codec-lz4"],
    lanes: ["ts_direct"],
    component: true,
    scope:
      "The pure TypeScript writer produces independent compressed and stored modern LZ4 blocks. The host-free cases check deterministic boundaries and work admission; liblz4 separately decodes every header block extent and both encoding strategies.",
    commands: [
      ["mise", "run", "test:node", "--", "tests/codec/lz4-write.test.ts"],
      ["mise", "run", "test:interop", "--", "tests/codec/lz4-write.consumer.test.ts"],
      ["mise", "run", "test:browser", "--", "lz4-write.spec.ts"],
    ],
  },
  {
    id: "lz4-dictionary-write-portable",
    records: ["compression-lz4", "codec-lz4"],
    lanes: ["ts_direct", "ts_transfer_workers", "ts_sab_workers"],
    component: true,
    scope:
      "Liblz4 decodes portable tagged, untagged and zero-ID writer outputs. Real browser Workers verify exact frame parity and accept one preset snapshot per active slot for each JavaScript buffer transport.",
    commands: [
      ["mise", "run", "test:interop", "--", "tests/codec/lz4-write.consumer.test.ts"],
      ["mise", "run", "test:browser", "--", "lz4-write.spec.ts", "--grep", "install preset history"],
    ],
  },
  ...([
    ["cargo_scalar", "--no-default-features"],
    ["native_threads", "--features=threads"],
    ["native_simd_threads", "--features=threads,native-simd"],
  ] as const).map(([lane, features]): ProofType => ({
    id: `lz4-dictionary-write-${lane.replaceAll("_", "-")}`,
    records: ["compression-lz4", "codec-lz4"],
    lanes: [lane],
    component: true,
    scope:
      "The independent Rust dictionary writer reproduces the liblz4-verified wire corpus through bounded spans. The threaded profiles also match serial output across full and partial batches.",
    commands: [["cargo", "test", "--locked", "-p", "opfs-core", features, "--lib", "lz4_dictionary_writer"]],
  })),
  {
    id: "lz4-dictionary-write-wasi",
    records: ["compression-lz4", "codec-lz4"],
    lanes: ["wasi_host"],
    component: true,
    scope: "WASI Preview 1 executes preset-aware Rust writes and checks wire parity and cross-boundary matches.",
    commands: [["node", "tools/catalog/wasi.ts", "alloc", "lz4_dictionary_writer"]],
  },
  {
    id: "lz4-write-workers",
    records: ["compression-lz4", "codec-lz4"],
    lanes: ["ts_transfer_workers", "ts_sab_workers"],
    component: true,
    scope:
      "The TypeScript writer preserves frame bytes with both Worker buffer transports. Chromium, Firefox and WebKit receive replies out of order. Runtime checks cover source backpressure, shared budget refusal, timeouts and cancellation.",
    commands: [
      ["mise", "run", "test:node", "--", "tests/codec/lz4-write-parallel.test.ts"],
      ["mise", "run", "test:deno", "--", "tests/codec/lz4-write-parallel.test.ts"],
      ["mise", "run", "test:bun", "--", "tests/codec/lz4-write-parallel.test.ts"],
      ["mise", "run", "test:browser", "--", "lz4-write.spec.ts", "--grep", "typescript"],
    ],
  },
  {
    id: "lz4-write-private-wasm-workers",
    records: ["compression-lz4", "codec-lz4"],
    lanes: wasm(["simd0_workers1_threads0", "simd1_workers1_threads0"]),
    component: true,
    scope:
      "Private raw, inline and gzip-embedded Wasm matchers emit the same compressed and stored frame bytes with transferable input or ordinary shared buffers. Chromium, Firefox and WebKit hold the first reply until the second arrives, then validate ordered publication and cleanup.",
    commands: [
      ["cargo", "test", "--locked", "-p", "opfs-wasm", "lz4_block_writer"],
      ["mise", "run", "check:wasm"],
      [
        "mise",
        "run",
        "test:browser",
        "--",
        "lz4-write.spec.ts",
        "--grep",
        "write Workers",
        "--grep-invert",
        "typescript",
      ],
    ],
  },
  {
    id: "lz4-write-shared-wasm-workers",
    records: ["compression-lz4", "codec-lz4"],
    lanes: wasm(["simd0_workers1_threads1", "simd1_workers1_threads1"]),
    component: true,
    scope:
      "Dedicated Workers reuse disjoint match tables and spans in one shared Wasm arena. Chromium, Firefox and WebKit cover raw and embedded scalar and SIMD forms, larger-than-initial arenas, out-of-order replies, stored fallback, budget refusal and retirement.",
    commands: [
      ["cargo", "test", "--locked", "-p", "opfs-wasm", "lz4_block_writer_span"],
      ["mise", "run", "check:wasm", "--", "--shared"],
      ["mise", "run", "test:browser", "--", "shared-lz4-write.spec.ts"],
    ],
  },
  ...([
    ["native_threads", "threads"],
    ["native_simd_threads", "threads,native-simd"],
  ] as const).map(([lane, features]): ProofType => ({
    id: `lz4-write-${lane.replaceAll("_", "-")}`,
    records: ["compression-lz4", "codec-lz4"],
    lanes: [lane],
    component: true,
    scope:
      "Cargo writes buffered frames with one candidate per Worker and exact output charging. The tests compare independent fixtures and repeated lanes against the sequential writer and cover late output refusal, size checks and Worker bounds.",
    commands: [["cargo", "test", "--locked", "-p", "opfs-core", "--features", features, "lz4_writer_parallel"]],
  })),
  ...([
    ["native_threads", "threads"],
    ["native_simd_threads", "threads,native-simd"],
  ] as const).map(([lane, features]): ProofType => ({
    id: `lz4-write-incremental-${lane.replaceAll("_", "-")}`,
    records: ["compression-lz4", "codec-lz4"],
    lanes: [lane],
    component: true,
    scope:
      "Cargo stages up to one independent batch across bounded read and write spans. Fixtures check exact frame bytes, scope-local joins, repeated lane reuse, empty offers, withheld output capacity, terminal EOF mismatches and cumulative packet limits.",
    commands: [[
      "cargo",
      "test",
      "--locked",
      "-p",
      "opfs-core",
      "--features",
      features,
      "lz4_writer_parallel_incremental",
    ]],
  })),
  {
    id: "lz4-write-cargo",
    records: ["compression-lz4", "codec-lz4"],
    lanes: ["cargo_scalar"],
    component: true,
    scope:
      "A Rust frame writer uses borrowed scratch with no allocation feature. Its deterministic frames match the TypeScript and liblz4 fixtures across transport partitions.",
    commands: [[
      "cargo",
      "test",
      "--locked",
      "-p",
      "opfs-core",
      "--no-default-features",
      "--lib",
      "lz4_writer",
    ]],
  },
  {
    id: "lz4-write-native-simd",
    records: ["compression-lz4", "codec-lz4"],
    lanes: ["native_simd"],
    component: true,
    scope:
      "The Rust writer uses platform SIMD for match extension where enabled, with byte-for-byte parity across alignments and short tails.",
    commands: [[
      "cargo",
      "test",
      "--locked",
      "-p",
      "opfs-core",
      "--features",
      "native-simd",
      "--lib",
      "lz4_writer",
    ]],
  },
  ...([["scalar", "-simd128"], ["simd", "+simd128"]] as const).map(([profile, target]): ProofType => ({
    id: `lz4-write-wasi-${profile}`,
    records: ["compression-lz4", "codec-lz4"],
    lanes: ["wasi_host"],
    component: true,
    scope:
      `Node WASI Preview 1 executes the Rust borrowed and owned independent-frame writer with ${target} and validates exact bytes.`,
    commands: [["node", "tools/catalog/wasi.ts", "alloc", "lz4_writer"]],
    env: { RUSTFLAGS: `-C target-feature=${target}` },
  })),
  {
    id: "lz4-write-native",
    records: ["compression-lz4", "codec-lz4"],
    lanes: ["c_abi", "napi_rs"],
    component: true,
    scope:
      "Opt-in C ABI and Node-API write independent modern frames from bounded spans. The managed facade verifies byte parity, aggregate receipts, shared budgets and retirement.",
    commands: [
      ["cargo", "test", "--locked", "-p", "opfs-ffi", "--lib", "lz4_writer_ffi"],
      ["mise", "run", "build:native"],
      [
        "node",
        "--experimental-ffi",
        "--test",
        "--test-name-pattern",
        "writes native LZ4 frames",
        "tests/native/ffi.native.test.ts",
        "tests/native/addon.native.test.ts",
      ],
    ],
    env: { OPFS_NATIVE_DIR: undefined },
  },
  {
    id: "lz4-write-native-thread-bindings",
    records: ["compression-lz4", "codec-lz4"],
    lanes: ["c_abi", "napi_rs"],
    component: true,
    scope:
      "The C ABI and Node-API write complete LZ4 frames on native threads. They match portable frame bytes and receipts under bounded capacities, protect failure receipts, and handle borrowed input without exposing concurrent access to JavaScript.",
    commands: [
      ["mise", "run", "build:native"],
      ["cargo", "test", "--locked", "-p", "opfs-ffi", "lz4_writer_parallel_ffi"],
      [
        "node",
        "--experimental-ffi",
        "--test",
        "--test-name-pattern",
        "writes native LZ4 frames on threads",
        "tests/native/ffi.native.test.ts",
        "tests/native/addon.native.test.ts",
      ],
    ],
  },
  {
    id: "lz4-write-incremental-thread-bindings",
    records: ["compression-lz4", "codec-lz4"],
    lanes: ["c_abi", "napi_rs"],
    component: true,
    scope:
      "The C ABI and Node-API expose the scoped incremental writer through the ordinary LZ4 stream entry point. The fixtures check exact frame bytes, short transport spans, cancellation, budget failure and the C registry close race.",
    commands: [
      ["mise", "run", "build:native"],
      ["cargo", "test", "--locked", "-p", "opfs-ffi", "lz4_writer_threaded_ffi"],
      [
        "node",
        "--experimental-ffi",
        "--test",
        "--test-name-pattern",
        "writes native LZ4 spans on threads",
        "tests/native/ffi.native.test.ts",
        "tests/native/addon.native.test.ts",
      ],
    ],
  },
  {
    id: "lz4-write-wasm",
    records: ["compression-lz4", "codec-lz4"],
    lanes: wasm(["simd0_workers0_threads0", "simd1_workers0_threads0"]),
    component: true,
    scope:
      "The private raw, inline and gzip Wasm writer matches portable wire bytes and receipts. Browser cases execute both instruction sets through the public native stream.",
    commands: [
      ["mise", "run", "check:wasm"],
      ["node", "--test", "tests/native/lz4-write.test.ts"],
      ["mise", "run", "test:browser", "--", "lz4-write.spec.ts"],
    ],
  },
  {
    id: "lz4-dictionary-write-native",
    records: ["compression-lz4", "codec-lz4"],
    lanes: ["c_abi", "napi_rs"],
    component: true,
    scope:
      "The C ABI and Node-API use preset history in serial and native-threaded independent frames. Tagged, zero and untagged streams match portable bytes after the caller overwrites its original preset.",
    commands: [
      ["mise", "run", "build:native"],
      [
        "node",
        "--experimental-ffi",
        "--test",
        "--test-name-pattern",
        "writes dictionary frames",
        "tests/native/ffi.native.test.ts",
        "tests/native/addon.native.test.ts",
      ],
    ],
    env: { OPFS_NATIVE_DIR: undefined },
  },
  {
    id: "lz4-dictionary-write-wasm-bindings",
    records: ["compression-lz4", "codec-lz4"],
    lanes: [
      ...wasm(["simd0_workers0_threads0", "simd1_workers0_threads0"]),
      ...wasm([
        "simd0_workers1_threads0",
        "simd1_workers1_threads0",
        "simd0_workers1_threads1",
        "simd1_workers1_threads1",
      ]),
    ],
    component: true,
    scope:
      "Independent dictionary frames match portable output through private whole-frame Wasm, private Wasm Workers and shared Wasm Workers. Browser tests verify that shared lanes use one intact preset outside all writable ranges.",
    commands: [
      ["mise", "run", "check:wasm"],
      ["mise", "run", "check:wasm", "--", "--shared"],
      ["node", "--test", "--test-name-pattern", "writes dictionary frames", "tests/native/lz4-write.test.ts"],
      ["mise", "run", "test:browser", "--", "lz4-write.spec.ts", "shared-lz4-write.spec.ts"],
    ],
  },
  {
    id: "lz4-legacy-portable",
    records: ["compression-lz4", "codec-lz4"],
    lanes: ["ts_direct"],
    component: true,
    scope:
      "Reads and writes one legacy LZ4 frame, with independent 8 MiB blocks, a legal literal fallback, and EOF completion. Tests exchange empty, short and multi-block frames with liblz4 and exercise bad boundaries and cancellation.",
    commands: [
      ["node", "--test", "tests/codec/lz4-legacy.test.ts"],
      ["mise", "run", "test:interop", "--", "tests/codec/lz4-write.consumer.test.ts"],
      ["mise", "run", "test:browser", "--", "lz4-write.spec.ts", "--grep", "legacy LZ4"],
    ],
  },
  {
    id: "lz4-legacy-cargo",
    records: ["compression-lz4", "codec-lz4"],
    lanes: ["cargo_scalar"],
    component: true,
    scope:
      "Caller-owned Rust spans read and write single legacy frames over split inputs and outputs. An opt-in CLI test exchanges empty, short and multi-block frames with independent liblz4.",
    commands: [
      ["cargo", "test", "--locked", "-p", "opfs-core", "--no-default-features", "--lib", "lz4_legacy"],
      [
        "cargo",
        "test",
        "--locked",
        "-p",
        "opfs-core",
        "--no-default-features",
        "--lib",
        "lz4_legacy_exchanges_frames_with_reference_cli",
        "--",
        "--ignored",
      ],
    ],
  },
  ...([
    ["native_threads", "threads"],
    ["native_simd_threads", "threads,native-simd"],
  ] as const).map(([lane, features]): ProofType => ({
    id: `lz4-legacy-${lane.replaceAll("_", "-")}`,
    records: ["compression-lz4", "codec-lz4"],
    lanes: [lane],
    component: true,
    scope:
      "Scoped Cargo workers encode and decode complete legacy frames with a compressed full block, a literal full block and a short tail. Exact frame bytes match the serial writer and short destinations fail.",
    commands: [["cargo", "test", "--locked", "-p", "opfs-core", "--features", features, "--lib", "lz4_legacy"]],
  })),
  ...([false, true] as const).map((simd): ProofType => ({
    id: `lz4-legacy-wasi-${simd ? "simd" : "scalar"}`,
    records: ["compression-lz4", "codec-lz4"],
    lanes: ["wasi_host"],
    component: true,
    scope:
      "WASI Preview 1 executes the borrowed legacy reader and writer at an 8 MiB block boundary, verifies literal extension bytes and rejects truncated framing and exceeded budgets.",
    commands: [["node", "tools/catalog/wasi.ts", simd ? "native-simd" : "-", "lz4_legacy"]],
    env: { RUSTFLAGS: simd ? "-C target-feature=+simd128" : undefined },
  })),
  {
    id: "lz4-legacy-read-block-kernels",
    records: ["compression-lz4", "codec-lz4"],
    lanes: ["c_abi", "napi_rs", ...wasm(["simd0_workers0_threads0", "simd1_workers0_threads0"])],
    component: true,
    scope:
      "The legacy parser admits blocks in TypeScript and verifies an 8 MiB block and short tail through the C ABI, Node-API, and scalar and SIMD raw and embedded Wasm block decoders.",
    commands: [
      ["mise", "run", "build:native"],
      [
        "node",
        "--experimental-ffi",
        "--test",
        "--test-name-pattern",
        "reads legacy LZ4 frames",
        "tests/native/addon.native.test.ts",
        "tests/native/ffi.native.test.ts",
        "tests/native/lz4-write.test.ts",
      ],
    ],
    env: { OPFS_NATIVE_DIR: undefined },
  },
  {
    id: "lz4-mixed-sequence-native",
    records: ["compression-lz4", "codec-lz4"],
    lanes: ["c_abi", "napi_rs", ...wasm(["simd0_workers0_threads0", "simd1_workers0_threads0"])],
    component: true,
    scope:
      "Whole-sequence sessions admit an 8 MiB legacy block, preserve exact grants and separate counts, and resolve modern dictionary requests between legacy members. The C ABI test also checks old and mixed receipt widths.",
    commands: [
      ["cargo", "test", "--locked", "-p", "opfs-ffi", "lz4_sequence_ffi_checks_receipt_profile_before_writing"],
      ["mise", "run", "build:native"],
      [
        "node",
        "--experimental-ffi",
        "--test",
        "tests/native/addon.native.test.ts",
        "tests/native/ffi.native.test.ts",
        "tests/native/lz4-frame.test.ts",
      ],
    ],
    env: { OPFS_NATIVE_DIR: undefined },
  },
  {
    id: "lz4-mixed-sequence-worker-sessions",
    records: ["compression-lz4", "codec-lz4"],
    lanes: wasm([
      "simd0_workers1_threads0",
      "simd1_workers1_threads0",
      "simd0_workers1_threads1",
      "simd1_workers1_threads1",
    ]),
    component: true,
    scope:
      "Browser Workers own mixed Rust sequences in private Wasm using transfer or ordinary shared buffers, and in imported shared Wasm. The shared session admits a legacy block beyond the modern ceiling followed by a compressed modern member.",
    commands: [[
      "mise",
      "run",
      "test:browser",
      "--",
      "lz4-frame.spec.ts",
      "shared-lz4-legacy.spec.ts",
      "--grep",
      "mixed LZ4",
    ]],
  },
  {
    id: "lz4-mixed-sequence-ts",
    records: ["compression-lz4", "codec-lz4"],
    lanes: ["ts_direct"],
    component: true,
    scope: "Portable mixed LZ4 streams preserve boundaries and aggregate admission without Wasm or Worker globals.",
    commands: [[
      "node",
      "--permission",
      "--allow-fs-read=*",
      "--import",
      "./harness/restricted.ts",
      "--test",
      "--test-isolation=none",
      "tests/codec/lz4-legacy.test.ts",
    ]],
  },
  {
    id: "lz4-mixed-sequence-workers",
    records: ["compression-lz4", "codec-lz4"],
    lanes: [
      "ts_transfer_workers",
      "ts_sab_workers",
      ...wasm([
        "simd0_workers1_threads0",
        "simd1_workers1_threads0",
        "simd0_workers1_threads1",
        "simd1_workers1_threads1",
      ]),
    ],
    component: true,
    scope:
      "One Worker slot decodes a legacy packet larger than the modern span limit followed by a compressed modern member. Private Wasm uses transfer and ordinary shared buffers. Shared Wasm reuses imported linear memory.",
    commands: [["mise", "run", "test:browser", "--", "shared-lz4-legacy.spec.ts", "--grep", "mixed LZ4"]],
  },
  {
    id: "lz4-mixed-sequence-cargo",
    records: ["compression-lz4", "codec-lz4"],
    lanes: ["cargo_scalar", "wasi_host"],
    component: true,
    scope: "Borrowed spans verify mixed LZ4 sizes, exact block grants, every input split and cumulative receipts.",
    commands: [
      ["cargo", "test", "--locked", "-p", "opfs-core", "lz4_mixed_sequence"],
      ["node", "tools/catalog/wasi.ts", "-", "lz4_mixed_sequence"],
    ],
  },
  {
    id: "lz4-mixed-sequence-wasi-simd",
    records: ["compression-lz4", "codec-lz4"],
    lanes: ["wasi_host"],
    component: true,
    scope: "The same mixed sequence borrow and admission tests execute with Wasm SIMD under Node WASI Preview 1.",
    commands: [["node", "tools/catalog/wasi.ts", "-", "lz4_mixed_sequence"]],
    env: { RUSTFLAGS: "-C target-feature=+simd128" },
  },
  {
    id: "lz4-legacy-shared-wasm",
    records: ["compression-lz4", "codec-lz4"],
    lanes: [...wasm(["simd0_workers1_threads1", "simd1_workers1_threads1"])],
    component: true,
    scope:
      "Imported shared Wasm memory supports legacy block writing and reading plus whole-frame reading. Browser tests cover disjoint lanes, literal payloads larger than 8 MiB, decoded admission, retirement, and portable wire parity for raw and embedded scalar and SIMD artifacts.",
    commands: [
      ["mise", "run", "check:wasm", "--", "--shared"],
      ["cargo", "test", "--locked", "-p", "opfs-wasm", "--lib", "legacy_lz4_span"],
      ["mise", "run", "test:browser", "--", "shared-lz4-legacy.spec.ts"],
    ],
  },
  {
    id: "lz4-legacy-dedicated-workers",
    records: ["compression-lz4", "codec-lz4"],
    lanes: ["ts_transfer_workers", "ts_sab_workers", ...wasm(["simd0_workers1_threads0", "simd1_workers1_threads0"])],
    component: true,
    scope:
      "Dedicated Workers write and read full legacy blocks using transferable bytes or ordinary shared buffers, including literal input whose compressed extent exceeds 8 MiB. Browsers cover portable TypeScript and all six private Wasm deliveries, with reordered replies and real Worker cancellation.",
    commands: [
      ["node", "--test", "tests/codec/lz4-parallel.test.ts", "tests/codec/lz4-write-parallel.test.ts"],
      ["mise", "run", "check:wasm"],
      ["mise", "run", "test:browser", "--", "lz4-legacy.spec.ts"],
    ],
  },
  {
    id: "lz4-legacy-buffered-native",
    records: ["compression-lz4", "codec-lz4"],
    lanes: ["c_abi", "napi_rs"],
    component: true,
    scope:
      "The buffered C ABI and Node-API operations match complete portable legacy frames with four full blocks. Tests cover empty and short frames, literal fallback, insufficient output capacity, block limits, and receipts that stay untouched after a failed C ABI call.",
    commands: [
      ["mise", "run", "build:native"],
      ["cargo", "test", "--locked", "-p", "opfs-ffi", "--features", "threads", "--lib", "lz4_legacy_parallel"],
      [
        "node",
        "--experimental-ffi",
        "--test",
        "--test-name-pattern",
        "buffered legacy LZ4",
        "tests/native/addon.native.test.ts",
        "tests/native/ffi.native.test.ts",
      ],
    ],
    env: { OPFS_NATIVE_DIR: undefined },
  },
  {
    id: "lz4-legacy-whole-frame-bindings",
    records: ["compression-lz4", "codec-lz4"],
    lanes: ["c_abi", "napi_rs", ...wasm(["simd0_workers0_threads0", "simd1_workers0_threads0"])],
    component: true,
    scope:
      "Native legacy stream sessions own framing, emit portable-equivalent bytes, admit a full 8 MiB block and reject a smaller local or shared limit before publishing output. Tests cover Node-API, C ABI and all private scalar and SIMD Wasm deliveries.",
    commands: [
      ["mise", "run", "build:native"],
      ["mise", "run", "check:wasm"],
      [
        "node",
        "--experimental-ffi",
        "--test",
        "--test-name-pattern",
        "uses native legacy LZ4 whole-frame",
        "tests/native/addon.native.test.ts",
        "tests/native/ffi.native.test.ts",
        "tests/native/lz4-write.test.ts",
      ],
      ["mise", "run", "test:browser", "--", "lz4-write.spec.ts", "--grep", "legacy LZ4"],
    ],
    env: { OPFS_NATIVE_DIR: undefined },
  },
  {
    id: "lz4-preset-write-buffered-native",
    records: ["compression-lz4", "codec-lz4"],
    lanes: ["c_abi", "napi_rs"],
    component: true,
    scope:
      "Buffered C ABI and Node-API writers match portable frames with out-of-band and tagged presets in independent and linked mode. Checks cover a shared preset, window truncation, and exhausted destination capacity.",
    commands: [
      ["mise", "run", "build:native"],
      [
        "node",
        "--experimental-ffi",
        "--test",
        "--test-name-pattern",
        "writes buffered LZ4 preset frames",
        "tests/native/addon.native.test.ts",
        "tests/native/ffi.native.test.ts",
      ],
    ],
    env: { OPFS_NATIVE_DIR: undefined },
  },
  {
    id: "lz4-linked-write-portable",
    records: ["compression-lz4", "codec-lz4"],
    lanes: ["ts_direct", "ts_transfer_workers", "ts_sab_workers"],
    component: true,
    scope:
      "Liblz4 decodes linked output after a stored predecessor and with an initial preset. Browser workers carry the previous plaintext window in both buffer transports and match serial bytes.",
    commands: [
      ["mise", "run", "test:interop", "--", "tests/codec/lz4-write.consumer.test.ts"],
      ["mise", "run", "test:browser", "--", "lz4-write.spec.ts", "--grep", "Workers write linked"],
    ],
  },
  ...([
    ["cargo_scalar", "--no-default-features"],
    ["native_threads", "--features=threads"],
    ["native_simd_threads", "--features=threads,native-simd"],
  ] as const).map(([lane, features]): ProofType => ({
    id: `lz4-linked-write-${lane.replaceAll("_", "-")}`,
    records: ["compression-lz4", "codec-lz4"],
    lanes: [lane],
    component: true,
    scope: "Bounded Rust writers retain stored plaintext and distinguish the first preset from later windows.",
    commands: [["cargo", "test", "--locked", "-p", "opfs-core", features, "--lib", "lz4_writer_linked"]],
  })),
  {
    id: "lz4-linked-write-wasi",
    records: ["compression-lz4", "codec-lz4"],
    lanes: ["wasi_host"],
    component: true,
    scope: "WASI Preview 1 executes the linked writer and verifies the previous stored block is required.",
    commands: [["node", "tools/catalog/wasi.ts", "alloc", "lz4_writer_linked"]],
  },
  {
    id: "lz4-linked-write-native-wasm",
    records: ["compression-lz4", "codec-lz4"],
    lanes: [
      "c_abi",
      "napi_rs",
      ...wasm([
        "simd0_workers0_threads0",
        "simd1_workers0_threads0",
        "simd0_workers1_threads0",
        "simd1_workers1_threads0",
        "simd0_workers1_threads1",
        "simd1_workers1_threads1",
      ]),
    ],
    component: true,
    scope:
      "Linked native whole-frame, buffered, and Worker writers match portable output across batch boundaries, with separate history for shared Wasm lanes.",
    commands: [
      ["mise", "run", "build:native"],
      ["mise", "run", "check:wasm"],
      ["mise", "run", "check:wasm", "--", "--shared"],
      [
        "node",
        "--experimental-ffi",
        "--test",
        "--test-name-pattern",
        "writes linked frames",
        "tests/native/ffi.native.test.ts",
        "tests/native/addon.native.test.ts",
        "tests/native/lz4-write.test.ts",
      ],
      ["mise", "run", "test:browser", "--", "lz4-write.spec.ts", "shared-lz4-write.spec.ts"],
    ],
    env: { OPFS_NATIVE_DIR: undefined },
  },
  {
    id: "lz4-frame-cargo",
    records: ["compression-lz4", "codec-lz4"],
    lanes: ["cargo_scalar"],
    component: true,
    scope:
      "A caller-owned Rust frame reader validates independent and linked blocks, checksums, exact EOF and scratch limits against native LZ4 fixtures.",
    commands: [["cargo", "test", "--locked", "-p", "opfs-core", "--no-default-features", "--lib", "lz4_frame"]],
  },
  ...([
    ["native_threads", "threads"],
    ["native_simd_threads", "threads,native-simd"],
  ] as const).map(([lane, features]): ProofType => ({
    id: `lz4-frame-${lane.replaceAll("_", "-")}`,
    records: ["compression-lz4", "codec-lz4"],
    lanes: [lane],
    component: true,
    scope:
      "Cargo decodes admitted independent batches into disjoint output ranges with scoped workers, keeps linked frames sequential, and verifies footer, EOF and limits. This uses the existing LZ4 block kernel in both crate profiles.",
    commands: [["cargo", "test", "--locked", "-p", "opfs-core", "--features", features, "lz4_frame_parallel"]],
  })),
  {
    id: "lz4-frame-wasi",
    records: ["compression-lz4", "codec-lz4"],
    lanes: ["wasi_host"],
    component: true,
    scope: "Node WASI Preview 1 runs borrowed and owned Rust frame states on the native corpus.",
    commands: [["node", "tools/catalog/wasi.ts", "alloc", "lz4_frame"]],
  },
  ...([
    ["cargo_scalar", "--no-default-features"],
    ["native_threads", "--features=threads"],
    ["native_simd_threads", "--features=threads,native-simd"],
  ] as const).map(([lane, features]): ProofType => ({
    id: `lz4-dictionary-${lane.replaceAll("_", "-")}`,
    records: ["compression-lz4", "codec-lz4"],
    lanes: [lane],
    component: true,
    scope:
      "Rust frame and sequence readers match liblz4 dictionary fixtures in bounded spans. Native worker profiles also share one preset across admitted independent blocks.",
    commands: [["cargo", "test", "--locked", "-p", "opfs-core", features, "--lib", "lz4_dictionary"]],
  })),
  {
    id: "lz4-dictionary-wasi",
    records: ["compression-lz4", "codec-lz4"],
    lanes: ["wasi_host"],
    component: true,
    scope: "WASI Preview 1 resolves tagged and untagged dictionaries with bounded frame and sequence readers.",
    commands: [["node", "tools/catalog/wasi.ts", "alloc", "lz4_dictionary"]],
  },
  {
    id: "lz4-sequence-cargo",
    records: ["compression-lz4", "codec-lz4"],
    lanes: ["cargo_scalar"],
    component: true,
    scope:
      "Borrowed scratch decodes modern and skippable sequences with exact EOF, cumulative limits and block grants.",
    commands: [[
      "cargo",
      "test",
      "--locked",
      "-p",
      "opfs-core",
      "--no-default-features",
      "--lib",
      "lz4_sequence",
    ]],
  },
  {
    id: "lz4-sequence-wasi",
    records: ["compression-lz4", "codec-lz4"],
    lanes: ["wasi_host"],
    component: true,
    scope: "The Cargo sequence cases execute as a WASI Preview 1 artifact with split input and output spans.",
    commands: [["node", "tools/catalog/wasi.ts", "alloc", "lz4_sequence"]],
  },
  {
    id: "lz4-sequence-native",
    records: ["compression-lz4", "codec-lz4"],
    lanes: ["c_abi", "napi_rs"],
    component: true,
    scope:
      "Opt-in C ABI and Node-API sequence sessions compare exact bytes and aggregate receipts with the portable path.",
    commands: [
      ["mise", "run", "build:native"],
      [
        "node",
        "--experimental-ffi",
        "--test",
        "--test-name-pattern",
        "native LZ4 sequences",
        "tests/native/ffi.native.test.ts",
        "tests/native/addon.native.test.ts",
      ],
    ],
    env: { OPFS_NATIVE_DIR: undefined },
  },
  {
    id: "lz4-sequence-wasm",
    records: ["compression-lz4", "codec-lz4"],
    lanes: wasm(["simd0_workers0_threads0", "simd1_workers0_threads0"]),
    component: true,
    scope:
      "Private raw, inline and gzip Wasm deliveries execute the Rust sequence cursor, governed per-block admission and clean cancellation.",
    commands: [
      ["mise", "run", "check:wasm"],
      ["node", "--test", "--test-name-pattern", "native LZ4 sequences", "tests/native/lz4-frame.test.ts"],
      ["mise", "run", "test:browser", "--", "lz4-frame.spec.ts", "--grep", "native LZ4 sequences"],
    ],
  },
  {
    id: "lz4-frame-native",
    records: ["compression-lz4", "codec-lz4"],
    lanes: ["c_abi", "napi_rs"],
    component: true,
    scope:
      "C ABI and Node-API frame consumers verify exact bytes, streaming receipts, buffered native-thread reads, linked history, corruption and budgets.",
    commands: [
      ["mise", "run", "build:native"],
      [
        "node",
        "--experimental-ffi",
        "--test",
        "--test-name-pattern",
        "native LZ4 frames|LZ4 admission|LZ4 parallel",
        "tests/native/ffi.native.test.ts",
        "tests/native/addon.native.test.ts",
      ],
    ],
    env: { OPFS_NATIVE_DIR: undefined },
  },
  {
    id: "lz4-frame-wasm",
    records: ["compression-lz4", "codec-lz4"],
    lanes: wasm(["simd0_workers0_threads0", "simd1_workers0_threads0"]),
    component: true,
    scope:
      "Raw and both embedded private Wasm deliveries verify the low-level decoder and public stream against independent bytes and portable work receipts. The two artifacts use the same LZ4 algorithm.",
    commands: [
      ["mise", "run", "check:wasm"],
      ["node", "--test", "tests/native/lz4-frame.test.ts"],
    ],
  },
  {
    id: "lz4-dictionary-whole-native",
    records: ["compression-lz4", "codec-lz4"],
    lanes: ["c_abi", "napi_rs"],
    component: true,
    scope:
      "C ABI and Node-API resolve tagged and out-of-band dictionaries in governed Rust frame and sequence sessions, reject a bad descriptor before lookup and preserve the final suffix across a pause.",
    commands: [
      ["mise", "run", "build:native"],
      [
        "node",
        "--experimental-ffi",
        "--test",
        "--test-name-pattern",
        "whole LZ4",
        "tests/native/ffi.native.test.ts",
        "tests/native/addon.native.test.ts",
      ],
    ],
    env: { OPFS_NATIVE_DIR: undefined },
  },
  {
    id: "lz4-dictionary-whole-wasm",
    records: ["compression-lz4", "codec-lz4"],
    lanes: wasm(["simd0_workers0_threads0", "simd1_workers0_threads0"]),
    component: true,
    scope:
      "Private raw and embedded core modules select dictionaries on demand in governed frame and sequence sessions. The browser proof switches between named and out-of-band presets across members.",
    commands: [
      ["mise", "run", "check:wasm"],
      ["node", "--test", "--test-name-pattern", "resolves whole LZ4", "tests/native/lz4-frame.test.ts"],
      ["mise", "run", "test:browser", "--", "lz4-frame.spec.ts", "--grep", "whole-frame Wasm decoders resolve"],
    ],
  },
  {
    id: "lz4-dictionary-read-ts",
    records: ["compression-lz4", "codec-lz4"],
    lanes: ["ts_direct"],
    component: true,
    scope:
      "Restricted TypeScript reads native liblz4 tagged and untagged frames with independent and linked dictionaries. The resolver runs after descriptor validation, retains only the final window, and resets between sequence members.",
    commands: [[
      "node",
      "--permission",
      "--allow-fs-read=*",
      "--import",
      "./harness/restricted.ts",
      "--test",
      "--test-isolation=none",
      "--test-name-pattern",
      "resolves and snapshots|admits a tagged|tagged dictionary ID zero|footer checksum|resets the preset",
      "tests/codec/lz4-dictionary.test.ts",
    ]],
  },
  {
    id: "lz4-dictionary-native-blocks",
    records: ["compression-lz4", "codec-lz4"],
    lanes: ["c_abi", "napi_rs"],
    component: true,
    scope:
      "The TypeScript dictionary parser passes seeded independent and linked spans to the C ABI and Node-API block kernels and matches the liblz4 plaintext.",
    commands: [
      ["mise", "run", "build:native"],
      [
        "node",
        "--experimental-ffi",
        "--test",
        "--test-name-pattern",
        "reads LZ4 dictionaries with native block kernels",
        "tests/native/ffi.native.test.ts",
        "tests/native/addon.native.test.ts",
      ],
    ],
  },
  {
    id: "lz4-dictionary-read-workers",
    records: ["compression-lz4", "codec-lz4"],
    lanes: [
      "ts_transfer_workers",
      "ts_sab_workers",
      ...wasm([
        "simd0_workers1_threads0",
        "simd1_workers1_threads0",
        "simd0_workers1_threads1",
        "simd1_workers1_threads1",
      ]),
    ],
    component: true,
    scope:
      "Browser Workers read dictionary-dependent independent blocks via both JavaScript buffer transports and shared Wasm linear memory. Shared Wasm sequences reuse lanes while switching between preset and dictionary-free members.",
    commands: [
      ["mise", "run", "test:browser", "--", "lz4-dictionary.spec.ts"],
    ],
  },
  {
    id: "lz4-dictionary-whole-shared-wasm",
    records: ["compression-lz4", "codec-lz4"],
    lanes: wasm(["simd0_workers1_threads1", "simd1_workers1_threads1"]),
    component: true,
    scope:
      "A dedicated shared Wasm Worker decodes complete frames and sequences from the liblz4 dictionary fixtures across raw, inline and gzip artifacts. Browser checks cover bounded preset transfer, earlier output after a late refusal, and abort during a pending selection.",
    commands: [
      ["mise", "run", "check:wasm", "--", "--shared"],
      ["mise", "run", "test:browser", "--", "shared-lz4.spec.ts", "--grep", "shared whole-frame LZ4"],
    ],
  },
  {
    id: "lz4-frame-workers",
    records: ["compression-lz4", "codec-lz4"],
    lanes: [
      "ts_transfer_workers",
      "ts_sab_workers",
      ...wasm([
        "simd0_workers1_threads0",
        "simd1_workers1_threads0",
        "simd0_workers1_threads1",
        "simd1_workers1_threads1",
      ]),
    ],
    component: true,
    scope:
      "Browser fixtures run TypeScript and private Wasm frame readers with transfers and shared buffers, independent states in one shared Wasm arena, and the public shared Wasm stream with exact grants and Worker retirement. Linked blocks remain sequential within a frame.",
    commands: [
      ["mise", "run", "check:wasm", "--", "--shared"],
      ["mise", "run", "test:browser", "--", "lz4-frame.spec.ts", "shared-lz4.spec.ts"],
    ],
  },
  {
    id: "lz4-parallel-blocks",
    records: ["compression-lz4", "codec-lz4"],
    lanes: [
      "ts_transfer_workers",
      "ts_sab_workers",
      ...wasm(["simd0_workers1_threads0", "simd1_workers1_threads0"]),
    ],
    component: true,
    scope:
      "Public independent LZ4 streams exercise transferable and ordinary shared buffers with TypeScript and private Wasm Workers. Tests verify read-ahead and admission, ordered plaintext, completion publication, buffer ownership, retirement, and the original liblz4 digest. Sequence cases also reuse workers across a larger block declaration and a skippable member.",
    commands: [
      ["node", "--test", "tests/codec/lz4-parallel.test.ts"],
      ["mise", "run", "test:browser", "--", "lz4-block.spec.ts"],
    ],
  },
  {
    id: "lz4-shared-parallel-blocks",
    records: ["compression-lz4", "codec-lz4"],
    lanes: wasm(["simd0_workers1_threads1", "simd1_workers1_threads1"]),
    component: true,
    scope:
      "Independent LZ4 blocks decode concurrently in disjoint lanes of one shared Wasm memory. Real browsers check lane reuse, growth before publication, ordered output and checksums, refusal before dispatch, and termination. Sequences reuse the arena across larger independent blocks and linked/skippable members, verify later footers, and cancel pending later jobs.",
    commands: [
      ["mise", "run", "check:wasm", "--", "--shared"],
      ["mise", "run", "test:browser", "--", "shared-lz4-block.spec.ts"],
    ],
  },
  restricted(
    "bzip2-ts",
    ["compression-bzip2", "codec-bzip2"],
    "Selected BZip2 stream framing and resumable block integrity.",
    "tests/codec/bzip.test.ts",
  ),
  restricted(
    "bzip2-write-ts",
    ["compression-bzip2", "codec-bzip2"],
    "The bounded BZh1 writer preserves byte output and exact work across chunking, exact budgets and cancellation.",
    "tests/codec/bzip-write.test.ts",
  ),
  {
    id: "bzip2-write-interoperability",
    records: ["compression-bzip2", "codec-bzip2"],
    lanes: ["ts_direct"],
    component: true,
    scope:
      "Native bzip2 and 7-Zip decode complete output from the portable BZip2 writer against independent plaintext.",
    commands: [["node", "tests/fixtures/bzip/check-writer.ts"]],
  },
  {
    id: "bzip2-write-browser",
    records: ["compression-bzip2", "codec-bzip2"],
    lanes: ["ts_direct"],
    component: true,
    scope:
      "Three browsers write a complete bounded BZh1 member and recover all original bytes through the portable reader.",
    commands: [["mise", "run", "test:browser", "--", "bzip-write.spec.ts"]],
  },
  {
    id: "bzip2-write-cargo",
    records: ["compression-bzip2", "codec-bzip2"],
    lanes: ["cargo_scalar"],
    scope:
      "The Rust BZh1 writer preserves exact bytes and work across input cuts, bounded output and terminal refusals. Native bzip2 and 7-Zip decode freshly emitted Cargo packets.",
    commands: [
      ["cargo", "test", "--locked", "-p", "opfs-core", "--features", "alloc", "bzip_writer_"],
      ["node", "tests/fixtures/bzip/check-writer.ts", "--rust"],
    ],
  },
  {
    id: "bzip2-write-native-simd",
    records: ["compression-bzip2", "codec-bzip2"],
    lanes: ["native_simd", "native_simd_threads"],
    component: true,
    scope:
      "SSE2 and NEON find the first active move-to-front rank across vector boundaries and preserve BZh1 wire bytes and work totals.",
    commands: [
      ["cargo", "test", "--locked", "-p", "opfs-core", "--features", "native-simd,threads", "bzip_writer_"],
      ["node", "tests/fixtures/bzip/check-writer.ts", "--rust-threaded-stream"],
    ],
  },
  {
    id: "bzip2-write-c-abi",
    records: ["compression-bzip2", "codec-bzip2"],
    lanes: ["c_abi"],
    component: true,
    scope:
      "The BZh1 C ABI writes an empty member in two bounded spans, preserves caller buffers on refusal, and invalidates a closed handle.",
    commands: [["cargo", "test", "--locked", "-p", "opfs-ffi", "bzip_write_ffi"]],
  },
  ...([["scalar", "-simd128"], ["simd", "+simd128"]] as const).map(([profile, target]): ProofType => ({
    id: `bzip2-write-wasi-${profile}`,
    records: ["compression-bzip2", "codec-bzip2"],
    lanes: ["wasi_host"],
    scope:
      `Node WASI Preview 1 executes the BZh1 writer with ${target} against scalar rank lookup and exact wire, work, and refusal oracles.`,
    commands: [["node", "tools/catalog/wasi.ts", "alloc", "bzip_writer_"]],
    env: { RUSTFLAGS: `-C target-feature=${target}` },
  })),
  {
    id: "bzip2-write-ffi",
    records: ["compression-bzip2", "codec-bzip2"],
    lanes: ["c_abi"],
    component: true,
    scope:
      "The opt-in C ABI adapter produces portable BZh1 bytes and work through the public TypeScript stream, rejects output refusal, and invalidates active sessions when the library closes.",
    commands: [
      ["mise", "run", "build:native"],
      ["node", "--experimental-ffi", "--test", "--test-name-pattern", "BZip2", "tests/native/ffi.native.test.ts"],
      ["bun", "test", "--test-name-pattern=BZip2", "tests/native/ffi.native.test.ts"],
      [
        "deno",
        "test",
        "--no-check",
        "--allow-read",
        "--allow-env",
        "--allow-ffi",
        "--filter",
        "C ABI kernels through this runtime",
        "tests/native/ffi.native.test.ts",
      ],
    ],
    env: { OPFS_NATIVE_DIR: undefined },
  },
  {
    id: "bzip2-write-node-api",
    records: ["compression-bzip2", "codec-bzip2"],
    lanes: ["napi_rs"],
    component: true,
    scope:
      "The public BZip2 stream uses the built Node-API addon to reproduce portable BZh1 bytes and work, refuse a budget, and close after a borrowed read settles on cancellation.",
    commands: [
      ["mise", "run", "build:native"],
      ["node", "--test", "--test-name-pattern", "BZip2", "tests/native/addon.native.test.ts"],
    ],
    env: { OPFS_NATIVE_DIR: undefined },
  },
  {
    id: "bzip2-write-workers",
    records: ["compression-bzip2", "codec-bzip2"],
    lanes: ["ts_transfer_workers", "ts_sab_workers"],
    component: true,
    scope:
      "Three browsers encode BZh1 blocks through one to four portable Workers over transfer or reusable shared input. Check exact bytes and work with reversed replies and tight grants, remote budget refusal, and retirement during a pending request.",
    commands: [["mise", "run", "test:browser", "--", "bzip-write.spec.ts", "--grep", "Worker"]],
  },
  {
    id: "bzip2-write-shared-wasm",
    records: ["compression-bzip2", "codec-bzip2"],
    lanes: wasm(["simd0_workers1_threads1", "simd1_workers1_threads1"]),
    component: true,
    scope:
      "Three browsers match portable BZh1 output and work using four writer Worker instances in one imported shared Wasm memory. Verify raw, inline and gzip delivery, distinct stacks and output slots, and retirement with requests pending.",
    commands: [[
      "mise",
      "run",
      "test:browser",
      "--",
      "bzip-write.spec.ts",
      "--grep",
      "share one Wasm arena|retires shared Wasm",
    ]],
  },
  {
    id: "bzip2-write-incremental-thread-bindings",
    records: ["compression-bzip2", "codec-bzip2"],
    lanes: ["c_abi", "napi_rs", "native_threads"],
    component: true,
    scope:
      "The public stream writes incremental native-threaded BZh1 through FFI and Node-API. Check portable bytes and work, normal and tight lane counts, optional-symbol compatibility, and refusal without publishing C ABI spans.",
    commands: [
      ["cargo", "test", "--locked", "-p", "opfs-ffi", "bzip_threaded_write_ffi"],
      ["mise", "run", "build:native"],
      [
        "node",
        "--experimental-ffi",
        "--test",
        "--test-name-pattern",
        "streams a threaded BZip2",
        "tests/native/ffi.native.test.ts",
        "tests/native/addon.native.test.ts",
      ],
    ],
    env: { OPFS_NATIVE_DIR: undefined },
  },
  {
    id: "bzip2-write-incremental-native-threads",
    records: ["compression-bzip2", "codec-bzip2"],
    lanes: ["native_threads"],
    component: true,
    scope:
      "The Cargo BZh1 cursor accepts fragmented plaintext and output spans with one to four native lanes. Check exact portable bytes and work, final suffix handling, receipts on terminal refusal, and decoding by bzip2 and 7-Zip.",
    commands: [
      [
        "cargo",
        "test",
        "--locked",
        "-p",
        "opfs-core",
        "--features",
        "threads,native-simd",
        "bzip_writer_parallel_stream",
      ],
      ["node", "tests/fixtures/bzip/check-writer.ts", "--rust-threaded-stream"],
    ],
  },
  {
    id: "bzip2-write-native-thread-bindings",
    records: ["compression-bzip2", "codec-bzip2"],
    lanes: ["c_abi", "napi_rs", "native_threads"],
    component: true,
    scope:
      "C ABI, TypeScript FFI and Node-API buffered writers match portable bytes and receipts at full and tight grants. Check bounded destination allocation, wrong block counts, and refusal before publishing a receipt.",
    commands: [
      ["cargo", "test", "--locked", "-p", "opfs-ffi", "bzip_parallel_write_ffi"],
      ["mise", "run", "build:native"],
      [
        "node",
        "--experimental-ffi",
        "--test",
        "--test-name-pattern",
        "buffered BZip2",
        "tests/native/ffi.native.test.ts",
        "tests/native/addon.native.test.ts",
      ],
    ],
    env: { OPFS_NATIVE_DIR: undefined },
  },
  {
    id: "bzip2-write-native-threads",
    records: ["compression-bzip2", "codec-bzip2"],
    lanes: ["native_threads"],
    component: true,
    scope:
      "The buffered Cargo writer prepares BZh1 blocks with one to four native lanes and commits exact bytes and work across batches. Known plaintext is recovered by bzip2 and 7-Zip from the threaded encoder output. Tight grants fall back to the caller thread.",
    commands: [
      ["cargo", "test", "--locked", "-p", "opfs-core", "--features", "threads,native-simd", "bzip_writer_parallel"],
      ["node", "tests/fixtures/bzip/check-writer.ts", "--rust-parallel"],
    ],
  },
  {
    id: "bzip2-write-private-wasm-workers",
    records: ["compression-bzip2", "codec-bzip2"],
    lanes: wasm(["simd0_workers1_threads0", "simd1_workers1_threads0"]),
    component: true,
    scope:
      "Three browsers match portable BZh1 bytes and work through four private Wasm writer Workers. Verify scalar and SIMD instances with file, raw embedded and gzip embedded loaders over transfer and ordinary shared input.",
    commands: [
      ["node", "--test", "tests/native/bzip-write.test.ts"],
      ["mise", "run", "test:browser", "--", "bzip-write.spec.ts", "--grep", "Wasm writer Workers"],
    ],
  },
  {
    id: "bzip2-write-private-wasm",
    records: ["compression-bzip2", "codec-bzip2"],
    lanes: wasm(["simd0_workers0_threads0", "simd1_workers0_threads0"]),
    component: true,
    scope:
      "The public BZip2 encoder writes the same BZh1 members and work from private scalar and SIMD Wasm delivered as a file, inline bytes, or gzip. Runtime tests also cover budget refusal and cursor disposal.",
    commands: [
      ["node", "--test", "tests/native/bzip-write.test.ts"],
      ["mise", "run", "test:browser", "--", "bzip-write.spec.ts"],
    ],
  },
  {
    id: "bzip2-native-replay",
    records: ["compression-bzip2", "codec-bzip2"],
    lanes: ["native_threads", "c_abi", "napi_rs"],
    component: true,
    scope:
      "A scoped pool verifies BZip2 blocks and replays them into disjoint spans. Native tests verify exact work, dispatch under loose limits, fallback under tight limits, and ordered refusal when a prior checksum and a later parser step both fail.",
    commands: [
      ["cargo", "test", "--locked", "-p", "opfs-core", "--features", "threads", "bzip_threaded_replay"],
      ["cargo", "test", "--locked", "-p", "opfs-core", "--features", "threads", "bzip_buffered_boundary"],
      ["mise", "run", "build:native"],
      [
        "node",
        "--experimental-ffi",
        "--test",
        "--test-name-pattern",
        "BZip2 members with",
        "tests/native/addon.native.test.ts",
        "tests/native/ffi.native.test.ts",
      ],
    ],
    env: { OPFS_NATIVE_DIR: undefined },
  },
  {
    id: "bzip2-kernel-work",
    records: ["compression-bzip2", "codec-bzip2"],
    lanes: ["cargo_scalar", "wasi_host"],
    component: true,
    scope:
      "Short Huffman prefix lookup preserves bit consumption and refusal at each budget boundary. Repeated-byte CRC folding matches the bitwise polynomial for every repeat length.",
    commands: [
      ["cargo", "test", "--locked", "-p", "opfs-core", "--features", "alloc", "bzip::tests"],
      ["node", "tools/catalog/wasi.ts", "alloc", "bzip::tests"],
    ],
  },
  {
    id: "bzip2-mtf-native-simd",
    records: ["compression-bzip2", "codec-bzip2"],
    lanes: ["native_simd", "native_simd_threads"],
    component: true,
    scope:
      "Target SIMD shifts short BZip2 move-to-front ranks. Cargo verifies every rank against rotation, and whole-member tests cover limits, integrity and threaded replay.",
    commands: [["cargo", "test", "--locked", "-p", "opfs-core", "--features", "native-simd,threads", "bzip"]],
  },
  {
    id: "bzip2-mtf-wasi-simd",
    records: ["compression-bzip2", "codec-bzip2"],
    lanes: ["wasi_host"],
    component: true,
    scope: "Node WASI Preview 1 executes the SIMD move-to-front oracle and whole-member BZip2 reader.",
    commands: [["node", "tools/catalog/wasi.ts", "alloc", "bzip"]],
    env: { RUSTFLAGS: "-C target-feature=+simd128" },
  },
  {
    id: "bzip2-stream-native",
    records: ["compression-bzip2", "codec-bzip2"],
    lanes: ["c_abi", "napi_rs", ...wasm(["simd0_workers0_threads0", "simd1_workers0_threads0"])],
    component: true,
    scope:
      "Whole-member BZip2 sessions match the independent corpus and portable step and work receipts, including corrupt blocks, late padding, work refusal and disposal.",
    commands: [
      ["cargo", "test", "--locked", "-p", "opfs-ffi", "bzip_stream_ffi"],
      ["mise", "run", "build:native"],
      [
        "node",
        "--experimental-ffi",
        "--test",
        "--test-name-pattern",
        "complete BZip2",
        "tests/native/addon.native.test.ts",
        "tests/native/ffi.native.test.ts",
        "tests/native/bzip-stream.test.ts",
      ],
    ],
    env: { OPFS_NATIVE_DIR: undefined },
  },
  {
    id: "bzip2-block-verification-worker",
    records: ["compression-bzip2", "codec-bzip2"],
    lanes: ["ts_transfer_workers", "ts_sab_workers"],
    component: true,
    scope:
      "Three browsers run inverse BWT and CRC in dedicated Workers with transfer and SAB. Verify out-of-order replies, ordered output and errors, tight work and workspace fallback, and cancellation with pending lanes.",
    commands: [["mise", "run", "test:browser", "--", "bzip-block.spec.ts"]],
  },
  {
    id: "bzip2-block-verification-private-wasm",
    records: ["compression-bzip2", "codec-bzip2"],
    lanes: wasm(["simd0_workers1_threads0", "simd1_workers1_threads0"]),
    component: true,
    scope:
      "Private scalar and SIMD Wasm verify transformed blocks in the browser Worker pool through raw, inline and gzip deliveries. Check exact work, transfer and ordinary SAB, replay order, workspace admission and tight-budget refusal.",
    commands: [
      ["mise", "run", "check:wasm"],
      ["mise", "run", "test:browser", "--", "bzip-block.spec.ts"],
    ],
  },
  {
    id: "bzip2-block-verification-shared-wasm",
    records: ["compression-bzip2", "codec-bzip2"],
    lanes: wasm(["simd0_workers1_threads1", "simd1_workers1_threads1"]),
    component: true,
    scope:
      "Scalar and SIMD Workers verify disjoint transformed blocks directly in one imported Wasm memory with raw and embedded delivery. Verify ordered bytes, exact work, workspace fallback and retirement with pending lanes.",
    commands: [
      ["mise", "run", "check:wasm", "--", "--shared"],
      ["mise", "run", "test:browser", "--", "bzip-block.spec.ts"],
    ],
  },
  {
    id: "bzip2-stream-workers",
    records: ["compression-bzip2", "codec-bzip2"],
    lanes: [
      "ts_transfer_workers",
      "ts_sab_workers",
      ...wasm([
        "simd0_workers1_threads0",
        "simd1_workers1_threads0",
        "simd0_workers1_threads1",
        "simd1_workers1_threads1",
      ]),
    ],
    component: true,
    scope:
      "Three browsers exercise a high-expansion BZip2 member with TypeScript or private Wasm in Workers, and with dedicated Workers in imported linear memory. Shared sessions exercise pending cancellation, abort and timeout.",
    commands: [["mise", "run", "test:browser", "--", "bzip-stream.spec.ts"]],
  },
  {
    id: "bzip2-stream-cargo",
    records: ["compression-bzip2", "codec-bzip2"],
    lanes: ["cargo_scalar", "wasi_host"],
    component: true,
    scope:
      "Rust owns single-member non-randomized BZip2 framing, verifies each block before replay, and checks the combined CRC and physical EOF. Cargo and WASI tests exercise split input, high expansion, corruption, padding and work admission.",
    commands: [
      ["cargo", "test", "--locked", "-p", "opfs-core", "--features", "alloc", "bzip_stream"],
      ["node", "tools/catalog/wasi.ts", "alloc", "bzip_stream"],
    ],
  },
  restricted(
    "lzma-ts",
    ["codec-lzma-alone"],
    "Selected LZMA-Alone and raw LZMA1/LZMA2 checks.",
    "tests/codec/lzma.test.ts",
  ),
  {
    id: "lzma-alone-cargo",
    records: ["codec-lzma-alone"],
    lanes: ["cargo_scalar"],
    component: true,
    scope:
      "The Rust exact-size LZMA-Alone reader accepts known-size native streams without end markers and requires a marker when the codec header omits the size.",
    commands: [["cargo", "test", "--locked", "-p", "opfs-core", "--features", "alloc", "lzma_alone"]],
  },
  ...([["scalar", "-simd128"], ["simd", "+simd128"]] as const).map(([profile, target]): ProofType => ({
    id: `lzma-alone-wasi-${profile}`,
    records: ["codec-lzma-alone"],
    lanes: ["wasi_host"],
    component: true,
    scope: `Node WASI Preview 1 verifies LZMA-Alone known-size and required-marker termination with ${target}.`,
    commands: [["node", "tools/catalog/wasi.ts", "alloc", "lzma_alone"]],
    env: { RUSTFLAGS: `-C target-feature=${target}` },
  })),
  restricted(
    "snappy-ts",
    ["compression-snappy", "codec-snappy-framed"],
    "Selected framed Snappy reads and portable compressed/stored writes, including checksums, chunk boundaries, cancellation and wire budgets.",
    "tests/snappy.test.ts",
    "tests/snappy-write.test.ts",
  ),
  {
    id: "snappy-framed-browser",
    records: ["compression-snappy", "codec-snappy-framed"],
    lanes: ["ts_direct", ...wasm(["simd0_workers0_threads0", "simd1_workers0_threads0"])],
    component: true,
    scope:
      "Chromium, Firefox and WebKit check the libsnappy fixture and its checksum refusal. Portable TypeScript and private scalar/SIMD Wasm write matching owned packets through raw, inline and gzip delivery.",
    commands: [["mise", "run", "test:browser", "--", "snappy.spec.ts"]],
  },
  {
    id: "snappy-framed-cargo",
    records: ["compression-snappy", "codec-snappy-framed"],
    lanes: ["cargo_scalar", "wasi_host"],
    component: true,
    scope:
      "Allocation-free Cargo cursors read and write Snappy frames on native and WASI Preview 1. Tests compare libsnappy and stored wire bytes, check copy widths and frame boundaries, and verify limits and retryable capacity refusals.",
    commands: [
      ["cargo", "test", "--locked", "-p", "opfs-core", "--no-default-features", "snappy"],
      ["node", "tools/catalog/wasi.ts", "-", "snappy"],
    ],
  },
  {
    id: "snappy-framed-bindings",
    records: ["compression-snappy", "codec-snappy-framed"],
    lanes: ["c_abi", "napi_rs", ...wasm(["simd0_workers0_threads0", "simd1_workers0_threads0"])],
    component: true,
    scope:
      "Public reads and writes exercise C ABI, Node-API and private scalar or SIMD Wasm. The writer matches portable packets across all three Wasm deliveries. The C consumer checks the exact written extent and that failures preserve the destination.",
    commands: [
      ["mise", "run", "build:native"],
      ["node", "tools/native/snappy-c.ts"],
      [
        "node",
        "--experimental-ffi",
        "--test",
        "--test-name-pattern=verified Snappy|bounded Snappy",
        "tests/native/addon.native.test.ts",
        "tests/native/ffi.native.test.ts",
      ],
      ["node", "--test", "tests/native/snappy.test.ts"],
    ],
  },
  {
    id: "snappy-framed-workers",
    records: ["compression-snappy", "codec-snappy-framed"],
    lanes: ["ts_transfer_workers", "ts_sab_workers", ...wasm(["simd0_workers1_threads0", "simd1_workers1_threads0"])],
    component: true,
    scope:
      "Dedicated Workers read the independent fixture and write matching frames through pure TypeScript or private scalar/SIMD Wasm. Both use transferred or ordinary shared input and publish owned results. Tests force replies out of order and exercise abort, timeout and early return.",
    commands: [["mise", "run", "test:browser", "--", "snappy.spec.ts", "snappy-write.spec.ts"]],
  },
  {
    id: "snappy-framed-shared-wasm",
    records: ["codec-snappy-framed", "compression-snappy"],
    lanes: wasm(["simd0_workers1_threads1", "simd1_workers1_threads1"]),
    component: true,
    scope:
      "Dedicated Workers import one Wasm memory and read or write chunks in disjoint lanes. Chromium, Firefox and WebKit cover scalar/SIMD raw, inline and gzip delivery, reordered replies, budget refusals, cancellation and early return.",
    commands: [[
      "mise",
      "run",
      "test:browser",
      "--",
      "shared-snappy.spec.ts",
      "snappy.spec.ts",
      "snappy-write.spec.ts",
    ]],
  },
  {
    id: "snappy-framed-installed-npm",
    records: ["codec-snappy-framed", "compression-snappy"],
    lanes: [
      "ts_direct",
      "wasm_inline_simd0_workers0_threads0",
      "wasm_inline_simd1_workers0_threads0",
      "wasm_gzip_simd0_workers0_threads0",
      "wasm_gzip_simd1_workers0_threads0",
      ...wasm(["simd0_workers1_threads1", "simd1_workers1_threads1"]),
    ],
    component: true,
    scope:
      "A clean npm installation reads and writes independent libsnappy packets on Node, Deno and Bun. The shared Wasm cases exercise two Workers with raw, inline and gzip scalar/SIMD artifacts and verify retirement after a CRC refusal.",
    commands: [["mise", "run", "check:package"]],
  },
  {
    id: "snappy-framed-native-threads",
    records: ["codec-snappy-framed", "compression-snappy"],
    lanes: ["native_threads", "native_simd_threads", "c_abi", "napi_rs"],
    component: true,
    scope:
      "Bounded native Snappy reads and writes exercise Cargo threads, C ABI and Node-API. Tests check ordered read failures, exact serial writer parity at one to four lanes, and destination preservation after a refused frame.",
    commands: [
      ["cargo", "test", "--locked", "-p", "opfs-core", "--features", "threads", "snappy_parallel"],
      ["cargo", "test", "--locked", "-p", "opfs-core", "--features", "threads,native-simd", "snappy_parallel"],
      ["mise", "run", "build:native"],
      ["node", "tools/native/snappy-c.ts"],
      [
        "node",
        "--experimental-ffi",
        "--test",
        "--test-name-pattern=threaded Snappy",
        "tests/native/addon.native.test.ts",
        "tests/native/ffi.native.test.ts",
      ],
    ],
  },
  {
    id: "snappy-native-simd",
    records: ["codec-snappy-framed", "compression-snappy"],
    lanes: ["native_simd", "native_simd_threads"],
    component: true,
    scope:
      "Cargo checks short repeating copies against an independent byte-history oracle, CRC32C against a bitwise oracle, and the bounded writer against libsnappy and stored wire bytes. NEON or SSE2 accelerate prefix comparison when available.",
    commands: [
      ["cargo", "test", "--locked", "-p", "opfs-core", "--features", "threads,native-simd", "snappy"],
    ],
  },
  {
    id: "snappy-wasi-simd",
    records: ["codec-snappy-framed", "compression-snappy"],
    lanes: ["wasi_host"],
    component: true,
    scope:
      "WASI Preview 1 checks bounded Snappy reads and writes with Wasm SIMD repeat copies and prefix comparison. It tests known wire bytes, capacity retries and the portable CRC32C against independent oracles.",
    commands: [["node", "tools/catalog/wasi.ts", "-", "snappy"]],
    env: { RUSTFLAGS: "-C target-feature=+simd128" },
  },
  restricted(
    "lzip-ts",
    ["codec-lzip"],
    "Trailer-based Lzip indexing and reads with independent fixture bytes. The portable writer emits complete members within source, output and request budgets and stops on early return or cancellation.",
    "tests/lzip.test.ts",
  ),
  {
    id: "lzip-write-xz",
    records: ["codec-lzip"],
    lanes: ["ts_direct"],
    component: true,
    scope:
      "XZ Utils decompresses the portable writer's empty, literal-sized, repeated, distant-match and concatenated output. The independent consumer compares exact plaintext and checks that match-heavy sources actually compress.",
    commands: [["mise", "run", "test:interop", "--", "tests/archive/lzip/consumer.test.ts"]],
  },
  {
    id: "lzip-writer-cargo",
    records: ["codec-lzip"],
    lanes: ["cargo_scalar", "wasi_host"],
    component: true,
    scope:
      "The Cargo writer matches TypeScript members verified with XZ Utils, checks exact output grants and scratch reuse, and runs the same operation under WASI Preview 1.",
    commands: [
      ["cargo", "test", "--locked", "-p", "opfs-core", "--features", "alloc", "--lib", "lzip::write"],
      ["node", "tools/catalog/wasi.ts", "alloc", "lzip::write"],
    ],
  },
  {
    id: "lzip-writer-native-lanes",
    records: ["codec-lzip"],
    lanes: ["native_simd", "native_threads", "native_simd_threads"],
    component: true,
    scope:
      "The same writer uses the existing SIMD prefix matcher. Scoped native threads write four independent members, preserve exact portable bytes and join every lane before reporting errors in selection order.",
    commands: [
      ["cargo", "test", "--locked", "-p", "opfs-core", "--features", "native-simd", "--lib", "lzip::write"],
      ["cargo", "test", "--locked", "-p", "opfs-core", "--features", "threads", "--lib", "lzip::write"],
      ["cargo", "test", "--locked", "-p", "opfs-core", "--features", "threads,native-simd", "--lib", "lzip::write"],
    ],
  },
  {
    id: "lzip-writer-wasi-simd",
    records: ["codec-lzip"],
    lanes: ["wasi_host"],
    component: true,
    scope: "WASI Preview 1 executes the writer with Wasm SIMD match comparison and verifies the exact portable bytes.",
    commands: [["node", "tools/catalog/wasi.ts", "alloc", "lzip::write"]],
    env: { RUSTFLAGS: "-C target-feature=+simd128" },
  },
  {
    id: "lzip-member-cargo",
    records: ["codec-lzip"],
    lanes: ["cargo_scalar", "wasi_host"],
    component: true,
    scope:
      "Cargo and WASI Preview 1 index version 1 lzip trailers and decode the selected member into a caller buffer. They check distinct native-accepted payloads, empty members, bounds, marker termination and CRC.",
    commands: [
      ["cargo", "test", "--locked", "-p", "opfs-core", "--features", "alloc", "--lib", "lzip"],
      ["node", "tools/catalog/wasi.ts", "alloc", "lzip"],
    ],
  },
  {
    id: "lzip-member-bindings",
    records: ["codec-lzip"],
    lanes: ["c_abi", "napi_rs"],
    component: true,
    scope:
      "A C consumer reads a selected version 1 member with an exact destination and confirms CRC failures preserve it. The OPFS adapters check owned output, extent limits, empty members and behavior when the binding is omitted.",
    prerequisite: ["mise", "run", "build:native"],
    commands: [
      ["node", "tools/native/lzip-c.ts"],
      [
        "node",
        "--experimental-ffi",
        "--test",
        "--test-name-pattern=Lzip",
        "tests/native/addon.native.test.ts",
        "tests/native/ffi.native.test.ts",
      ],
    ],
  },
  {
    id: "lzip-write-c-abi",
    records: ["codec-lzip"],
    lanes: ["c_abi", "napi_rs"],
    component: true,
    scope:
      "The C consumer writes a version 1 member matching the XZ-verified fixture and checks destination preservation. The public archive API writes the same bytes through Node-API and opt-in FFI, verifies empty output, refuses a second member that exceeds the aggregate byte budget, and falls back for older native builds.",
    prerequisite: ["mise", "run", "build:native"],
    commands: [
      ["node", "tools/native/lzip-c.ts"],
      [
        "node",
        "--experimental-ffi",
        "--test",
        "--test-name-pattern=Lzip",
        "tests/native/addon.native.test.ts",
        "tests/native/ffi.native.test.ts",
      ],
    ],
  },
  {
    id: "lzip-write-native-batch",
    records: ["codec-lzip"],
    lanes: ["c_abi", "napi_rs", "native_threads"],
    component: true,
    scope:
      "C, Node-API and opt-in FFI encode concatenated members with one to four native lanes. The tests compare exact serial bytes, exercise a final short member and empty input, and confirm that insufficient aggregate output capacity leaves the C destination untouched.",
    prerequisite: ["mise", "run", "build:native"],
    commands: [
      ["node", "tools/native/lzip-c.ts"],
      [
        "node",
        "--experimental-ffi",
        "--test",
        "--test-name-pattern=Lzip",
        "tests/native/addon.native.test.ts",
        "tests/native/ffi.native.test.ts",
      ],
    ],
  },
  {
    id: "lzip-member-private-wasm",
    records: ["codec-lzip"],
    lanes: [
      "ts_transfer_workers",
      "ts_sab_workers",
      ...wasm([
        "simd0_workers0_threads0",
        "simd1_workers0_threads0",
        "simd0_workers1_threads0",
        "simd1_workers1_threads0",
      ]),
    ],
    component: true,
    scope:
      "Browsers read and write complete Lzip members with raw, inline or gzip private-memory Wasm. Pure TypeScript and both Wasm builds run in dedicated Workers with transferred or ordinary shared input. The tests compare exact XZ-verified bytes, reject bad CRCs and check that raw ABI failures preserve the destination.",
    commands: [
      ["node", "--test", "tests/native/lzip.test.ts"],
      ["mise", "run", "test:browser", "--", "lzip.spec.ts"],
    ],
  },
  {
    id: "lzip-write-workers",
    records: ["codec-lzip"],
    lanes: [
      "ts_transfer_workers",
      "ts_sab_workers",
      ...wasm(["simd0_workers1_threads0", "simd1_workers1_threads0"]),
    ],
    component: true,
    scope:
      "The public Lzip pool writes ordered members with TypeScript or raw and embedded private Wasm Workers. It verifies exact XZ-verified bytes, source reuse, and retirement with transferred or ordinary shared input, and runs the portable transfer path outside cross-origin isolation.",
    commands: [["mise", "run", "test:browser", "--", "lzip-write-workers.spec.ts"]],
  },
  {
    id: "lzip-member-shared-wasm",
    records: ["codec-lzip"],
    lanes: wasm(["simd0_workers1_threads1", "simd1_workers1_threads1"]),
    component: true,
    scope:
      "Select members by index with one imported Wasm memory and trusted dedicated Workers. Raw and embedded scalar/SIMD cases verify XZ Utils bytes, out-of-order replies, lane reuse, budget refusals, and retirement on CRC failure or cancellation.",
    commands: [
      ["mise", "run", "test:browser", "--", "lzip-shared.spec.ts"],
      ["mise", "run", "check:package"],
    ],
  },
  {
    id: "lzip-write-shared-wasm",
    records: ["codec-lzip"],
    lanes: wasm(["simd0_workers1_threads1", "simd1_workers1_threads1"]),
    component: true,
    scope:
      "Raw and embedded scalar/SIMD Workers write ordered independent members in one imported memory. Browser cases pin XZ-verified wire bytes, reused source backing stores, out-of-order replies, output and memory limits, and retirement after cancellation, malformed replies and early iterator close.",
    commands: [
      ["mise", "run", "test:browser", "--", "lzip-shared-write.spec.ts"],
      ["mise", "run", "check:package"],
    ],
  },
  {
    ...restricted(
      "lzo1x-ts",
      ["codec-lzo"],
      "Incremental raw LZO1X decoding across one-byte input windows, including the version 1 zero-run extension, and compatible version 0 writing. Checks independent liblzo2 blocks, exact extent and cancellation.",
      "tests/codec/lzo.test.ts",
    ),
    component: true,
  },
  {
    id: "lzo1x-cargo",
    records: ["codec-lzo"],
    lanes: ["cargo_scalar", "native_simd", "wasi_host"],
    component: true,
    scope:
      "A caller-owned Rust kernel decodes retained liblzo2 blocks and writes byte-identical TypeScript blocks. Default-feature-free Cargo, native SIMD, and scalar/SIMD WASI run the same fixture and invalid-destination checks.",
    commands: [
      ["cargo", "test", "--locked", "-p", "opfs-core", "--no-default-features", "--lib", "lzo::tests"],
      ["cargo", "test", "--locked", "-p", "opfs-core", "--features", "native-simd", "--lib", "lzo::tests"],
      ["node", "tools/catalog/wasi.ts", "-", "lzo::tests"],
    ],
  },
  {
    id: "lzo1x-wasi-simd",
    records: ["codec-lzo"],
    lanes: ["wasi_host"],
    component: true,
    scope: "WASI Preview 1 executes LZO1X encoding and decoding with Wasm SIMD match search.",
    env: { RUSTFLAGS: "-C target-feature=+simd128" },
    commands: [["node", "tools/catalog/wasi.ts", "-", "lzo::tests"]],
  },
  {
    id: "lzo1x-c-abi",
    records: ["codec-lzo"],
    lanes: ["c_abi"],
    component: true,
    scope:
      "A compiled C consumer decodes the retained liblzo2 block, matches the portable encoding and verifies exact outputs, empty regions and untouched destinations on malformed input or insufficient capacity.",
    prerequisite: ["mise", "run", "build:native"],
    commands: [["node", "tools/native/lzo-c.ts"]],
  },
  {
    id: "lzo1x-private-wasm",
    records: ["codec-lzo"],
    lanes: [
      "ts_transfer_workers",
      "ts_sab_workers",
      ...wasm([
        "simd0_workers0_threads0",
        "simd0_workers1_threads0",
        "simd1_workers0_threads0",
        "simd1_workers1_threads0",
      ]),
    ],
    component: true,
    scope:
      "Scalar and SIMD private-memory Wasm decode independently encoded liblzo2 blocks and return owned version 0 blocks through raw, inline, and gzip delivery. Native tests verify exact extents and untouched raw ABI destinations. Browser pages and Workers check both directions with transferred and shared input.",
    commands: [
      ["node", "--test", "tests/native/lzo.test.ts"],
      ["mise", "run", "test:browser", "--", "lzo.spec.ts"],
    ],
  },
  {
    ...restricted(
      "gzip-ts",
      ["codec-gzip", "compression-gzip"],
      "Bounded single-member and concatenated gzip reads with independent framing and history, integrity, stream budgets, cancellation, and a compressed TAR scan.",
      "tests/codec/gzip.test.ts",
    ),
    component: true,
  },
  {
    ...restricted(
      "ar-ts",
      ["archive-ar"],
      "GNU and BSD ar member reads, including a gzip-compressed TAR nested inside a package.",
      "tests/archive/ar.test.ts",
    ),
    component: true,
  },
  {
    ...restricted(
      "warc-ts",
      ["format-warc", "package-warc"],
      "WARC 1.0/1.1 gzip reads and 1.1 writes, verified trailers, and exact coordinates for indexed reads.",
      "tests/archive/warc/gzip.test.ts",
      "tests/warc-gzip-range.test.ts",
    ),
    component: true,
  },
  {
    ...restricted(
      "wacz-zipnum-ts",
      ["package-wacz"],
      "WACZ capture lookup, multi-member CDXJ reads, and writes with a DEFLATED ZIP manifest and ZipNum index.",
      "tests/archive/wacz/portable.test.ts",
      "tests/archive/wacz/mod.test.ts",
      "tests/archive/wacz/zipnum.test.ts",
    ),
    component: true,
  },
  {
    ...restricted(
      "zip-deflate-ts",
      ["archive-zip", "format-zip"],
      "Portable method-8 ZIP reads and writes, full CRC and termination checks, and existing encrypted read profiles.",
      "tests/archive/zip/portable.test.ts",
      "tests/archive/zip/write.test.ts",
      "tests/archive/zip/source.test.ts",
      "tests/archive/zip/password.test.ts",
      "tests/archive/zip/aes.test.ts",
    ),
    component: true,
  },
  restricted(
    "tar-ts",
    ["format-tar", "archive-tar-ustar", "archive-tar-pax"],
    "Selected indexed TAR reads and the write profiles exercised by the main TAR suite.",
    "tests/archive/tar/mod.test.ts",
  ),
  {
    ...restricted(
      "deflate-encode-ts",
      deflate,
      "Fixed and stored blocks with raw, zlib and gzip framing. Independent zlib checks the decoded bytes, including gzip TAR and incremental fixed batch writes.",
      "tests/codec/encode.test.ts",
    ),
    component: true,
  },
  {
    id: "deflate-encode-browser-workers",
    records: deflate,
    lanes: ["ts_transfer_workers", "ts_sab_workers", ...wasm(["simd0_workers1_threads0", "simd1_workers1_threads0"])],
    component: true,
    scope:
      "Fixed raw DEFLATE, zlib including preset dictionaries, and gzip writes with transferred and shared buffers using TypeScript or private Wasm.",
    commands: [["mise", "run", "test:browser", "--", "encode.spec.ts"]],
  },
  {
    id: "deflate-parallel-browser-workers",
    records: deflate,
    lanes: ["ts_transfer_workers", "ts_sab_workers"],
    component: true,
    scope:
      "A single fixed raw DEFLATE, zlib or gzip stream from ordered parallel TypeScript batches, with transferable or shared input and Worker teardown on failure.",
    commands: [["mise", "run", "test:browser", "--", "parallel.spec.ts"]],
  },
  {
    id: "deflate-parallel-wasm-workers",
    records: deflate,
    lanes: wasm(["simd0_workers1_threads0", "simd1_workers1_threads0"]),
    component: true,
    scope:
      "Private scalar or SIMD Wasm instances prepare ordered batches for one fixed raw DEFLATE, zlib or gzip stream. Raw and embedded artifacts exercise transferable and shared JavaScript input.",
    commands: [["mise", "run", "test:browser", "--", "parallel-wasm.spec.ts"]],
  },
  {
    id: "deflate-parallel-shared-wasm",
    records: deflate,
    lanes: wasm(["simd0_workers1_threads1", "simd1_workers1_threads1"]),
    component: true,
    scope:
      "One fixed raw DEFLATE, zlib or gzip stream from ordered batches in one shared Wasm linear arena. Raw and embedded scalar and SIMD builds preserve exact wire bytes, budgets and Worker teardown.",
    commands: [["mise", "run", "test:browser", "--", "parallel-shared.spec.ts"]],
  },
  {
    id: "deflate-parallel-stream",
    records: deflate,
    lanes: [
      "ts_transfer_workers",
      "ts_sab_workers",
      ...wasm([
        "simd0_workers1_threads0",
        "simd1_workers1_threads0",
        "simd0_workers1_threads1",
        "simd1_workers1_threads1",
      ]),
    ],
    component: true,
    scope:
      "Incremental fixed writes with bounded source waves, exact wire parity and verified decoding, including preset zlib. Covers transfer, shared JavaScript buffers, private and shared scalar and SIMD Wasm, all Wasm deliveries, and cancellation during a pending wave.",
    commands: [["mise", "run", "test:browser", "--", "parallel-stream.spec.ts"]],
  },
  {
    id: "deflate-cargo",
    records: deflate,
    lanes: ["cargo_scalar"],
    component: true,
    scope:
      "Allocation-free raw DEFLATE, zlib and gzip reads, including zlib dictionary admission and concatenated gzip with cumulative budgets and isolated history, and stored or fixed writes including preset zlib.",
    commands: [["cargo", "test", "--locked", "-p", "opfs-core", "--no-default-features", "--lib", "deflate::"]],
  },
  {
    id: "deflate-native-simd",
    records: deflate,
    lanes: ["native_simd"],
    component: true,
    scope:
      "Fixed DEFLATE match search with ARM64 NEON or x86-64 SSE2, including every mismatch offset in unaligned spans and full independent wire fixtures. This covers encoding only.",
    commands: [["cargo", "test", "--locked", "-p", "opfs-core", "--features", "native-simd", "--lib", "deflate::"]],
  },
  ...([
    ["native_threads", "threads"],
    ["native_simd_threads", "threads,native-simd"],
  ] as const).map(([lane, features]): ProofType => ({
    id: `deflate-${lane.replaceAll("_", "-")}`,
    records: deflate,
    lanes: [lane],
    component: true,
    scope:
      "Cargo fixed raw DEFLATE, zlib including preset dictionaries, and gzip produce one ordered stream from native worker batches, with exact sequential output and budget refusals.",
    commands: [[
      "cargo",
      "test",
      "--locked",
      "-p",
      "opfs-core",
      "--features",
      features,
      "--lib",
      "deflate::",
    ]],
  })),
  {
    id: "deflate-wasi",
    records: deflate,
    lanes: ["wasi_host"],
    component: true,
    scope:
      "Node WASI Preview 1 runs Rust readers, including zlib dictionaries and concatenated gzip, and stored and fixed writers including preset zlib and its batch candidate against independent fixtures and budget controls.",
    commands: [["node", "tools/catalog/wasi.ts", "alloc", "deflate::tests"]],
  },
  {
    id: "deflate-native-bindings",
    records: deflate,
    lanes: ["c_abi", "napi_rs"],
    component: true,
    scope:
      "C ABI and Node-API verify buffered and incremental raw, zlib and gzip reads and writes, including preset zlib reads and writes, concatenated gzip, threaded buffered fixed writes with optional zlib dictionaries, shared input and budget refusal.",
    commands: [
      ["mise", "run", "build:native"],
      ["node", "--experimental-ffi", "--test", "tests/native/ffi.native.test.ts", "tests/native/addon.native.test.ts"],
    ],
    env: { OPFS_NATIVE_DIR: undefined },
  },
  {
    id: "deflate-wasm",
    records: deflate,
    lanes: wasm(["simd0_workers0_threads0", "simd1_workers0_threads0"]),
    component: true,
    scope:
      "Raw, inline and gzip Wasm verify buffered and incremental raw, zlib and gzip reads, preset zlib reads and writes, concatenated gzip and both write strategies.",
    commands: [["node", "--test", "tests/native/deflate.test.ts"]],
  },
  {
    id: "deflate-browser-workers",
    records: deflate,
    lanes: ["ts_transfer_workers", "ts_sab_workers", ...wasm(["simd0_workers1_threads0", "simd1_workers1_threads0"])],
    component: true,
    scope:
      "Raw DEFLATE, zlib and gzip, including zlib dictionaries and gzip sequences, through transferred and shared buffers using portable TypeScript or private Wasm.",
    commands: [["mise", "run", "test:browser", "--", "deflate.spec.ts", "-g", "across transfers"]],
  },
  {
    id: "deflate-browser-shared-wasm",
    records: deflate,
    lanes: wasm(["simd0_workers1_threads1", "simd1_workers1_threads1"]),
    component: true,
    scope:
      "Public shared-memory streaming for raw DEFLATE, zlib dictionaries and gzip members, including exact EOF, corruption, bounded output and Worker retirement. Raw ABI fixtures also exercise independent concurrent streams and a corrupt later gzip trailer.",
    commands: [
      ["mise", "run", "check:wasm", "--", "--shared"],
      ["mise", "run", "test:browser", "--", "deflate.spec.ts", "-g", "one shared Wasm memory"],
      ["mise", "run", "test:browser", "--", "shared-inflate.spec.ts"],
    ],
    env: { OPFS_TEST_DEFLATE_SHARED: "1" },
  },
  {
    id: "deflate-encode-shared-wasm",
    records: deflate,
    lanes: wasm(["simd0_workers1_threads1", "simd1_workers1_threads1"]),
    component: true,
    scope:
      "Concurrent buffered and incremental stored and fixed writes using shared Wasm memory, including preset zlib streams and untouched destinations on refusal.",
    commands: [
      ["mise", "run", "check:wasm", "--", "--shared"],
      ["mise", "run", "test:browser", "--", "encode.spec.ts", "-g", "one shared Wasm memory"],
    ],
    env: { OPFS_TEST_DEFLATE_SHARED: "1" },
  },
  {
    id: "binhex-cargo",
    records: ["archive-binhex"],
    lanes: ["cargo_scalar"],
    component: true,
    scope:
      "Cargo verifies buffered and sequential BinHex reads, bounded chunk output, early prefixes, producer padding, source errors and cancellation.",
    commands: [["cargo", "test", "--locked", "-p", "opfs-core", "--features", "alloc", "--lib", "binhex::tests"]],
  },
  {
    id: "binhex-wasi",
    records: ["archive-binhex"],
    lanes: ["wasi_host"],
    component: true,
    scope: "Node WASI Preview 1 executes buffered and sequential BinHex reads, prefixes and terminal verification.",
    commands: [["node", "tools/catalog/wasi.ts", "alloc", "binhex::tests"]],
  },
  {
    id: "binhex-native-bindings",
    records: ["archive-binhex"],
    lanes: ["c_abi", "napi_rs"],
    component: true,
    scope: "Buffered verified fork ranges through freshly built C ABI and Node-API binaries.",
    commands: [
      ["mise", "run", "build:native"],
      ["node", "--experimental-ffi", "--test", "tests/native/ffi.native.test.ts", "tests/native/addon.native.test.ts"],
    ],
    env: { OPFS_NATIVE_DIR: undefined },
  },
  {
    id: "binhex-wasm",
    records: ["archive-binhex"],
    lanes: wasm(["simd0_workers0_threads0", "simd1_workers0_threads0"]),
    component: true,
    scope:
      "Buffered verified fork ranges in raw, inline and gzip Wasm with scalar and SIMD packaging. The parser itself is scalar.",
    commands: [["node", "--test", "tests/native/binhex.test.ts"]],
  },
  {
    id: "binhex-browser-workers",
    records: ["archive-binhex"],
    lanes: ["ts_transfer_workers", "ts_sab_workers", ...wasm(["simd0_workers1_threads0", "simd1_workers1_threads0"])],
    component: true,
    scope:
      "Per-Worker TypeScript or Wasm reads through transferred and shared byte buffers. Wasm instances use private linear memory.",
    commands: [["mise", "run", "test:browser", "--", "binhex.spec.ts"]],
  },
  {
    id: "binhex-browser-shared-wasm",
    records: ["archive-binhex"],
    lanes: wasm(["simd0_workers1_threads1", "simd1_workers1_threads1"]),
    component: true,
    scope:
      "Concurrent buffer reads in one Wasm linear-memory arena. Independent Workers verify two forks while a corrupt fork leaves its destination intact.",
    commands: [
      ["mise", "run", "check:wasm", "--", "--shared"],
      ["mise", "run", "test:browser", "--", "binhex-shared.spec.ts"],
    ],
    env: { OPFS_TEST_BINHEX_SHARED: "1" },
  },
  restricted(
    "binhex-ts",
    ["archive-binhex"],
    "Selected BinHex data and resource forks with bounds and integrity checks.",
    "tests/archive/binhex.test.ts",
  ),
  restricted(
    "cab-ts",
    ["format-cab", "archive-cab"],
    "Selected CAB NONE and MSZIP members.",
    "tests/archive/cab.test.ts",
  ),
  restricted(
    "rar5-ts",
    ["format-rar", "archive-rar5"],
    "Selected RAR5 headers and stored ranges.",
    "tests/archive/rar.test.ts",
  ),
  restricted(
    "seven-ts",
    ["format-7z", "archive-7z"],
    "Selected 7z indexing and COPY/LZMA1/LZMA2 members.",
    "tests/archive/seven.test.ts",
  ),
  restricted(
    "qcow2-ts",
    ["format-qcow2", "image-qcow2"],
    "Selected standalone QCOW2 extents and holes.",
    "tests/image/qcow2.test.ts",
  ),
  restricted(
    "arj-ts",
    ["archive-arj"],
    "Single-volume ARJ headers and selected stored ranges.",
    "tests/archive/arj.test.ts",
  ),
  restricted("lha-ts", ["archive-lha"], "Selected LHA headers and member methods.", "tests/archive/lha.test.ts"),
  {
    ...restricted(
      "xar-ts",
      ["archive-xar"],
      "Apple-profile XAR index and member reads with zlib TOCs, zlib, BZip2, LZMA-Alone and XZ members, and complete codec trailer and member integrity checks.",
      "tests/archive/xar.test.ts",
    ),
    component: true,
  },
  {
    id: "xar-toc-cargo",
    records: ["archive-xar"],
    lanes: ["cargo_scalar"],
    component: true,
    scope: "Apple XAR1 TOC framing, admission, and exact UTF-8 output from a native-produced archive.",
    commands: [["cargo", "test", "--locked", "-p", "opfs-core", "xar_toc"]],
  },
  {
    id: "xar-index-cargo",
    records: ["archive-xar"],
    lanes: ["cargo_scalar"],
    scope:
      "Apple XAR1 indexes, verified TOC checksums and selected stored, zlib, BZip2, LZMA-Alone and XZ member reads from native archives.",
    commands: [["cargo", "test", "--locked", "-p", "opfs-core", "--features", "xar", "xar_index"]],
  },
  {
    id: "xar-bzip-integrity",
    records: ["archive-xar"],
    lanes: ["cargo_scalar"],
    component: true,
    scope: "Apple BZip2 members verify embedded block CRCs even when optional XAR member digests are disabled.",
    commands: [["cargo", "test", "--locked", "-p", "opfs-core", "--features", "xar", "xar_bzip"]],
  },
  {
    id: "xar-lzma-termination",
    records: ["archive-xar", "codec-lzma-alone"],
    lanes: ["cargo_scalar"],
    component: true,
    scope:
      "A native LZMA-Alone XAR member verifies exact termination and matching sizes. Truncated input and excessive dictionaries are refused before selected bytes are published.",
    commands: [["cargo", "test", "--locked", "-p", "opfs-core", "--features", "xar", "xar_lzma"]],
  },
  {
    id: "xar-xz-complete-member",
    records: ["archive-xar"],
    lanes: ["cargo_scalar", "wasi_host"],
    component: true,
    scope:
      "Complete embedded XZ reads check a zero-output CRC32 block and detect a later SHA-256 block mismatch while previewing the first block. A declined preview preserves the destination.",
    commands: [
      ["cargo", "test", "--locked", "-p", "opfs-core", "--features", "xar", "xar_xz"],
      ["node", "tools/catalog/wasi.ts", "xar", "xar_xz"],
    ],
  },
  {
    id: "xar-range-cargo",
    records: ["archive-xar"],
    lanes: ["cargo_scalar"],
    scope:
      "Positional XAR index and selected reads preserve exact source receipts, wide offsets, and transport errors.",
    commands: [["cargo", "test", "--locked", "-p", "opfs-core", "--features", "xar", "xar_range"]],
  },
  {
    id: "xar-cargo-native-simd",
    records: ["archive-xar"],
    lanes: ["native_simd"],
    component: true,
    scope:
      "Native Cargo with the SIMD feature checks XAR member bytes, exact source ranges and embedded XZ block integrity.",
    commands: [["cargo", "test", "--locked", "-p", "opfs-core", "--features", "xar,native-simd", "xar_"]],
  },
  ...([
    ["native_threads", "xar,threads"],
    ["native_simd_threads", "xar,threads,native-simd"],
  ] as const).map(([lane, features]): ProofType => ({
    id: `xar-cargo-${lane.replaceAll("_", "-")}`,
    records: ["archive-xar"],
    lanes: [lane],
    component: true,
    scope:
      "Native Cargo batch reads reuse one verified index and match serial receipts across up to four lanes. Tests cover aggregate admission, checksum failure ordering, and stored, zlib, BZip2, LZMA-Alone and XZ members.",
    commands: [["cargo", "test", "--locked", "-p", "opfs-core", "--features", features, "xar_parallel"]],
  })),
  {
    id: "xar-c-abi",
    records: ["archive-xar"],
    lanes: ["c_abi"],
    component: true,
    scope:
      "The linked C consumer indexes and reads Apple XAR members, checks both checksum receipts and preserves output on refusal.",
    commands: [
      ["cargo", "test", "--locked", "-p", "opfs-ffi", "xar_ffi"],
      ["mise", "run", "build:native"],
      ["node", "tools/native/xar-c.ts"],
      [
        "node",
        "--experimental-ffi",
        "--test",
        "--test-name-pattern=reads XAR members",
        "tests/native/ffi.native.test.ts",
      ],
    ],
  },
  {
    id: "xar-node-api",
    records: ["archive-xar"],
    lanes: ["napi_rs"],
    component: true,
    scope:
      "The Node-API addon indexes the verified Apple XAR TOC and reads verified buffered ranges, including sliced input views.",
    commands: [
      ["mise", "run", "build:native"],
      ["node", "--test", "--test-name-pattern=reads XAR members", "tests/native/addon.native.test.ts"],
    ],
  },
  {
    id: "xar-positional-c-abi",
    records: ["archive-xar"],
    lanes: ["c_abi"],
    component: true,
    scope:
      "The C consumer previews a stored member beyond 4 GiB and preserves output on a late short read. Node FFI also checks original source exceptions and compressed-read parity.",
    commands: [
      ["mise", "run", "build:native"],
      ["node", "tools/native/xar-c.ts"],
      [
        "node",
        "--experimental-ffi",
        "--test",
        "--test-name-pattern=reads positional XAR",
        "tests/native/ffi.native.test.ts",
      ],
    ],
  },
  {
    id: "xar-positional-node-api",
    records: ["archive-xar"],
    lanes: ["napi_rs"],
    component: true,
    scope:
      "The Node-API facade indexes sparse XAR metadata, previews a member beyond 4 GiB, compares an XZ member with the buffered reader, and preserves the original source exception.",
    commands: [
      ["mise", "run", "build:native"],
      ["node", "--test", "--test-name-pattern=reads positional XAR", "tests/native/addon.native.test.ts"],
    ],
  },
  {
    id: "xar-positional-batch-core",
    records: ["archive-xar"],
    lanes: ["cargo_scalar", "wasi_host"],
    component: true,
    scope:
      "Cargo and WASI run RangeIndex batches with aggregate work preflight and original source-error reporting beyond 4 GiB.",
    commands: [
      ["cargo", "test", "--locked", "-p", "opfs-core", "--features", "xar", "xar_positional_batch"],
      ["node", "tools/catalog/wasi.ts", "xar", "xar_positional_batch"],
    ],
  },
  {
    id: "xar-positional-batch-c-abi",
    records: ["archive-xar"],
    lanes: ["c_abi"],
    component: true,
    scope:
      "The C consumer checks exact result capacity before opening the source and preserves the complete output after a late short read. Node FFI also verifies ordered parity with buffered reads.",
    commands: [
      ["mise", "run", "build:native"],
      ["node", "tools/native/xar-c.ts"],
      [
        "node",
        "--experimental-ffi",
        "--test",
        "--test-name-pattern=reads positional XAR batches",
        "tests/native/ffi.native.test.ts",
      ],
    ],
  },
  {
    id: "xar-positional-batch-node-api",
    records: ["archive-xar"],
    lanes: ["napi_rs"],
    component: true,
    scope:
      "Node-API compares verified positional and buffered batches and verifies preflight, failure identity, and safe request detachment inside a callback.",
    commands: [
      ["mise", "run", "build:native"],
      ["node", "--test", "--test-name-pattern=reads positional XAR batches", "tests/native/addon.native.test.ts"],
    ],
  },
  {
    id: "xar-batch-c-abi",
    records: ["archive-xar"],
    lanes: ["c_abi"],
    component: true,
    scope:
      "The linked C caller and JavaScript FFI read ordered batches with exact receipts, and failed batch read tests verify output preservation.",
    commands: [
      ["cargo", "test", "--locked", "-p", "opfs-ffi", "xar_ffi"],
      ["mise", "run", "build:native"],
      ["node", "tools/native/xar-c.ts"],
      [
        "node",
        "--experimental-ffi",
        "--test",
        "--test-name-pattern=reads XAR batches",
        "tests/native/ffi.native.test.ts",
      ],
    ],
  },
  {
    id: "xar-batch-node-api",
    records: ["archive-xar"],
    lanes: ["napi_rs"],
    component: true,
    scope:
      "The Node-API facade compares parallel batch bytes and checksums with the portable reader and verifies all receipts against serial native reads.",
    commands: [
      ["mise", "run", "build:native"],
      ["node", "--test", "--test-name-pattern=reads XAR batches", "tests/native/addon.native.test.ts"],
    ],
  },
  {
    id: "xar-private-wasm",
    records: ["archive-xar"],
    lanes: wasm(["simd0_workers0_threads0", "simd1_workers0_threads0"]),
    component: true,
    scope:
      "Private scalar and SIMD Wasm index and read verified zlib, BZip2, LZMA-Alone and XZ XAR ranges from file, inline and gzip artifacts in Node and browsers.",
    commands: [
      ["node", "--test", "tests/native/xar.test.ts"],
      ["mise", "run", "test:browser", "--", "xar.spec.ts"],
    ],
  },
  {
    id: "xar-positional-batch-private-wasm",
    records: ["archive-xar"],
    lanes: wasm(["simd0_workers0_threads0", "simd1_workers0_threads0"]),
    component: true,
    scope:
      "Private scalar and SIMD Wasm batch reads beyond 4 GiB through file, inline and gzip delivery. Tests check exact source ranges, XZ member integrity, cancellation, and no visible partial result.",
    commands: [
      ["cargo", "test", "--locked", "-p", "opfs-wasm", "xar_wasm"],
      ["node", "--test", "tests/native/xar.test.ts"],
      ["mise", "run", "test:browser", "--", "xar.spec.ts", "--grep", "pulls positional XAR"],
    ],
  },
  {
    id: "xar-positional-batch-portable",
    records: ["archive-xar"],
    lanes: ["ts_direct"],
    component: true,
    scope:
      "The portable archive preflights ordered member work and returns independently owned previews from a sparse source beyond 4 GiB.",
    commands: [["node", "--test", "tests/archive/xar.test.ts"]],
  },
  {
    id: "xar-positional-batch-workers",
    records: ["archive-xar"],
    lanes: [
      "ts_transfer_workers",
      "ts_sab_workers",
      ...wasm(["simd0_workers1_threads0", "simd1_workers1_threads0"]),
    ],
    component: true,
    scope:
      "Chromium, Firefox and WebKit execute positional XAR batches in portable and private Wasm Workers over transferred ranges and a bounded SharedArrayBuffer slot. Tests observe sparse offsets, verified XZ previews, late source failure and cancellation.",
    commands: [["mise", "run", "test:browser", "--", "xar-positional-worker.spec.ts"]],
  },
  {
    id: "xar-workers",
    records: ["archive-xar"],
    lanes: [
      "ts_transfer_workers",
      "ts_sab_workers",
      ...wasm([
        "simd0_workers1_threads0",
        "simd1_workers1_threads0",
        "simd0_workers1_threads1",
        "simd1_workers1_threads1",
      ]),
    ],
    component: true,
    scope:
      "Browsers read verified zlib, BZip2, LZMA-Alone and XZ XAR members in dedicated Workers with restricted TypeScript, private Wasm over both transports, and one lane using imported shared Wasm memory. Failures retire the Worker.",
    commands: [["mise", "run", "test:browser", "--", "xar-worker.spec.ts"]],
  },
  {
    id: "xar-worker-index",
    records: ["archive-xar"],
    lanes: [
      "ts_transfer_workers",
      "ts_sab_workers",
      ...wasm([
        "simd0_workers1_threads0",
        "simd1_workers1_threads0",
        "simd0_workers1_threads1",
        "simd1_workers1_threads1",
      ]),
    ],
    component: true,
    scope:
      "Dedicated Workers return a verified Apple XAR index with heap offsets and attribute digests over transferred and shared input. Shared Wasm copies the committed packet before decoding.",
    commands: [["mise", "run", "test:browser", "--", "xar-index-worker.spec.ts"]],
  },
  {
    id: "xar-extended-attributes",
    records: ["archive-xar"],
    lanes: [
      "ts_direct",
      "ts_transfer_workers",
      "ts_sab_workers",
      "cargo_scalar",
      "wasi_host",
      "c_abi",
      "napi_rs",
      ...wasm([
        "simd0_workers0_threads0",
        "simd1_workers0_threads0",
        "simd0_workers1_threads0",
        "simd1_workers1_threads0",
        "simd0_workers1_threads1",
        "simd1_workers1_threads1",
      ]),
    ],
    component: true,
    scope:
      "Read an independently extracted Apple XAR binary attribute by exact name and keep its two checksum scopes and byte ranges separate from the file body.",
    commands: [
      ["node", "--test", "tests/archive/xar.test.ts", "tests/native/xar.test.ts"],
      ["cargo", "test", "--locked", "-p", "opfs-core", "--features", "xar", "xar_reads_apple_attribute"],
      ["node", "tools/catalog/wasi.ts", "xar", "xar_reads_apple_attribute"],
      ["mise", "run", "build:native"],
      ["node", "tools/native/xar-c.ts"],
      [
        "node",
        "--experimental-ffi",
        "--test",
        "--test-name-pattern=reads verified XAR attributes",
        "tests/native/addon.native.test.ts",
        "tests/native/ffi.native.test.ts",
      ],
      ["mise", "run", "test:browser", "--", "xar-shared-positional.spec.ts"],
    ],
  },
  {
    id: "xar-hardlink-payloads",
    records: ["archive-xar"],
    lanes: [
      "ts_direct",
      "ts_transfer_workers",
      "ts_sab_workers",
      "cargo_scalar",
      "native_simd",
      "native_threads",
      "native_simd_threads",
      "wasi_host",
      "c_abi",
      "napi_rs",
      ...wasm([
        "simd0_workers0_threads0",
        "simd1_workers0_threads0",
        "simd0_workers1_threads0",
        "simd1_workers1_threads0",
        "simd0_workers1_threads1",
        "simd1_workers1_threads1",
      ]),
    ],
    component: true,
    scope:
      "Read Apple and libarchive hardlink aliases and their originals in either TOC order. Keep the original's body and checksums separate from the alias's own attributes.",
    commands: [
      ["node", "--test", "tests/archive/xar.test.ts", "tests/native/xar.test.ts"],
      ["cargo", "test", "--locked", "-p", "opfs-core", "--features", "xar", "xar_hardlink"],
      ["cargo", "test", "--locked", "-p", "opfs-core", "--features", "xar,native-simd", "xar_hardlink"],
      ["cargo", "test", "--locked", "-p", "opfs-core", "--features", "xar,threads", "xar_hardlink"],
      ["cargo", "test", "--locked", "-p", "opfs-core", "--features", "xar,native-simd,threads", "xar_hardlink"],
      ["node", "tools/catalog/wasi.ts", "xar", "xar_hardlink"],
      ["mise", "run", "build:native"],
      ["node", "tools/native/xar-c.ts"],
      [
        "node",
        "--experimental-ffi",
        "--test",
        "--test-name-pattern=reads verified XAR hardlinks",
        "tests/native/addon.native.test.ts",
        "tests/native/ffi.native.test.ts",
      ],
      ["mise", "run", "test:browser", "--", "xar-shared-positional.spec.ts"],
    ],
  },
  {
    id: "xar-positional-batch-shared-wasm",
    records: ["archive-xar"],
    lanes: wasm(["simd0_workers1_threads1", "simd1_workers1_threads1"]),
    component: true,
    scope:
      "Two to four dedicated lanes share imported scalar or SIMD Wasm memory with file, inline and gzip delivery and either source transport. Tests observe sparse offsets, one physical TOC read, out-of-order completion, arena growth, and cleanup after source failure.",
    commands: [["mise", "run", "test:browser", "--", "xar-shared-positional.spec.ts"]],
  },
  {
    id: "xar-shared-batch",
    records: ["archive-xar"],
    lanes: wasm(["simd0_workers1_threads1", "simd1_workers1_threads1"]),
    component: true,
    scope:
      "Four dedicated XAR Workers share one imported arena, return ordered verified selections after out-of-order replies, and preserve exact output across memory growth. Failures discard the batch.",
    commands: [["mise", "run", "test:browser", "--", "xar-parallel.spec.ts"]],
  },
  ...([["scalar", "-simd128"], ["simd", "+simd128"]] as const).map(([profile, target]): ProofType => ({
    id: `xar-range-wasi-${profile}`,
    records: ["archive-xar"],
    lanes: ["wasi_host"],
    scope:
      `Node WASI Preview 1 verifies XAR reads through positional callbacks with ${target}, including 64-bit offsets.`,
    commands: [["node", "tools/catalog/wasi.ts", "xar", "xar_range"]],
    env: { RUSTFLAGS: `-C target-feature=${target}` },
  })),
  ...([["scalar", "-simd128"], ["simd", "+simd128"]] as const).map(([profile, target]): ProofType => ({
    id: `xar-index-wasi-${profile}`,
    records: ["archive-xar"],
    lanes: ["wasi_host"],
    scope: `Node WASI Preview 1 indexes native XAR1 archives and reads verified members with ${target}.`,
    commands: [["node", "tools/catalog/wasi.ts", "xar", "xar_index"]],
    env: { RUSTFLAGS: `-C target-feature=${target}` },
  })),
  ...([["scalar", "-simd128"], ["simd", "+simd128"]] as const).map(([profile, target]): ProofType => ({
    id: `xar-toc-wasi-${profile}`,
    records: ["archive-xar"],
    lanes: ["wasi_host"],
    component: true,
    scope: `Node WASI Preview 1 executes the Apple XAR1 TOC framing checks with ${target}.`,
    commands: [["node", "tools/catalog/wasi.ts", "alloc", "xar_toc"]],
    env: { RUSTFLAGS: `-C target-feature=${target}` },
  })),
  restricted(
    "cpio-ts",
    ["format-cpio", "archive-cpio"],
    "Selected newc and CRC members and hard-link owner resolution.",
    "tests/archive/cpio.test.ts",
  ),
  restricted(
    "iso-ts",
    ["format-iso-image", "archive-iso9660"],
    "ISO9660 primary and Joliet members with bounded extent reads.",
    "tests/archive/iso.test.ts",
  ),
  restricted(
    "udf-ts",
    ["format-udf-image", "archive-udf"],
    "Selected UDF 1.02 physical partitions and recorded extents.",
    "tests/archive/udf.test.ts",
  ),
  restricted(
    "wim-ts",
    ["format-wim", "archive-wim"],
    "Selected WIM image and resource reads.",
    "tests/archive/wim/mod.test.ts",
  ),
  restricted(
    "fits-ts",
    ["format-fits"],
    "Selected primary and IMAGE HDU numeric ranges.",
    "tests/dataset/fits.test.ts",
  ),
  restricted(
    "orc-ts",
    ["format-orc"],
    "Selected uncompressed numeric columns and null masks.",
    "tests/dataset/orc.test.ts",
  ),
  restricted("las-ts", ["format-las"], "Selected LAS 1.2 points and scaled columns.", "tests/dataset/las.test.ts"),
  restricted(
    "shapefile-ts",
    ["format-shapefile"],
    "Selected Shapefile geometries and bounded record views.",
    "tests/dataset/shapefile.test.ts",
  ),
  restricted(
    "netcdf-ts",
    ["format-netcdf"],
    "Selected classic CDF-1 and CDF-2 numeric reads.",
    "tests/dataset/netcdf.test.ts",
  ),
  restricted(
    "hdf5-ts",
    ["format-hdf5"],
    "Selected contiguous numeric views through classic links.",
    "tests/dataset/hdf5.test.ts",
  ),
  restricted(
    "arrow-ts",
    ["format-arrow"],
    "Selected flat little-endian IPC file and stream batches.",
    "tests/dataset/arrow/mod.test.ts",
  ),
  restricted(
    "parquet-ts",
    ["format-parquet"],
    "Selected PLAIN numeric pages, including Arrow C++ Snappy v1/v2 files checked by DuckDB. Tests compare original values, null masks and ranges crossing page boundaries, and reject tampered compressed values.",
    "tests/dataset/parquet/mod.test.ts",
  ),
  restricted(
    "geotiff-ts",
    ["format-geotiff"],
    "Selected uncompressed GeoTIFF strip and tile ranges.",
    "tests/dataset/geotiff/mod.test.ts",
  ),
];
