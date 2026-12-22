---
cargo/opfs-core: minor
---

Write buffered LZ4 frames on native Rust threads.

With the Cargo feature `threads`, `opfs_core::lz4::encode_frame_parallel` accepts a complete plaintext slice and a
caller-owned destination. It uses up to four scoped workers to search independent blocks. Each worker owns one candidate
and one match table, and waits for the caller to recycle the candidate before starting its next block. The caller writes
complete packets in input order and enforces the output limit. Include `native-simd` to compile the same operation with
target-baseline SIMD match extension.

```rust
use opfs_core::lz4::{EncodeLimits, EncodeOptions, ParallelEncodeError, encode_frame_parallel};

fn encode(input: &[u8], output: &mut [u8]) -> Result<usize, ParallelEncodeError> {
    let options = EncodeOptions { content_size: Some(input.len()), ..EncodeOptions::default() };
    let limits = EncodeLimits {
        input_bytes: input.len(),
        output_bytes: output.len(),
        blocks: input.len().div_ceil(options.block_bytes),
    };
    let output = encode_frame_parallel(input, output, options, limits, 4)?;
    Ok(output.output_bytes)
}
```

Use only the returned prefix on success. On failure, the destination is scratch because earlier packets may have been
written. The function validates the input extent and block count before allocating worker scratch. It joins every
started worker before returning, including on output refusal or thread failure. Stored mode and streams with fewer than
two full blocks use the sequential writer. Use `FrameEncoder` when the input or output arrives in bounded spans.
