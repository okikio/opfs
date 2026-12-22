//! The `@okikio/opfs` kernels as a Node-API addon (`@okikio/opfs-native`).
//!
//! `src/native/node.ts` adapts the loaded module. Inputs are borrowed only for the call, and outputs are new
//! buffers. A panic turns into a JavaScript error, because the `native` profile unwinds.

use napi::Env;
use napi::bindgen_prelude::{Either, Float64Array, FnArgs, Function, Uint8Array, Unknown};
use napi_derive::napi;

/// The protocol version that `src/native/node.ts` checks before it uses the addon.
#[napi]
pub const ABI_VERSION: u32 = 1;

/// The decoder-only selector for concatenated gzip supported by this addon.
#[napi]
pub const DEFLATE_GZIP_MEMBERS: u32 = opfs_core::deflate::binding::GZIP_MEMBERS;

/// Advances a CRC-32 register over `bytes` and returns the new register.
#[napi]
pub fn crc32(bytes: Uint8Array, state: u32) -> u32 {
    opfs_core::crc32(&bytes, state)
}

/// An incremental CRC-64/XZ check.
#[napi]
#[derive(Default)]
pub struct Crc64 {
    inner: opfs_core::Crc64,
}

#[napi]
impl Crc64 {
    /// Starts a new message.
    #[napi(constructor)]
    pub fn new() -> Self {
        Self::default()
    }

    /// Starts a new message on this value.
    #[napi]
    pub fn reset(&mut self) {
        self.inner.reset();
    }

    /// Adds the next bytes of the message.
    #[napi]
    pub fn update(&mut self, bytes: Uint8Array) {
        self.inner.update(&bytes);
    }

    /// The check as sixteen lowercase hex digits. The register is not reset.
    #[napi]
    pub fn hex(&self) -> String {
        format!("{:016x}", self.inner.value())
    }
}

/// An incremental SHA-256 digest.
#[napi]
#[derive(Default)]
pub struct Sha256 {
    inner: opfs_core::Sha256,
}

#[napi]
impl Sha256 {
    /// Starts a new message.
    #[napi(constructor)]
    pub fn new() -> Self {
        Self::default()
    }

    /// Starts a new message on this value.
    #[napi]
    pub fn reset(&mut self) {
        self.inner.reset();
    }

    /// Adds the next bytes of the message.
    #[napi]
    pub fn update(&mut self, bytes: Uint8Array) {
        self.inner.update(&bytes);
    }

    /// The 32-byte digest of the bytes so far. The state is not reset.
    #[napi]
    pub fn digest(&self) -> Uint8Array {
        Uint8Array::new(self.inner.digest().to_vec())
    }
}

/// An incremental XXH32 with seed zero, for LZ4 frames.
#[napi]
#[derive(Default)]
pub struct Xxh32 {
    inner: opfs_core::lz4::XxHash32,
}

#[napi]
impl Xxh32 {
    /// Starts a new message.
    #[napi(constructor)]
    pub fn new() -> Self {
        Self::default()
    }

    /// Starts a new message on this value.
    #[napi]
    pub fn reset(&mut self) {
        self.inner.reset();
    }

    /// Adds the next bytes of the message.
    #[napi]
    pub fn update(&mut self, bytes: Uint8Array) {
        self.inner.update(&bytes);
    }

    /// The hash of the bytes so far. The state is not reset.
    #[napi]
    pub fn digest(&self) -> u32 {
        self.inner.digest()
    }
}

/// Measures one LZ4 block that follows `history` bytes of earlier output. Returns the decoded size, which is at most
/// `maximum`, or `opfs_core::lz4::ERROR_BASE - e` for block error `e`, the same status as the Wasm export.
#[napi(js_name = "lz4Measure")]
#[allow(clippy::cast_possible_truncation)]
pub fn lz4_measure(block: Uint8Array, history: u32, maximum: u32) -> i32 {
    opfs_core::lz4::measure_status(&block, history as usize, maximum as usize)
}

/// Decodes one LZ4 block into a new array of `length` bytes (the measured size). Matches may read `history`.
///
/// # Errors
///
/// Throws an error whose message is the status `opfs_core::lz4::ERROR_BASE - e` for block error `e`.
#[napi(js_name = "lz4Decode")]
pub fn lz4_decode(block: Uint8Array, history: Uint8Array, length: u32) -> napi::Result<Uint8Array> {
    let mut out = vec![0u8; length as usize];
    match opfs_core::lz4::decode_status(&block, &history, &mut out) {
        0 => Ok(Uint8Array::new(out)),
        status => Err(napi::Error::new(napi::Status::InvalidArg, status.to_string())),
    }
}

/// One BZip2 stream's resumable block phases, for `createBzipDecoder`.
#[napi]
pub struct Bzip {
    inner: Box<opfs_core::bzip::Bzip>,
    out: Vec<u8>,
}

#[napi]
impl Bzip {
    /// A state for blocks of at most `block_bytes` (1..=900,000) transformed bytes.
    ///
    /// # Errors
    ///
    /// Throws a `RangeError`-like error for a size outside 1..=900,000.
    #[napi(constructor)]
    pub fn new(block_bytes: u32) -> napi::Result<Self> {
        if block_bytes == 0 || block_bytes > 900_000 {
            return Err(napi::Error::new(
                napi::Status::InvalidArg,
                "BZip2 block size is out of range.",
            ));
        }
        Ok(Self {
            inner: Box::new(opfs_core::bzip::Bzip::new(block_bytes)),
            out: Vec::new(),
        })
    }

    /// Starts a block. Returns `false` when the shapes of the inputs disagree.
    #[napi]
    pub fn start(
        &mut self,
        alphabet: Uint8Array,
        selectors: Uint8Array,
        lengths: Uint8Array,
        trees: u32,
        origin: u32,
    ) -> bool {
        self.inner
            .start(&alphabet, &selectors, &lengths, trees as usize, origin)
    }

    /// Runs phase `op` with the nine counters in `numbers`; see `opfs_core::bzip::Bzip::call`. Returns the nine
    /// counters after the call, then the status. An emit of `out_len` bytes writes into an addon buffer that
    /// [`Bzip::output`] copies out after the emit is done.
    #[napi]
    #[allow(clippy::cast_possible_truncation, clippy::needless_pass_by_value)]
    pub fn run(&mut self, op: u32, window: Uint8Array, bit: u32, numbers: Float64Array, out_len: u32) -> Float64Array {
        let mut values = numbers.to_vec();
        values.resize(opfs_core::bzip::NUMBERS, 0.0);
        if op == opfs_core::bzip::EMIT && self.out.len() != out_len as usize {
            self.out.resize(out_len as usize, 0);
        }
        let status = self
            .inner
            .call(op, &window, bit.min(7) as u8, &mut self.out, &mut values);
        values.push(f64::from(status));
        Float64Array::new(values)
    }

    /// A copy of the bytes of the last finished emit.
    #[napi]
    pub fn output(&self) -> Uint8Array {
        Uint8Array::new(self.out.clone())
    }
}

/// One successful foreign BZip2 step, or a negative status and empty buffers.
#[napi(object)]
pub struct BzipStreamStep {
    /// The status from the BZip2 stream protocol.
    pub status: i32,
    /// The fixed-width step receipt.
    pub receipt: Uint8Array,
    /// Verified bytes written by this step.
    pub bytes: Uint8Array,
}

/// One bounded BZip2 member with an explicit close operation.
#[napi]
pub struct BzipStream {
    inner: Option<Box<opfs_core::bzip::binding::Streaming>>,
}

/// Decode a complete BZip2 member using bounded native replay workers.
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
#[napi]
pub fn bzip_read_parallel(
    #[napi(ts_arg_type = "ArrayBuffer")] source: napi::bindgen_prelude::Unknown<'_>,
    offset: f64,
    length: f64,
    capacity: f64,
    #[napi(ts_arg_type = "ArrayBuffer")] limits: napi::bindgen_prelude::Unknown<'_>,
    workers: f64,
) -> napi::Result<BzipStreamStep> {
    use opfs_core::bzip::binding::{parallel_limits, read_parallel};
    let source = borrow_array_buffer(source)?;
    let packed = borrow_array_buffer(limits)?;
    let result = (|| {
        let input = buffer_extent(&source, offset, length)?;
        let capacity = native_u32(capacity)? as usize;
        let workers = native_u32(workers)?;
        let limits = parallel_limits(&packed, input.len(), capacity, workers)?;
        let mut output = Vec::new();
        output.try_reserve_exact(capacity).map_err(|_| -10)?;
        output.resize(capacity, 0);
        let (receipt, written) = read_parallel(input, &mut output, limits, workers)?;
        output.truncate(written);
        Ok(BzipStreamStep {
            status: 2,
            receipt: Uint8Array::new(receipt.to_vec()),
            bytes: Uint8Array::new(output),
        })
    })();
    Ok(result.unwrap_or_else(|status| BzipStreamStep {
        status,
        receipt: Uint8Array::new(Vec::new()),
        bytes: Uint8Array::new(Vec::new()),
    }))
}

/// Encode one complete BZh1 member using bounded native threads.
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
#[napi]
pub fn bzip_write_parallel(
    #[napi(ts_arg_type = "ArrayBuffer")] source: napi::bindgen_prelude::Unknown<'_>,
    offset: f64,
    length: f64,
    capacity: f64,
    #[napi(ts_arg_type = "ArrayBuffer")] limits: napi::bindgen_prelude::Unknown<'_>,
    workers: f64,
) -> napi::Result<BzipStreamStep> {
    use opfs_core::bzip::binding::{parallel_write_limits, write_parallel};
    let source = borrow_array_buffer(source)?;
    let packed = borrow_array_buffer(limits)?;
    let result = (|| {
        let input = buffer_extent(&source, offset, length)?;
        let capacity = native_u32(capacity)? as usize;
        let workers = native_u32(workers)?;
        let limits = parallel_write_limits(&packed, input.len(), capacity, workers)?;
        let mut output = Vec::new();
        output.try_reserve_exact(capacity).map_err(|_| -10)?;
        output.resize(capacity, 0);
        let (receipt, written) = write_parallel(input, &mut output, limits, workers)?;
        output.truncate(written);
        Ok(BzipStreamStep {
            status: 2,
            receipt: Uint8Array::new(receipt.to_vec()),
            bytes: Uint8Array::new(output),
        })
    })();
    Ok(result.unwrap_or_else(|status| BzipStreamStep {
        status,
        receipt: Uint8Array::new(Vec::new()),
        bytes: Uint8Array::new(Vec::new()),
    }))
}

/// Open a session using the same limit record as the C ABI and Wasm.
#[napi]
pub fn create_bzip_stream(
    #[napi(ts_arg_type = "ArrayBuffer")] limits: napi::bindgen_prelude::Unknown<'_>,
) -> napi::Result<Option<BzipStream>> {
    let limits = borrow_array_buffer(limits)?;
    Ok(opfs_core::bzip::binding::Streaming::new(&limits)
        .ok()
        .map(|state| BzipStream {
            inner: Some(Box::new(state)),
        }))
}

#[napi]
impl BzipStream {
    /// Consume an immutable input view for the duration of this call.
    #[napi]
    pub fn step(
        &mut self,
        #[napi(ts_arg_type = "ArrayBuffer")] source: napi::bindgen_prelude::Unknown<'_>,
        offset: f64,
        length: f64,
        capacity: f64,
        final_input: bool,
    ) -> napi::Result<BzipStreamStep> {
        let source = borrow_array_buffer(source)?;
        let result = (|| {
            let span = buffer_extent(&source, offset, length)?;
            let capacity = native_u32(capacity)? as usize;
            let (status, receipt, bytes) = self.inner.as_mut().ok_or(-1)?.step(span, capacity, final_input)?;
            Ok(BzipStreamStep {
                status,
                receipt: Uint8Array::new(receipt.to_vec()),
                bytes: Uint8Array::new(bytes.to_vec()),
            })
        })();
        Ok(result.unwrap_or_else(|status| BzipStreamStep {
            status,
            receipt: Uint8Array::new(Vec::new()),
            bytes: Uint8Array::new(Vec::new()),
        }))
    }

    /// Release the stream's transformed block and staging allocation.
    #[napi]
    pub fn close(&mut self) {
        self.inner = None;
    }
}

/// A bounded BZh1 member writer with explicit workspace release.
#[napi]
pub struct BzipWriter {
    inner: Option<BzipWriteCursor>,
}

enum BzipWriteCursor {
    Serial(Box<opfs_core::bzip::binding::Writing>),
    #[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
    Threaded(Box<opfs_core::bzip::binding::Writing<opfs_core::bzip::write::ParallelWriter>>),
}

/// Open a BZh1 writer using the same limit record as the C ABI.
#[napi]
pub fn create_bzip_writer(
    #[napi(ts_arg_type = "ArrayBuffer")] limits: napi::bindgen_prelude::Unknown<'_>,
) -> napi::Result<Option<BzipWriter>> {
    let limits = borrow_array_buffer(limits)?;
    Ok(opfs_core::bzip::binding::Writing::new(&limits)
        .ok()
        .map(|state| BzipWriter {
            inner: Some(BzipWriteCursor::Serial(Box::new(state))),
        }))
}

/// Open a bounded BZh1 cursor with one to four scoped native lanes.
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
#[napi]
pub fn create_bzip_threaded_writer(
    #[napi(ts_arg_type = "ArrayBuffer")] limits: napi::bindgen_prelude::Unknown<'_>,
    workers: f64,
) -> napi::Result<Option<BzipWriter>> {
    let limits = borrow_array_buffer(limits)?;
    Ok(native_u32(workers)
        .and_then(|count| opfs_core::bzip::binding::Writing::threaded(&limits, count))
        .ok()
        .map(|state| BzipWriter {
            inner: Some(BzipWriteCursor::Threaded(Box::new(state))),
        }))
}

#[napi]
impl BzipWriter {
    /// Consume the admitted input and return owned copies of the successful output and receipt.
    #[napi]
    pub fn step(
        &mut self,
        #[napi(ts_arg_type = "ArrayBuffer")] source: napi::bindgen_prelude::Unknown<'_>,
        offset: f64,
        length: f64,
        capacity: f64,
        final_input: bool,
    ) -> napi::Result<BzipStreamStep> {
        let source = borrow_array_buffer(source)?;
        let result = (|| {
            let span = buffer_extent(&source, offset, length)?;
            let capacity = native_u32(capacity)? as usize;
            let (status, receipt, bytes) = match self.inner.as_mut().ok_or(-1)? {
                BzipWriteCursor::Serial(writer) => writer.step(span, capacity, final_input),
                #[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
                BzipWriteCursor::Threaded(writer) => writer.step(span, capacity, final_input),
            }?;
            Ok(BzipStreamStep {
                status,
                receipt: Uint8Array::new(receipt.to_vec()),
                bytes: Uint8Array::new(bytes.to_vec()),
            })
        })();
        Ok(result.unwrap_or_else(|status| BzipStreamStep {
            status,
            receipt: Uint8Array::new(Vec::new()),
            bytes: Uint8Array::new(Vec::new()),
        }))
    }

    /// Release the writer workspace. Previously returned buffers remain valid.
    #[napi]
    pub fn close(&mut self) {
        self.inner = None;
    }
}

/// One LZMA or LZMA2 stream's dictionary, model and range coder, for `createLzmaDecoder`.
#[napi]
pub struct Lzma {
    inner: Box<opfs_core::lzma::Lzma>,
    out: Vec<u8>,
    written: usize,
}

#[napi]
impl Lzma {
    /// A state with a dictionary of `dictionary` bytes (1..=64 MiB).
    ///
    /// # Errors
    ///
    /// Throws for a size outside 1..=64 MiB, or when the dictionary cannot be allocated.
    #[napi(constructor)]
    pub fn new(dictionary: u32) -> napi::Result<Self> {
        if dictionary == 0 || dictionary > 64 * 1024 * 1024 {
            return Err(napi::Error::new(
                napi::Status::InvalidArg,
                "LZMA dictionary size is out of range.",
            ));
        }
        let inner = opfs_core::lzma::Lzma::new(dictionary as usize)
            .ok_or_else(|| napi::Error::new(napi::Status::GenericFailure, "LZMA dictionary could not be allocated."))?;
        Ok(Self {
            inner: Box::new(inner),
            out: Vec::new(),
            written: 0,
        })
    }

    /// Runs operation `op` (see `opfs_core::lzma::Lzma::call`) with the twenty counters in `numbers` and room for
    /// `out_len` output bytes. Returns the twenty counters after the call, then the status. [`Lzma::output`] copies
    /// out the bytes that the call wrote.
    #[napi]
    #[allow(clippy::cast_possible_truncation, clippy::needless_pass_by_value)]
    pub fn call(&mut self, op: u32, window: Uint8Array, numbers: Float64Array, out_len: u32) -> Float64Array {
        let mut values = numbers.to_vec();
        values.resize(opfs_core::lzma::NUMBERS, 0.0);
        if self.out.len() < out_len as usize {
            self.out.resize(out_len as usize, 0);
        }
        let status = self
            .inner
            .call(op, &window, &mut self.out[..out_len as usize], &mut values);
        self.written = (values[9] as usize).min(out_len as usize);
        values.push(f64::from(status));
        Float64Array::new(values)
    }

    /// A copy of the bytes that the last call wrote.
    #[napi]
    pub fn output(&self) -> Uint8Array {
        Uint8Array::new(self.out[..self.written].to_vec())
    }
}

/// Reads a verified range from an immutable, buffered XZ stream.
#[napi]
#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
pub fn xz_read(source: Uint8Array, offset: f64, length: f64) -> napi::Result<Uint8Array> {
    if !(0.0..=9_007_199_254_740_991.0).contains(&offset) || offset.fract() != 0.0 {
        return Err(napi::Error::from_reason("Invalid XZ range offset"));
    }
    if !length.is_finite() || length < 0.0 || length.fract() != 0.0 {
        return Err(napi::Error::from_reason("Invalid XZ range length"));
    }
    if length > opfs_core::xz::MAX_OUTPUT as f64 {
        return Err(napi::Error::from_reason("XZ read failed (-19)"));
    }
    opfs_core::xz::read_range(&source, offset as u64, length as usize)
        .map(Uint8Array::new)
        .map_err(|error| napi::Error::from_reason(format!("XZ read failed ({})", error as i32)))
}

/// A Snappy binding status and its owned output. A failed call returns no bytes.
#[napi(object)]
pub struct SnappyChunk {
    /// Zero means success, otherwise the common C ABI status.
    pub status: i32,
    /// Bytes owned by the JavaScript result.
    pub bytes: Uint8Array,
}

/// Owned Lzip output or a negative ABI status.
#[napi(object)]
pub struct LzipMember {
    /// Zero on success.
    pub status: i32,
    /// Owned encoded or decoded bytes. An error returns an empty array.
    pub bytes: Uint8Array,
}

/// Decode one exact Lzip member from a borrowed plain ArrayBuffer.
#[napi]
pub fn lzip_member(
    #[napi(ts_arg_type = "ArrayBuffer")] source: napi::bindgen_prelude::Unknown<'_>,
    offset: f64,
    size: f64,
    length: f64,
) -> napi::Result<LzipMember> {
    let source = borrow_array_buffer(source)?;
    Ok(lzip_result(buffer_extent(&source, offset, size).and_then(|member| {
        opfs_core::lzip::binding::read(member, native_u32(length)?)
    })))
}

/// Encode one complete Lzip member from a borrowed plain ArrayBuffer.
#[napi]
pub fn lzip_write_member(
    #[napi(ts_arg_type = "ArrayBuffer")] source: napi::bindgen_prelude::Unknown<'_>,
    offset: f64,
    size: f64,
    capacity: f64,
) -> napi::Result<LzipMember> {
    let source = borrow_array_buffer(source)?;
    Ok(lzip_result(buffer_extent(&source, offset, size).and_then(|input| {
        opfs_core::lzip::binding::write(input, native_u32(capacity)?)
    })))
}

/// Encode a complete Lzip archive from a borrowed plain ArrayBuffer with native lanes.
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
#[napi]
pub fn lzip_write_parallel(
    #[napi(ts_arg_type = "ArrayBuffer")] source: napi::bindgen_prelude::Unknown<'_>,
    offset: f64,
    size: f64,
    capacity: f64,
    member_bytes: f64,
    workers: f64,
) -> napi::Result<LzipMember> {
    let source = borrow_array_buffer(source)?;
    Ok(lzip_result(buffer_extent(&source, offset, size).and_then(|input| {
        opfs_core::lzip::binding::write_parallel(
            input,
            native_u32(capacity)?,
            native_u32(member_bytes)?,
            native_u32(workers)?,
        )
    })))
}

fn lzip_result(result: Result<Vec<u8>, i32>) -> LzipMember {
    match result {
        Ok(bytes) => LzipMember {
            status: 0,
            bytes: bytes.into(),
        },
        Err(status) => LzipMember {
            status,
            bytes: Vec::new().into(),
        },
    }
}

/// Verify a Snappy data chunk borrowed from a plain ArrayBuffer.
#[napi(js_name = "snappyChunk")]
pub fn snappy_chunk(
    kind: f64,
    #[napi(ts_arg_type = "ArrayBuffer")] source: napi::bindgen_prelude::Unknown<'_>,
    offset: f64,
    size: f64,
    length: f64,
) -> napi::Result<SnappyChunk> {
    let source = borrow_array_buffer(source)?;
    let result = (|| {
        let body = buffer_extent(&source, offset, size)?;
        opfs_core::snappy::binding::read(native_u32(kind)?, body, native_u32(length)?)
    })();
    Ok(match result {
        Ok(bytes) => SnappyChunk {
            status: 0,
            bytes: bytes.into(),
        },
        Err(status) => SnappyChunk {
            status,
            bytes: Vec::new().into(),
        },
    })
}

/// Write one complete Snappy data packet from a borrowed plain ArrayBuffer.
#[napi(js_name = "snappyWriteChunk")]
pub fn snappy_write_chunk(
    strategy: f64,
    #[napi(ts_arg_type = "ArrayBuffer")] source: napi::bindgen_prelude::Unknown<'_>,
    offset: f64,
    size: f64,
) -> napi::Result<SnappyChunk> {
    let source = borrow_array_buffer(source)?;
    let result = (|| {
        use opfs_core::snappy::{CHUNK_BYTES, binding};
        let plain = buffer_extent(&source, offset, size)?;
        if plain.len() > CHUNK_BYTES {
            return Err(binding::LIMIT);
        }
        binding::write(native_u32(strategy)?, plain, (plain.len() + 8) as u32)
    })();
    Ok(match result {
        Ok(bytes) => SnappyChunk {
            status: 0,
            bytes: bytes.into(),
        },
        Err(status) => SnappyChunk {
            status,
            bytes: Vec::new().into(),
        },
    })
}

/// Verify a complete Snappy frame with scoped native workers and return one owned buffer.
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
#[napi]
pub fn snappy_read_parallel(
    #[napi(ts_arg_type = "ArrayBuffer")] source: napi::bindgen_prelude::Unknown<'_>,
    offset: f64,
    size: f64,
    capacity: f64,
    chunks: f64,
    workers: f64,
) -> napi::Result<SnappyChunk> {
    let source = borrow_array_buffer(source)?;
    let result = (|| {
        let wire = buffer_extent(&source, offset, size)?;
        opfs_core::snappy::binding::read_parallel(
            wire,
            native_u32(capacity)?,
            native_u32(chunks)?,
            native_u32(workers)?,
        )
    })();
    Ok(match result {
        Ok(bytes) => SnappyChunk {
            status: 0,
            bytes: bytes.into(),
        },
        Err(status) => SnappyChunk {
            status,
            bytes: Vec::new().into(),
        },
    })
}

/// Write a complete Snappy frame into JavaScript-owned bytes after joining all scoped lanes.
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
#[napi]
pub fn snappy_write_parallel(
    strategy: f64,
    #[napi(ts_arg_type = "ArrayBuffer")] source: napi::bindgen_prelude::Unknown<'_>,
    offset: f64,
    size: f64,
    capacity: f64,
    chunks: f64,
    workers: f64,
) -> napi::Result<SnappyChunk> {
    let source = borrow_array_buffer(source)?;
    let result = (|| {
        let plain = buffer_extent(&source, offset, size)?;
        opfs_core::snappy::binding::write_parallel(
            native_u32(strategy)?,
            plain,
            native_u32(capacity)?,
            native_u32(chunks)?,
            native_u32(workers)?,
        )
    })();
    Ok(match result {
        Ok(bytes) => SnappyChunk {
            status: 0,
            bytes: bytes.into(),
        },
        Err(status) => SnappyChunk {
            status,
            bytes: Vec::new().into(),
        },
    })
}

/// A verified buffered BinHex selection and its encoded success status.
#[napi(object)]
pub struct BinhexSelection {
    /// Exact bytes from the selected fork.
    pub bytes: Uint8Array,
    /// Receipt status defined by the portable BinHex ABI.
    pub status: i32,
}

/// Reads an exact verified BinHex fork range using the portable core.
#[napi]
#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
pub fn binhex_read(source: Uint8Array, offset: f64, length: f64, flags: u32) -> napi::Result<BinhexSelection> {
    let valid = |value: f64| (0.0..=f64::from(u32::MAX)).contains(&value) && value.fract() == 0.0;
    if !valid(offset) || !valid(length) {
        return Err(napi::Error::from_reason("BinHex read failed (-1)"));
    }
    opfs_core::binhex::binding::read(&source, offset as u32, length as u32, flags)
        .map(|(bytes, receipt)| BinhexSelection {
            status: opfs_core::binhex::binding::status(&receipt),
            bytes: Uint8Array::new(bytes),
        })
        .map_err(|error| napi::Error::from_reason(format!("BinHex read failed ({error})")))
}

/// Return an owned packet describing the verified buffered XAR index.
#[napi]
pub fn xar_index(
    #[napi(ts_arg_type = "ArrayBuffer")] source: napi::bindgen_prelude::Unknown<'_>,
    source_at: f64,
    source_len: f64,
) -> napi::Result<Uint8Array> {
    let source = borrow_array_buffer(source)?;
    buffer_extent(&source, source_at, source_len)
        .and_then(opfs_core::xar::binding::index)
        .map(Uint8Array::new)
        .map_err(|status| napi::Error::from_reason(format!("XAR index failed ({status})")))
}

/// A buffered XAR member and its fixed-width receipt.
#[napi(object)]
pub struct XarSelection {
    /// Owned bytes from the decoded selection.
    pub bytes: Uint8Array,
    /// Little-endian work counts and separate checksum statuses.
    pub receipt: Uint8Array,
}

/// Read an exact XAR member range from ordinary ArrayBuffer memory.
#[napi]
pub fn xar_read(
    #[napi(ts_arg_type = "ArrayBuffer")] source: napi::bindgen_prelude::Unknown<'_>,
    source_at: f64,
    source_len: f64,
    #[napi(ts_arg_type = "ArrayBuffer")] path: napi::bindgen_prelude::Unknown<'_>,
    offset: f64,
    length: f64,
    flags: f64,
) -> napi::Result<XarSelection> {
    use opfs_core::xar::binding;
    let source = borrow_array_buffer(source)?;
    let path = borrow_array_buffer(path)?;
    let selection = (|| {
        let source = buffer_extent(&source, source_at, source_len)?;
        let length = native_u32(length)? as usize;
        if !(0.0..=9_007_199_254_740_991.0).contains(&offset) || offset.fract() != 0.0 {
            return Err(binding::RANGE);
        }
        binding::read(source, &path, offset as u64, length, native_u32(flags)?)
    })();
    selection
        .map(|(bytes, receipt)| XarSelection {
            bytes: Uint8Array::new(bytes),
            receipt: Uint8Array::new(binding::encode_receipt(&receipt).to_vec()),
        })
        .map_err(|status| napi::Error::from_reason(format!("XAR read failed ({status})")))
}

/// Read XAR selections into one owned packet after every lane has joined.
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
#[napi]
pub fn xar_batch(
    #[napi(ts_arg_type = "ArrayBuffer")] source: napi::bindgen_prelude::Unknown<'_>,
    source_at: f64,
    source_len: f64,
    #[napi(ts_arg_type = "ArrayBuffer")] request: napi::bindgen_prelude::Unknown<'_>,
    workers: f64,
    flags: f64,
) -> napi::Result<Uint8Array> {
    let source = borrow_array_buffer(source)?;
    let request = borrow_array_buffer(request)?;
    let result = (|| {
        let source = buffer_extent(&source, source_at, source_len)?;
        opfs_core::xar::binding::batch(source, &request, native_u32(workers)?, native_u32(flags)?, None)
    })();
    result
        .map(Uint8Array::new)
        .map_err(|status| napi::Error::from_reason(format!("XAR batch failed ({status})")))
}

/// Read a member through a synchronous JavaScript positional source.
/// Archive statuses are returned as numbers; callback exceptions are thrown as supplied.
#[napi]
pub fn xar_read_at(
    env: Env,
    source_len: f64,
    #[napi(ts_arg_type = "(offset: number, length: number) => ArrayBuffer | null")] read: Function<
        '_,
        FnArgs<(f64, u32)>,
        Unknown<'_>,
    >,
    path: String,
    offset: f64,
    length: f64,
    flags: f64,
) -> napi::Result<Either<XarSelection, i32>> {
    use opfs_core::xar::binding;
    let (Ok(source_len), Ok(offset), Ok(length), Ok(flags)) = (
        xar_safe_u64(source_len),
        xar_safe_u64(offset),
        native_u32(length),
        native_u32(flags),
    ) else {
        return Ok(Either::B(binding::RANGE));
    };
    let result = binding::read_at(
        source_len,
        xar_callback(env, read),
        path.as_bytes(),
        offset,
        length as usize,
        flags,
    );
    xar_at_result(result, |(bytes, receipt)| XarSelection {
        bytes: Uint8Array::new(bytes),
        receipt: Uint8Array::new(binding::encode_receipt(&receipt).to_vec()),
    })
}

/// Verify an XAR index from a synchronous JavaScript positional source.
#[napi]
pub fn xar_index_at(
    env: Env,
    source_len: f64,
    #[napi(ts_arg_type = "(offset: number, length: number) => ArrayBuffer | null")] read: Function<
        '_,
        FnArgs<(f64, u32)>,
        Unknown<'_>,
    >,
) -> napi::Result<Either<Uint8Array, i32>> {
    let Ok(source_len) = xar_safe_u64(source_len) else {
        return Ok(Either::B(opfs_core::xar::binding::RANGE));
    };
    xar_at_result(
        opfs_core::xar::binding::index_at(source_len, xar_callback(env, read)),
        Uint8Array::new,
    )
}

/// Read a positional batch into an owned packet after all selections succeed.
#[napi]
pub fn xar_batch_at(
    env: Env,
    source_len: f64,
    #[napi(ts_arg_type = "(offset: number, length: number) => ArrayBuffer | null")] read: Function<
        '_,
        FnArgs<(f64, u32)>,
        Unknown<'_>,
    >,
    #[napi(ts_arg_type = "ArrayBuffer")] request: Unknown<'_>,
    flags: f64,
) -> napi::Result<Either<Uint8Array, i32>> {
    use opfs_core::xar::binding;

    let (Ok(source_len), Ok(flags)) = (xar_safe_u64(source_len), native_u32(flags)) else {
        return Ok(Either::B(binding::RANGE));
    };
    let request = {
        let bytes = borrow_array_buffer(request)?;
        if bytes.len() > binding::MAX_BATCH_REQUEST {
            return Ok(Either::B(binding::LIMIT));
        }
        // The callback can reenter JavaScript and mutate or detach the input buffer.
        bytes.to_vec()
    };
    xar_at_result(
        binding::batch_at(source_len, xar_callback(env, read), &request, flags, None),
        Uint8Array::new,
    )
}

/// JavaScript Number positions must survive the trip in both directions.
fn xar_safe_u64(value: f64) -> Result<u64, i32> {
    if value.fract() == 0.0 && (0.0..=9_007_199_254_740_991.0).contains(&value) {
        Ok(value as u64)
    } else {
        Err(opfs_core::xar::binding::RANGE)
    }
}

/// Copy each callback result before closing its handle scope. JavaScript never
/// views the Rust destination, and no borrowed JS bytes cross a callback.
/// A null result signals that the facade will rethrow its original exception.
fn xar_callback<'a>(
    env: Env,
    read: Function<'a, FnArgs<(f64, u32)>, Unknown<'a>>,
) -> impl FnMut(u64, &mut [u8]) -> Result<(), Option<napi::Error>> + 'a {
    move |offset, output| {
        let filled = env.run_in_scope(|| {
            let value = read.call((offset as f64, output.len() as u32).into())?;
            if value.get_type()? == napi::ValueType::Null {
                return Ok(false);
            }
            let bytes = borrow_array_buffer(value)?;
            if bytes.len() != output.len() {
                return Err(napi::Error::from_reason(
                    "XAR positional reader returned a short or oversized span.",
                ));
            }
            output.copy_from_slice(&bytes);
            Ok(true)
        });
        filled.map_err(Some)?.then_some(()).ok_or(None)
    }
}

/// Keep a transport exception separate from a numeric archive status.
fn xar_at_result<T, U>(
    result: Result<T, opfs_core::xar::binding::AtError<Option<napi::Error>>>,
    encode: impl FnOnce(T) -> U,
) -> napi::Result<Either<U, i32>> {
    use opfs_core::xar::binding::AtError;
    match result {
        Ok(value) => Ok(Either::A(encode(value))),
        Err(AtError::Status(status)) => Ok(Either::B(status)),
        Err(AtError::Source(Some(error))) => Err(error),
        Err(AtError::Source(None)) => Ok(Either::B(opfs_core::xar::binding::SOURCE)),
    }
}

/// An incremental DEFLATE step with an owned output prefix.
#[napi(object)]
pub struct DeflateStep {
    /// Input bytes acquired during this call.
    pub read: u32,
    /// The output prefix from this step.
    pub bytes: Uint8Array,
    /// 0 requests input, 1 requests output, and 2 confirms end of stream.
    pub status: i32,
}

/// An independent DEFLATE stream. The adapter closes its state explicitly on dispose.
#[napi]
pub struct DeflateStream {
    inner: Option<Box<opfs_core::deflate::binding::Streaming>>,
}

#[napi]
impl DeflateStream {
    /// Open a raw, zlib or gzip decoder with cumulative work limits.
    #[napi(constructor)]
    pub fn new(format: u32, input: u32, output: u32, blocks: u32) -> napi::Result<Self> {
        opfs_core::deflate::binding::Streaming::new(format, input, output, blocks)
            .map(|state| Self {
                inner: Some(Box::new(state)),
            })
            .map_err(deflate_stream_error)
    }

    /// Decode one input span and return its consumed count and output prefix.
    #[napi]
    pub fn step(&mut self, input: Uint8Array, capacity: u32, final_input: bool) -> napi::Result<DeflateStep> {
        let decoder = self.inner.as_mut().ok_or_else(|| deflate_stream_error(-1))?;
        let (step, bytes) = decoder
            .step(&input, capacity, final_input)
            .map_err(deflate_stream_error)?;
        Ok(DeflateStep {
            read: step.read as u32,
            status: opfs_core::deflate::binding::stream_status(step.status),
            bytes: Uint8Array::new(bytes.to_vec()),
        })
    }

    /// Release the history and staging buffers. Closing more than once is harmless.
    #[napi]
    pub fn close(&mut self) {
        self.inner = None;
    }
}

/// Opens a zlib stream using a prepared preset dictionary.
#[napi]
pub fn create_zlib_dictionary_decoder(
    id: u32,
    suffix: Uint8Array,
    input: u32,
    output: u32,
    blocks: u32,
) -> napi::Result<DeflateStream> {
    opfs_core::deflate::binding::Streaming::zlib_dictionary(id, &suffix, input, output, blocks)
        .map(|state| DeflateStream {
            inner: Some(Box::new(state)),
        })
        .map_err(deflate_stream_error)
}

/// Opens a fixed zlib encoder using a prepared preset dictionary.
#[napi]
pub fn create_zlib_dictionary_encoder(
    id: u32,
    suffix: Uint8Array,
    input: u32,
    output: u32,
    blocks: u32,
) -> napi::Result<DeflateEncoder> {
    opfs_core::deflate::binding::StreamingWriter::zlib_dictionary(id, &suffix, input, output, blocks)
        .map(|state| DeflateEncoder { inner: Some(state) })
        .map_err(deflate_stream_error)
}

/// Transactional prefix and metadata from one native LZ4 frame step.
#[napi(object)]
pub struct Lz4FrameStep {
    /// Input, output, completion or a negative refusal status.
    pub status: i32,
    /// Fixed-width progress metadata, empty when a step failed.
    pub receipt: Uint8Array,
    /// Owned plaintext prefix, empty when a step failed.
    pub bytes: Uint8Array,
}

/// Decode one complete frame with scoped native workers. The initial slice must use
/// non-shared backing. Receipt and output become visible to JavaScript after the workers join.
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
#[napi]
pub fn lz4_frame_read_parallel(
    #[napi(ts_arg_type = "ArrayBuffer")] source: napi::bindgen_prelude::Unknown<'_>,
    offset: f64,
    length: f64,
    capacity: f64,
    block_bytes: f64,
    blocks: f64,
    workers: f64,
) -> napi::Result<Lz4FrameStep> {
    let source = borrow_array_buffer(source)?;
    let result = buffer_extent(&source, offset, length)
        .and_then(|input| read_buffered_lz4(input, capacity, block_bytes, blocks, workers, false));
    Ok(lz4_buffered_result(result))
}

/// Decode one complete legacy frame into owned output after all scoped workers join.
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
#[napi]
pub fn lz4_legacy_frame_read_parallel(
    #[napi(ts_arg_type = "ArrayBuffer")] source: napi::bindgen_prelude::Unknown<'_>,
    offset: f64,
    length: f64,
    capacity: f64,
    block_bytes: f64,
    blocks: f64,
    workers: f64,
) -> napi::Result<Lz4FrameStep> {
    let source = borrow_array_buffer(source)?;
    let result = buffer_extent(&source, offset, length)
        .and_then(|input| read_buffered_lz4(input, capacity, block_bytes, blocks, workers, true));
    Ok(lz4_buffered_result(result))
}

/// Validate the complete-buffer contract before allocating a Rust-owned destination.
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
fn read_buffered_lz4(
    input: &[u8],
    capacity: f64,
    block_bytes: f64,
    blocks: f64,
    workers: f64,
    legacy: bool,
) -> Result<([u8; opfs_core::lz4::binding::RECEIPT_BYTES], Vec<u8>), i32> {
    use opfs_core::lz4::{
        LEGACY_BLOCK_BYTES, MAX_BLOCK_BYTES,
        binding::{read_legacy_parallel, read_parallel},
    };
    let capacity = native_u32(capacity)?;
    let block_bytes = native_u32(block_bytes)?;
    let blocks = native_u32(blocks)?;
    let workers = native_u32(workers)?;
    let maximum = if legacy { LEGACY_BLOCK_BYTES } else { MAX_BLOCK_BYTES };
    if !(1..=4).contains(&workers) || !(1..=maximum).contains(&(block_bytes as usize)) {
        return Err(-2);
    }
    let mut output = buffered_lz4_output(capacity)?;
    let read = if legacy { read_legacy_parallel } else { read_parallel };
    let (receipt, written) = read(input, &mut output, block_bytes, blocks, workers)?;
    output.truncate(written);
    Ok((receipt, output))
}

/// Encode one complete legacy frame into owned output after all scoped workers join.
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
#[napi]
pub fn lz4_legacy_frame_write_parallel(
    #[napi(ts_arg_type = "ArrayBuffer")] source: napi::bindgen_prelude::Unknown<'_>,
    offset: f64,
    length: f64,
    capacity: f64,
    blocks: f64,
    workers: f64,
) -> napi::Result<Lz4FrameStep> {
    use opfs_core::lz4::binding::write_legacy_parallel;
    let source = borrow_array_buffer(source)?;
    let result = (|| {
        let input = buffer_extent(&source, offset, length)?;
        let capacity = native_u32(capacity)?;
        let blocks = native_u32(blocks)?;
        let workers = native_u32(workers)?;
        if !(1..=4).contains(&workers) {
            return Err(-2);
        }
        let mut output = buffered_lz4_output(capacity)?;
        let (receipt, written) = write_legacy_parallel(input, &mut output, blocks, workers)?;
        output.truncate(written);
        output.shrink_to_fit();
        Ok((receipt, output))
    })();
    Ok(lz4_buffered_result(result))
}

#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
fn buffered_lz4_output(capacity: u32) -> Result<Vec<u8>, i32> {
    if capacity > opfs_core::lz4::binding::MAX_BUFFERED_OUTPUT {
        return Err(-10);
    }
    let mut output = Vec::new();
    output.try_reserve_exact(capacity as usize).map_err(|_| -10)?;
    output.resize(capacity as usize, 0);
    Ok(output)
}

#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
fn lz4_buffered_result<const RECEIPT: usize>(result: Result<([u8; RECEIPT], Vec<u8>), i32>) -> Lz4FrameStep {
    match result {
        Ok((receipt, bytes)) => Lz4FrameStep {
            status: 2,
            receipt: Uint8Array::new(receipt.to_vec()),
            bytes: Uint8Array::new(bytes),
        },
        Err(status) => Lz4FrameStep {
            status,
            receipt: Uint8Array::new(Vec::new()),
            bytes: Uint8Array::new(Vec::new()),
        },
    }
}

/// Write a complete LZ4 frame on scoped native workers. JavaScript receives owned bytes only
/// after the frame and receipt are complete. Scope and lifetime match the native frame reader.
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
#[napi]
#[allow(clippy::too_many_arguments, reason = "Matches the numeric LZ4 writer ABI")]
pub fn lz4_frame_write_parallel(
    #[napi(ts_arg_type = "ArrayBuffer")] source: napi::bindgen_prelude::Unknown<'_>,
    offset: f64,
    length: f64,
    capacity: f64,
    block_bytes: f64,
    blocks: f64,
    flags: f64,
    size: f64,
    workers: f64,
) -> napi::Result<Lz4FrameStep> {
    let source = borrow_array_buffer(source)?;
    let result = buffer_extent(&source, offset, length)
        .and_then(|input| write_buffered_lz4(input, [capacity, block_bytes, blocks, flags, size, workers], None));
    Ok(lz4_buffered_result(result))
}

/// Write a complete frame with a borrowed preset. The native call holds both JavaScript
/// buffers live until the scoped workers join and retains neither after return.
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
#[napi]
#[allow(clippy::too_many_arguments, reason = "Matches the numeric LZ4 writer ABI")]
pub fn lz4_frame_write_dictionary_parallel(
    #[napi(ts_arg_type = "ArrayBuffer")] source: napi::bindgen_prelude::Unknown<'_>,
    offset: f64,
    length: f64,
    capacity: f64,
    block_bytes: f64,
    blocks: f64,
    flags: f64,
    size: f64,
    workers: f64,
    id: f64,
    #[napi(ts_arg_type = "ArrayBuffer")] preset: napi::bindgen_prelude::Unknown<'_>,
    preset_offset: f64,
    preset_length: f64,
) -> napi::Result<Lz4FrameStep> {
    let source = borrow_array_buffer(source)?;
    let preset = borrow_array_buffer(preset)?;
    let result = (|| {
        let input = buffer_extent(&source, offset, length)?;
        let history = buffer_extent(&preset, preset_offset, preset_length)?;
        write_buffered_lz4(
            input,
            [capacity, block_bytes, blocks, flags, size, workers],
            Some((native_u32(id)?, history)),
        )
    })();
    Ok(lz4_buffered_result(result))
}

/// Admit numbers, preset, and destination before borrowing either input on native workers.
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
fn write_buffered_lz4(
    input: &[u8],
    [capacity, block_bytes, blocks, flags, size, workers]: [f64; 6],
    preset: Option<(u32, &[u8])>,
) -> Result<([u8; opfs_core::lz4::binding::WRITE_RECEIPT_BYTES], Vec<u8>), i32> {
    use opfs_core::lz4::binding::{admit_writer_options, write_parallel_with_dictionary, writer_dictionary};
    let capacity = native_u32(capacity)?;
    let block_bytes = native_u32(block_bytes)?;
    let blocks = native_u32(blocks)?;
    let flags = native_u32(flags)?;
    let size = native_u32(size)?;
    let workers = native_u32(workers)?;
    let (id, history) = preset.unwrap_or((0, &[]));
    if preset.is_none() && flags & 16 != 0 {
        return Err(-2);
    }
    let (writer_flags, _) = writer_dictionary(flags, id, history)?;
    admit_writer_options(block_bytes, writer_flags, size)?;
    if !(1..=4).contains(&workers) {
        return Err(-2);
    }
    let mut output = buffered_lz4_output(capacity)?;
    let (receipt, written) = write_parallel_with_dictionary(
        input,
        &mut output,
        block_bytes,
        blocks,
        flags,
        size,
        workers,
        id,
        history,
    )?;
    output.truncate(written);
    output.shrink_to_fit();
    Ok((receipt, output))
}

/// One complete bounded LZ4 frame, owned by the caller until close.
#[napi]
pub struct Lz4Frame {
    inner: Option<opfs_core::lz4::binding::StreamingFrame>,
}

/// Open a legacy reader that uses the regular frame step and offer protocol.
#[napi]
pub fn create_legacy_lz4_frame(input: f64, decoded: f64, block_bytes: f64, blocks: f64) -> napi::Result<Lz4Frame> {
    let open = || {
        opfs_core::lz4::binding::StreamingFrame::new_legacy(
            native_u32(input)?,
            native_u32(decoded)?,
            native_u32(block_bytes)?,
            native_u32(blocks)?,
        )
    };
    open()
        .map(|state| Lz4Frame { inner: Some(state) })
        .map_err(|status| napi::Error::from_reason(format!("Legacy LZ4 reader refused limits ({status})")))
}

#[napi]
impl Lz4Frame {
    /// Open a bounded frame decoder.
    #[napi(constructor)]
    pub fn new(input: u32, decoded: u32, block_bytes: u32, blocks: u32) -> napi::Result<Self> {
        opfs_core::lz4::binding::StreamingFrame::new(input, decoded, block_bytes, blocks)
            .map(|state| Self { inner: Some(state) })
            .map_err(|status| napi::Error::from_reason(format!("LZ4 frame refused limits ({status})")))
    }

    /// Consume one bounded span and return owned output and its receipt.
    #[napi]
    pub fn step(&mut self, input: Uint8Array, capacity: u32, final_input: bool) -> Lz4FrameStep {
        match self
            .inner
            .as_mut()
            .ok_or(-1)
            .and_then(|state| state.step(&input, capacity, final_input))
        {
            Ok((status, receipt, bytes)) => Lz4FrameStep {
                status,
                receipt: Uint8Array::new(receipt.to_vec()),
                bytes: Uint8Array::new(bytes.to_vec()),
            },
            Err(status) => Lz4FrameStep {
                status,
                receipt: Uint8Array::new(Vec::new()),
                bytes: Uint8Array::new(Vec::new()),
            },
        }
    }

    /// Measure the next block before it uses the host's shared decoded-byte budget.
    #[napi]
    pub fn offer(&mut self, input: Uint8Array, capacity: u32, final_input: bool, grant: Option<u32>) -> Lz4FrameStep {
        match self
            .inner
            .as_mut()
            .ok_or(-1)
            .and_then(|state| state.offer(&input, capacity, final_input, grant))
        {
            Ok((status, receipt, bytes)) => Lz4FrameStep {
                status,
                receipt: Uint8Array::new(receipt.to_vec()),
                bytes: Uint8Array::new(bytes.to_vec()),
            },
            Err(status) => Lz4FrameStep {
                status,
                receipt: Uint8Array::new(Vec::new()),
                bytes: Uint8Array::new(Vec::new()),
            },
        }
    }

    /// Opt in to dictionary requests before the first governed offer.
    #[napi]
    pub fn enable_dictionaries(&mut self) -> i32 {
        self.inner
            .as_mut()
            .ok_or(-1)
            .and_then(|state| state.enable_dictionaries())
            .err()
            .unwrap_or(0)
    }

    /// Copy the preset selected for a pending descriptor. Undefined indicates no dictionary.
    #[napi]
    pub fn provide_dictionary(
        &mut self,
        offset: f64,
        length: f64,
        #[napi(ts_arg_type = "ArrayBuffer | undefined")] source: Option<napi::bindgen_prelude::Unknown<'_>>,
    ) -> napi::Result<i32> {
        lz4_provide_dictionary(source, offset, length, |bytes| {
            self.inner.as_mut().ok_or(-1)?.provide_dictionary(bytes)
        })
    }

    /// Release the frame's buffers. Closing twice is harmless.
    #[napi]
    pub fn close(&mut self) {
        self.inner = None;
    }
}

/// One bounded sequence, owned by the caller until close.
#[napi]
pub struct Lz4Sequence {
    inner: Option<opfs_core::lz4::binding::StreamingSequence>,
}

#[napi]
impl Lz4Sequence {
    /// Open with cumulative limits covering modern and skippable members.
    #[napi(constructor)]
    pub fn new(input: f64, decoded: f64, block_bytes: f64, blocks: f64, frames: f64) -> napi::Result<Self> {
        Self::open(input, decoded, block_bytes, blocks, frames, false)
    }

    fn open(input: f64, decoded: f64, block_bytes: f64, blocks: f64, frames: f64, mixed: bool) -> napi::Result<Self> {
        use opfs_core::lz4::binding::StreamingSequence;
        let open = if mixed {
            StreamingSequence::new_mixed
        } else {
            StreamingSequence::new
        };
        let limits = || {
            open(
                native_u32(input)?,
                native_u32(decoded)?,
                native_u32(block_bytes)?,
                native_u32(blocks)?,
                native_u32(frames)?,
            )
        };
        limits()
            .map(|state| Self { inner: Some(state) })
            .map_err(|status| napi::Error::from_reason(format!("LZ4 sequence refused limits ({status})")))
    }

    /// Measure the next block before it uses the host's shared decoded-byte budget.
    #[napi]
    pub fn offer(
        &mut self,
        #[napi(ts_arg_type = "ArrayBuffer")] source: napi::bindgen_prelude::Unknown<'_>,
        offset: f64,
        length: f64,
        capacity: f64,
        final_input: bool,
        grant: Option<f64>,
    ) -> napi::Result<Lz4FrameStep> {
        let source = borrow_array_buffer(source)?;
        let result = (|| {
            let span = buffer_extent(&source, offset, length)?;
            let capacity = native_u32(capacity)?;
            let grant = grant.map(native_u32).transpose()?;
            let state = self.inner.as_mut().ok_or(-1)?;
            let receipt_bytes = if state.is_mixed() {
                opfs_core::lz4::binding::MIXED_SEQUENCE_OFFER_BYTES
            } else {
                opfs_core::lz4::binding::SEQUENCE_OFFER_BYTES
            };
            let (status, receipt, bytes) = state.offer_extended(span, capacity, final_input, grant)?;
            Ok(Lz4FrameStep {
                status,
                receipt: Uint8Array::new(receipt[..receipt_bytes].to_vec()),
                bytes: Uint8Array::new(bytes.to_vec()),
            })
        })();
        Ok(result.unwrap_or_else(|status| Lz4FrameStep {
            status,
            receipt: Uint8Array::new(Vec::new()),
            bytes: Uint8Array::new(Vec::new()),
        }))
    }

    /// Opt in to dictionary requests before the first governed offer.
    #[napi]
    pub fn enable_dictionaries(&mut self) -> i32 {
        self.inner
            .as_mut()
            .ok_or(-1)
            .and_then(|state| state.enable_dictionaries())
            .err()
            .unwrap_or(0)
    }

    /// Copy the preset selected for a pending descriptor. Undefined indicates no dictionary.
    #[napi]
    pub fn provide_dictionary(
        &mut self,
        offset: f64,
        length: f64,
        #[napi(ts_arg_type = "ArrayBuffer | undefined")] source: Option<napi::bindgen_prelude::Unknown<'_>>,
    ) -> napi::Result<i32> {
        lz4_provide_dictionary(source, offset, length, |bytes| {
            self.inner.as_mut().ok_or(-1)?.provide_dictionary(bytes)
        })
    }

    /// Release the sequence's buffers. Closing twice is harmless.
    #[napi]
    pub fn close(&mut self) {
        self.inner = None;
    }
}

/// Open one sequence that admits legacy members and reports their completion separately.
#[napi]
pub fn create_mixed_lz4_sequence(
    input: f64,
    decoded: f64,
    block_bytes: f64,
    blocks: f64,
    frames: f64,
) -> napi::Result<Lz4Sequence> {
    Lz4Sequence::open(input, decoded, block_bytes, blocks, frames, true)
}

/// An independent modern LZ4 writer with disposed-state detection.
#[napi]
pub struct Lz4Writer {
    inner: Option<Lz4StreamWriter>,
}

/// Open a legacy writer that uses the regular writer step protocol.
#[napi]
pub fn create_legacy_lz4_writer(input: f64, output: f64, blocks: f64) -> napi::Result<Lz4Writer> {
    let open = || {
        opfs_core::lz4::binding::StreamingEncoder::new_legacy(
            native_u32(input)?,
            native_u32(output)?,
            native_u32(blocks)?,
        )
    };
    open()
        .map(|state| Lz4Writer {
            inner: Some(Lz4StreamWriter::Serial(state)),
        })
        .map_err(|status| napi::Error::from_reason(format!("Legacy LZ4 writer refused limits ({status})")))
}

enum Lz4StreamWriter {
    Serial(opfs_core::lz4::binding::StreamingEncoder),
    #[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
    Threaded(opfs_core::lz4::binding::StreamingParallelEncoder),
}

#[napi]
impl Lz4Writer {
    /// Open with cumulative limits and a validated descriptor.
    #[napi(constructor)]
    pub fn new(input: f64, output: f64, block_bytes: f64, blocks: f64, flags: f64, size: f64) -> napi::Result<Self> {
        let open = || {
            opfs_core::lz4::binding::StreamingEncoder::new(
                native_u32(input)?,
                native_u32(output)?,
                native_u32(block_bytes)?,
                native_u32(blocks)?,
                native_u32(flags)?,
                native_u32(size)?,
            )
        };
        open()
            .map(|state| Self {
                inner: Some(Lz4StreamWriter::Serial(state)),
            })
            .map_err(|status| napi::Error::from_reason(format!("LZ4 writer refused limits ({status})")))
    }

    /// Encode an immutable, non-shared source span, returning an owned output prefix.
    #[napi]
    pub fn step(
        &mut self,
        #[napi(ts_arg_type = "ArrayBuffer")] source: napi::bindgen_prelude::Unknown<'_>,
        offset: f64,
        length: f64,
        capacity: f64,
        final_input: bool,
    ) -> napi::Result<Lz4FrameStep> {
        let source = borrow_array_buffer(source)?;
        let result = (|| {
            let span = buffer_extent(&source, offset, length)?;
            let capacity = native_u32(capacity)?;
            let (status, receipt, bytes) = match self.inner.as_mut().ok_or(-1)? {
                Lz4StreamWriter::Serial(writer) => writer.step(span, capacity, final_input)?,
                #[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
                Lz4StreamWriter::Threaded(writer) => writer.step(span, capacity, final_input)?,
            };
            Ok(Lz4FrameStep {
                status,
                receipt: Uint8Array::new(receipt.to_vec()),
                bytes: Uint8Array::new(bytes.to_vec()),
            })
        })();
        Ok(result.unwrap_or_else(|status| Lz4FrameStep {
            status,
            receipt: Uint8Array::new(Vec::new()),
            bytes: Uint8Array::new(Vec::new()),
        }))
    }

    /// Release the owned scratch. Closing twice is harmless.
    #[napi]
    pub fn close(&mut self) {
        self.inner = None;
    }
}

/// Open a scoped threaded writer with the same span protocol as the sequential constructor.
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
#[napi]
pub fn create_lz4_threaded_writer(
    input: f64,
    output: f64,
    block_bytes: f64,
    blocks: f64,
    flags: f64,
    size: f64,
    workers: f64,
) -> napi::Result<Lz4Writer> {
    let open = || {
        opfs_core::lz4::binding::StreamingParallelEncoder::new(
            native_u32(input)?,
            native_u32(output)?,
            native_u32(block_bytes)?,
            native_u32(blocks)?,
            native_u32(flags)?,
            native_u32(size)?,
            native_u32(workers)?,
        )
    };
    open()
        .map(|state| Lz4Writer {
            inner: Some(Lz4StreamWriter::Threaded(state)),
        })
        .map_err(|status| napi::Error::from_reason(format!("LZ4 writer refused limits ({status})")))
}

/// Open a serial or scoped threaded LZ4 writer and copy the preset from ordinary ArrayBuffer memory.
#[napi]
#[allow(clippy::too_many_arguments)]
pub fn create_lz4_dictionary_writer(
    input: f64,
    output: f64,
    block_bytes: f64,
    blocks: f64,
    flags: f64,
    size: f64,
    id: f64,
    offset: f64,
    length: f64,
    workers: f64,
    #[napi(ts_arg_type = "ArrayBuffer")] preset: napi::bindgen_prelude::Unknown<'_>,
) -> napi::Result<Lz4Writer> {
    use opfs_core::lz4::binding::{StreamingEncoder, writer_dictionary};
    let storage = borrow_array_buffer(preset)?;
    let open = || {
        let bytes = buffer_extent(&storage, offset, length)?;
        let (flags, dictionary) = writer_dictionary(native_u32(flags)?, native_u32(id)?, bytes)?;
        let input = native_u32(input)?;
        let output = native_u32(output)?;
        let block_bytes = native_u32(block_bytes)?;
        let blocks = native_u32(blocks)?;
        let size = native_u32(size)?;
        let workers = native_u32(workers)?;
        #[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
        if workers != 0 {
            return opfs_core::lz4::binding::StreamingParallelEncoder::with_dictionary(
                input,
                output,
                block_bytes,
                blocks,
                flags,
                size,
                workers,
                dictionary,
            )
            .map(Lz4StreamWriter::Threaded);
        }
        if workers != 0 {
            return Err(-2);
        }
        StreamingEncoder::with_dictionary(input, output, block_bytes, blocks, flags, size, dictionary)
            .map(Lz4StreamWriter::Serial)
    };
    open()
        .map(|writer| Lz4Writer { inner: Some(writer) })
        .map_err(|status| napi::Error::from_reason(format!("LZ4 dictionary writer refused limits ({status})")))
}

/// An independent DEFLATE encoder. The adapter closes its state explicitly on disposal.
#[napi]
pub struct DeflateEncoder {
    inner: Option<opfs_core::deflate::binding::StreamingWriter>,
}

#[napi]
impl DeflateEncoder {
    /// Open a raw, zlib or gzip encoder with cumulative work limits.
    #[napi(constructor)]
    pub fn new(format: u32, input: u32, output: u32, blocks: u32, fixed: Option<bool>) -> napi::Result<Self> {
        use opfs_core::deflate::binding::StreamingWriter;
        let state = if fixed == Some(true) {
            StreamingWriter::fixed(format, input, output, blocks)
        } else {
            StreamingWriter::new(format, input, output, blocks)
        };
        state
            .map(|state| Self { inner: Some(state) })
            .map_err(deflate_stream_error)
    }

    /// Encode one input span and return its consumed count and output prefix.
    #[napi]
    pub fn step(&mut self, input: Uint8Array, capacity: u32, final_input: bool) -> napi::Result<DeflateStep> {
        let writer = self.inner.as_mut().ok_or_else(|| deflate_stream_error(-1))?;
        let (step, bytes) = writer
            .step(&input, capacity, final_input)
            .map_err(deflate_stream_error)?;
        Ok(DeflateStep {
            read: step.read as u32,
            status: opfs_core::deflate::binding::stream_status(step.status),
            bytes: Uint8Array::new(bytes.to_vec()),
        })
    }

    /// Release the staging buffers. Closing more than once is harmless.
    #[napi]
    pub fn close(&mut self) {
        self.inner = None;
    }
}

fn deflate_stream_error(status: i32) -> napi::Error {
    napi::Error::from_reason(format!("DEFLATE stream failed ({status})"))
}

/// Decode one exact raw, zlib or gzip stream into an owned Node-API byte array.
#[napi]
pub fn deflate_read(source: Uint8Array, format: u32, length: f64) -> napi::Result<Uint8Array> {
    use opfs_core::deflate::binding;
    if !length.is_finite() || length < 0.0 || length.fract() != 0.0 {
        return Err(napi::Error::from_reason(format!(
            "DEFLATE read failed ({})",
            binding::RANGE
        )));
    }
    if length > binding::MAX_OUTPUT as f64 {
        return Err(napi::Error::from_reason(format!(
            "DEFLATE read failed ({})",
            binding::BUDGET
        )));
    }
    binding::read(&source, format, length as u32)
        .map(Uint8Array::new)
        .map_err(|status| napi::Error::from_reason(format!("DEFLATE read failed ({status})")))
}

/// Write one exact-sized stored raw DEFLATE, zlib or gzip stream.
#[napi]
pub fn deflate_write(source: Uint8Array, format: u32, length: f64) -> napi::Result<Uint8Array> {
    use opfs_core::deflate::binding;
    let result = if !length.is_finite() || length < 0.0 || length.fract() != 0.0 {
        Err(binding::RANGE)
    } else if length > binding::MAX_INPUT as f64 {
        Err(binding::BUDGET)
    } else {
        binding::write(&source, format, length as u32)
    };
    result
        .map(Uint8Array::new)
        .map_err(|status| napi::Error::from_reason(format!("DEFLATE write failed ({status})")))
}

/// Write a fixed-match stream within the supplied encoded byte budget.
#[napi]
pub fn deflate_fixed_write(source: Uint8Array, format: u32, capacity: f64) -> napi::Result<Uint8Array> {
    use opfs_core::deflate::binding;
    let result = if !capacity.is_finite() || capacity < 0.0 || capacity.fract() != 0.0 {
        Err(binding::RANGE)
    } else if capacity > binding::MAX_INPUT as f64 {
        Err(binding::BUDGET)
    } else {
        binding::write_fixed(&source, format, capacity as u32)
    };
    result
        .map(|mut bytes| {
            bytes.shrink_to_fit();
            Uint8Array::new(bytes)
        })
        .map_err(|status| napi::Error::from_reason(format!("DEFLATE write failed ({status})")))
}

/// Write one fixed stream with a nonzero worker limit using a borrowed ArrayBuffer range.
/// SharedArrayBuffer is refused at this boundary. The scoped workers join before returning.
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
#[napi]
pub fn deflate_fixed_write_parallel(
    #[napi(ts_arg_type = "ArrayBuffer")] source: napi::bindgen_prelude::Unknown<'_>,
    offset: f64,
    length: f64,
    format: f64,
    capacity: f64,
    workers: f64,
) -> napi::Result<Uint8Array> {
    let source = borrow_array_buffer(source)?;
    let result = (|| {
        let input = buffer_extent(&source, offset, length)?;
        opfs_core::deflate::binding::write_fixed_parallel(
            input,
            native_u32(format)?,
            native_u32(capacity)?,
            native_u32(workers)?,
        )
    })();
    deflate_parallel_result(result)
}

/// Write a preset zlib stream using native workers. Both buffers must be non-shared.
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
#[napi]
pub fn deflate_fixed_dictionary_write_parallel(
    #[napi(ts_arg_type = "ArrayBuffer")] source: napi::bindgen_prelude::Unknown<'_>,
    offset: f64,
    length: f64,
    id: f64,
    #[napi(ts_arg_type = "ArrayBuffer")] suffix: napi::bindgen_prelude::Unknown<'_>,
    capacity: f64,
    workers: f64,
) -> napi::Result<Uint8Array> {
    let source = borrow_array_buffer(source)?;
    let suffix = borrow_array_buffer(suffix)?;
    let result = (|| {
        let input = buffer_extent(&source, offset, length)?;
        opfs_core::deflate::binding::write_fixed_dictionary_parallel(
            input,
            native_u32(id)?,
            &suffix,
            native_u32(capacity)?,
            native_u32(workers)?,
        )
    })();
    deflate_parallel_result(result)
}

#[allow(unsafe_code)]
fn borrow_array_buffer(
    value: napi::bindgen_prelude::Unknown<'_>,
) -> napi::Result<napi::bindgen_prelude::ArrayBuffer<'_>> {
    use napi::bindgen_prelude::JsValue;
    if !value.is_arraybuffer()? {
        return Err(napi::Error::from_reason("Native input must be an ArrayBuffer."));
    }
    // SAFETY: Node-API confirmed non-shared backing. Callers do not re-enter JavaScript
    // while the slice is live and join any workers before returning.
    unsafe { value.cast() }
}

/// Borrow only ordinary ArrayBuffer memory for the synchronous preset copy.
fn lz4_provide_dictionary(
    source: Option<napi::bindgen_prelude::Unknown<'_>>,
    offset: f64,
    length: f64,
    provide: impl FnOnce(Option<&[u8]>) -> Result<(), i32>,
) -> napi::Result<i32> {
    if !(0.0..=65_536.0).contains(&length) {
        return Ok(-2);
    }
    let result = if let Some(source) = source {
        let buffer = borrow_array_buffer(source)?;
        buffer_extent(&buffer, offset, length).and_then(|bytes| provide(Some(bytes)))
    } else if offset == 0.0 && length == 0.0 {
        provide(None)
    } else {
        Err(-2)
    };
    Ok(result.err().unwrap_or(0))
}

fn native_u32(value: f64) -> Result<u32, i32> {
    if value.fract() == 0.0 && (0.0..=u32::MAX as f64).contains(&value) {
        Ok(value as u32)
    } else {
        Err(opfs_core::deflate::binding::RANGE)
    }
}

fn buffer_extent(source: &[u8], offset: f64, length: f64) -> Result<&[u8], i32> {
    let offset = native_u32(offset)? as usize;
    let length = native_u32(length)? as usize;
    source
        .get(offset..)
        .and_then(|remaining| remaining.get(..length))
        .ok_or(opfs_core::deflate::binding::RANGE)
}

#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
fn deflate_parallel_result(result: Result<Vec<u8>, i32>) -> napi::Result<Uint8Array> {
    result
        .map(|mut bytes| {
            bytes.shrink_to_fit();
            Uint8Array::new(bytes)
        })
        .map_err(|status| napi::Error::from_reason(format!("DEFLATE write failed ({status})")))
}

/// Validates the bounded metadata sent by the portable S3 host.
#[napi]
pub fn s3_check(frame: Uint8Array) -> i32 {
    opfs_s3::wire::check(&frame)
}

/// Plans an S3 multipart upload and returns owned metadata or a negative refusal.
#[napi]
pub fn s3_plan_upload(frame: Uint8Array) -> Either<i32, Uint8Array> {
    match opfs_s3::wire::plan_upload(&frame) {
        Ok(result) => Either::B(result.to_vec().into()),
        Err(status) => Either::A(status),
    }
}
