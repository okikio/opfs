---
cargo/opfs-core: minor
---

Read LZ4 dictionaries in Rust frame and sequence decoders.

Use `step_with_dictionary` to supply a preset when decoding an LZ4 frame or sequence in Rust. The reader selects history
after verifying the descriptor and copies up to 64 KiB of the dictionary. A tagged frame with no matching preset fails
before the reader emits bytes from that frame.

```rust
use opfs_core::lz4::{FrameDecoder, FrameError, FrameLimits, FrameStep};

fn read(
    input: &[u8],
    output: &mut [u8],
    dictionary: &[u8],
) -> Result<FrameStep, FrameError> {
    let mut frame = FrameDecoder::owned(FrameLimits {
        input_bytes: input.len(),
        decoded_bytes: output.len(),
        block_bytes: 64 * 1024,
        blocks: 16,
    });
    frame.step_with_dictionary(input, output, true, |id| {
        (id == Some(0x1234_ab78)).then_some(dictionary)
    })
}
```

This example uses the `alloc` feature. Check for `FrameStatus::Done` before accepting the output. For larger streams,
retain the decoder and supply the same resolver policy on each step.
