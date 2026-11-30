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
