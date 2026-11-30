//! The `@okikio/opfs` kernels as a Node-API addon (`@okikio/opfs-native`).
//!
//! `src/native/node.ts` adapts the loaded module. Inputs are borrowed only for the call, and outputs are new
//! buffers. A panic turns into a JavaScript error, because the `native` profile unwinds.

use napi::bindgen_prelude::Uint8Array;
use napi_derive::napi;

/// The protocol version that `src/native/node.ts` checks before it uses the addon.
#[napi]
pub const ABI_VERSION: u32 = 1;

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
