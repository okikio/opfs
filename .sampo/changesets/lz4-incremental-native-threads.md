---
cargo/opfs-core: minor
---

Write incremental LZ4 frames on native Rust threads.

`ParallelFrameEncoder` uses the same native `threads` feature for producers and destinations that operate in small
spans. The writer stages up to one batch of independent blocks and may ask for input before emitting a data packet. Once
a batch is ready, scoped workers compress it and join inside the current step. Subsequent calls can drain its packets
into short output spans. Each lane reuses its plaintext and candidate storage until the frame finishes.

```rust
use opfs_core::lz4::{
    EncodeLimits, EncodeOptions, EncodeProgress, FrameStatus, ParallelEncodeError, ParallelFrameEncoder,
};

fn write(
    input: &[u8],
    limits: EncodeLimits,
    mut emit: impl FnMut(&[u8]),
) -> Result<EncodeProgress, ParallelEncodeError> {
    let options = EncodeOptions { content_size: Some(input.len()), ..EncodeOptions::default() };
    let mut writer = ParallelFrameEncoder::new(options, limits, 4)?;
    let mut output = [0; 4096];
    for (mut span, eof) in input
        .chunks(8192)
        .map(|span| (span, false))
        .chain(std::iter::once((&[][..], true)))
    {
        loop {
            let step = writer.step(span, &mut output, eof)?;
            span = &span[step.read..];
            emit(&output[..step.written]);
            match step.status {
                FrameStatus::Input => break,
                FrameStatus::Output => continue,
                FrameStatus::Done => return Ok(writer.progress()),
            }
        }
    }
    unreachable!("the last offer marks EOF")
}
```

Resubmit only the unread input when the writer asks for more output. Keep its EOF flag with any unread final suffix.
Capacities and block limits apply across every call. On a terminal error, discard the output from that call and treat
earlier emitted bytes as an incomplete frame. Stored mode and one-worker requests use the sequential writer. The
threaded incremental API is available directly in Cargo. The C ABI and Node-API expose native threads for buffered
frames and use the sequential state for incremental calls.
