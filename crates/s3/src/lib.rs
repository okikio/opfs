#![doc = include_str!("../README.md")]
#![no_std]
#![forbid(unsafe_code)]

extern crate alloc;

use alloc::vec::Vec;

const MAX_KEY_BYTES: usize = 1024;
const MAX_ETAG_BYTES: usize = 256;
const MAX_RANGE_HEADER_BYTES: usize = 70;

/// Why a bounded read could not produce a result.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Error {
    /// The key is empty or exceeds the UTF-8 byte limit.
    Key,
    /// The requested range overflows or begins past the end of the object.
    Range,
    /// The requested size exceeds the caller's byte budget or allocation failed.
    Budget,
    /// The remote object does not exist.
    Missing,
    /// The remote rejected the caller's authority.
    Denied,
    /// The revision precondition failed or the response names another revision.
    Changed,
    /// The remote returned an unexpected HTTP status.
    Status(u16),
    /// The remote did not provide a valid strong revision or exact range evidence.
    Metadata,
    /// The body ended before the range it declared.
    Short,
    /// The body exceeded the admitted extent.
    Long,
}

fn require_status(actual: u16, expected: u16) -> Result<(), Error> {
    if actual == expected {
        return Ok(());
    }
    Err(match actual {
        401 | 403 => Error::Denied,
        404 => Error::Missing,
        412 => Error::Changed,
        416 => Error::Range,
        status => Error::Status(status),
    })
}

fn strong_etag(value: &str) -> bool {
    value.len() <= MAX_ETAG_BYTES
        && value
            .strip_prefix('"')
            .and_then(|value| value.strip_suffix('"'))
            .is_some_and(|tag| tag.bytes().all(|byte| (33..=126).contains(&byte) && byte != b'"'))
}

fn decimal(value: &str) -> Option<u64> {
    if value.is_empty() || value.len() > 20 || !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    value.parse().ok()
}

fn parse_content_range(value: &str) -> Option<(u64, u64, u64)> {
    if value.len() > MAX_RANGE_HEADER_BYTES {
        return None;
    }
    let (range, total) = value.strip_prefix("bytes ")?.split_once('/')?;
    let (start, end) = range.split_once('-')?;
    Some((decimal(start)?, decimal(end)?, decimal(total)?))
}

/// An admitted nonempty range awaiting the metadata request.
#[derive(Debug)]
pub struct ReadPlan<'key> {
    key: &'key str,
    start: u64,
    end: u64,
}

impl<'key> ReadPlan<'key> {
    /// Validates a decoded key and fixed length before the host acquires resources.
    ///
    /// A valid zero-length request returns `None`; it requires no remote I/O.
    /// The caller supplies the maximum bytes it is willing to retain.
    pub fn new(key: &'key str, start: u64, length: usize, max_bytes: usize) -> Result<Option<Self>, Error> {
        if key.is_empty() || key.len() > MAX_KEY_BYTES {
            return Err(Error::Key);
        }
        if length > max_bytes {
            return Err(Error::Budget);
        }
        if length == 0 {
            return Ok(None);
        }
        let end = start.checked_add(length as u64 - 1).ok_or(Error::Range)?;
        Ok(Some(Self { key, start, end }))
    }

    /// The decoded key to use for the HEAD request. The transport owns URI encoding.
    #[must_use]
    pub const fn key(&self) -> &'key str {
        self.key
    }

    /// Converts a successful HEAD into an exact conditional GET.
    ///
    /// The selected end is clamped at EOF. A strong ETag remains opaque and the
    /// host must send it verbatim as If-Match when dispatching the GET.
    pub fn accept_head<'etag>(self, status: u16, length: &str, etag: &'etag str) -> Result<Get<'key, 'etag>, Error> {
        require_status(status, 200)?;
        if !strong_etag(etag) {
            return Err(Error::Metadata);
        }
        let size = decimal(length).ok_or(Error::Metadata)?;
        if self.start >= size {
            return Err(Error::Range);
        }
        Ok(Get {
            key: self.key,
            start: self.start,
            end: self.end.min(size - 1),
            size,
            etag,
        })
    }
}

/// Conditional GET arguments derived from one HEAD response.
#[derive(Debug)]
pub struct Get<'key, 'etag> {
    key: &'key str,
    start: u64,
    end: u64,
    size: u64,
    etag: &'etag str,
}

/// The GET response fields that determine whether the body belongs to the selected range.
#[derive(Debug)]
pub struct GetMetadata<'headers> {
    /// The HTTP response status.
    pub status: u16,
    /// The Content-Range value from the host, or an empty string if missing.
    pub content_range: &'headers str,
    /// The optional Content-Length value.
    pub content_length: Option<&'headers str>,
    /// The optional Content-Encoding value.
    pub content_encoding: Option<&'headers str>,
    /// The returned strong ETag, or an empty string if missing.
    pub etag: &'headers str,
}

impl<'key, 'etag> Get<'key, 'etag> {
    /// The decoded key to pass to the same transport that acquired HEAD.
    #[must_use]
    pub const fn key(&self) -> &'key str {
        self.key
    }

    /// Inclusive offsets for the HTTP Range header.
    #[must_use]
    pub const fn range(&self) -> (u64, u64) {
        (self.start, self.end)
    }

    /// Number of bytes in the EOF-clamped range.
    #[must_use]
    pub const fn length(&self) -> u64 {
        self.end - self.start + 1
    }

    /// The strong ETag value for If-Match.
    #[must_use]
    pub const fn if_match(&self) -> &'etag str {
        self.etag
    }

    /// Validates GET metadata and returns the exact byte count.
    ///
    /// The host must cancel or release the response when this method fails.
    pub fn validate(&self, response: GetMetadata<'_>) -> Result<usize, Error> {
        require_status(response.status, 206)?;
        if !strong_etag(response.etag) {
            return Err(Error::Metadata);
        }
        if response.etag != self.etag {
            return Err(Error::Changed);
        }
        let length = self.length();
        if response
            .content_encoding
            .is_some_and(|value| !value.trim().eq_ignore_ascii_case("identity"))
            || parse_content_range(response.content_range) != Some((self.start, self.end, self.size))
            || response
                .content_length
                .is_some_and(|value| decimal(value) != Some(length))
        {
            return Err(Error::Metadata);
        }
        usize::try_from(length).map_err(|_| Error::Budget)
    }

    /// Validates the GET response and reserves the entire admitted output.
    pub fn accept(self, response: GetMetadata<'_>) -> Result<Body<'etag>, Error> {
        let expected = self.validate(response)?;
        let mut bytes = Vec::new();
        bytes.try_reserve_exact(expected).map_err(|_| Error::Budget)?;
        Ok(Body {
            bytes,
            expected,
            etag: self.etag,
            too_long: false,
        })
    }
}

/// Privately accumulates bytes in one admitted allocation until the host reports EOF.
#[derive(Debug)]
pub struct Body<'etag> {
    bytes: Vec<u8>,
    expected: usize,
    etag: &'etag str,
    too_long: bool,
}

/// A complete range and the opaque revision that identified its source.
#[derive(Debug)]
pub struct Read<'etag> {
    /// The owned selected bytes.
    pub bytes: Vec<u8>,
    /// The exact revision used to select those bytes.
    pub etag: &'etag str,
}

impl<'etag> Body<'etag> {
    /// Appends a chunk without growing beyond the admitted allocation.
    ///
    /// An oversized chunk permanently invalidates the body, even if the host
    /// attempts to finish it after the error.
    pub fn write(&mut self, chunk: &[u8]) -> Result<(), Error> {
        if self.too_long || chunk.len() > self.expected - self.bytes.len() {
            self.too_long = true;
            return Err(Error::Long);
        }
        self.bytes.extend_from_slice(chunk);
        Ok(())
    }

    /// Releases the result after the host has observed EOF and retired the response.
    pub fn finish(self) -> Result<Read<'etag>, Error> {
        if self.too_long {
            return Err(Error::Long);
        }
        if self.bytes.len() != self.expected {
            return Err(Error::Short);
        }
        Ok(Read {
            bytes: self.bytes,
            etag: self.etag,
        })
    }
}

pub mod put;
pub mod transport;
pub mod upload;
pub mod wire;

#[cfg(test)]
mod tests;
