//! Executes the read through a caller-owned Cargo transport.

use alloc::string::String;

use crate::{Error, Get, GetMetadata, ReadPlan};

/// Metadata owned by the host after retiring the HEAD response.
pub struct Head {
    /// HTTP status.
    pub status: u16,
    /// Content-Length header or an empty string.
    pub length: String,
    /// Strong ETag header or an empty string.
    pub etag: String,
}

/// GET headers and body kept together under one response owner.
pub struct Response<B> {
    /// HTTP status.
    pub status: u16,
    /// Content-Range header or an empty string.
    pub range: String,
    /// Content-Length header.
    pub length: Option<String>,
    /// Content-Encoding header.
    pub encoding: Option<String>,
    /// Strong ETag header or an empty string.
    pub etag: String,
    /// The body owner must retire an unfinished response on drop.
    pub body: B,
}

/// A sequential, identity-encoded body source.
pub trait Body {
    /// Transport-specific failure.
    type Error;

    /// Reads up to the supplied capacity. Zero means EOF and a retired response.
    fn read(&mut self, output: &mut [u8]) -> Result<usize, Self::Error>;
}

/// Host capability for one endpoint and object namespace.
pub trait Transport {
    /// Transport failure, including caller cancellation or deadline.
    type Error;
    /// Response body owner. An unfinished response must be retired on drop.
    type Body: Body<Error = Self::Error>;

    /// Acquires and retires the HEAD response.
    fn head(&mut self, key: &str) -> Result<Head, Self::Error>;
    /// Sends the conditional GET, including If-Match and the inclusive Range.
    fn get(&mut self, request: &Get<'_, '_>) -> Result<Response<Self::Body>, Self::Error>;
}

/// A protocol refusal or the original transport failure.
#[derive(Debug)]
pub enum Failure<E> {
    /// Protocol or budget failure.
    Read(Error),
    /// Host-provided transport failure.
    Transport(E),
}

impl<E> From<Error> for Failure<E> {
    fn from(value: Error) -> Self {
        Self::Read(value)
    }
}

/// An owned range and its revision. An empty local read has no revision evidence.
#[derive(Debug)]
pub struct Range {
    /// The complete selected bytes.
    pub bytes: alloc::vec::Vec<u8>,
    /// The HEAD revision used for the conditional request.
    pub etag: Option<String>,
}

/// Executes a HEAD and ranged GET with a single admitted result allocation.
///
/// The host supplies deadlines, identity encoding, and cancellation. A fixed
/// scratch buffer absorbs transport chunks without retaining upstream buffers.
pub fn read_range<T: Transport>(
    transport: &mut T,
    key: &str,
    at: u64,
    length: usize,
    max_bytes: usize,
) -> Result<Range, Failure<T::Error>> {
    let Some(plan) = ReadPlan::new(key, at, length, max_bytes)? else {
        return Ok(Range {
            bytes: alloc::vec::Vec::new(),
            etag: None,
        });
    };
    let head = transport.head(plan.key()).map_err(Failure::Transport)?;
    let get = plan.accept_head(head.status, &head.length, &head.etag)?;
    let response = transport.get(&get).map_err(Failure::Transport)?;
    let mut body = get.accept(GetMetadata {
        status: response.status,
        content_range: &response.range,
        content_length: response.length.as_deref(),
        content_encoding: response.encoding.as_deref(),
        etag: &response.etag,
    })?;
    let mut input = response.body;
    let mut chunk = [0; 16 * 1024];
    loop {
        let count = input.read(&mut chunk).map_err(Failure::Transport)?;
        if count == 0 {
            break;
        }
        body.write(chunk.get(..count).ok_or(Error::Long)?)?;
    }
    let bytes = body.finish()?.bytes;
    Ok(Range {
        bytes,
        etag: Some(head.etag),
    })
}
