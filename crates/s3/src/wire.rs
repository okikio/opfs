//! Bounded metadata protocol for the C ABI, Node-API and Wasm adapters.

use crate::{Error, GetMetadata, ReadPlan};

/// Maximum size of an ABI request. Object bytes never cross this interface.
pub const MAX_FRAME: usize = 2048;
/// Maximum result size in the foreign read profile.
pub const MAX_OUTPUT: usize = 16 * 1024 * 1024;

fn text<'a>(input: &mut &'a [u8]) -> Option<&'a str> {
    let (length, tail) = input.split_at_checked(2)?;
    let size = usize::from(u16::from_le_bytes(length.try_into().ok()?));
    let (value, tail) = tail.split_at_checked(size)?;
    *input = tail;
    core::str::from_utf8(value).ok()
}

fn inspect(frame: &[u8]) -> Result<usize, Error> {
    if frame.len() > MAX_FRAME {
        return Err(Error::Budget);
    }
    let (header, mut fields) = frame.split_at_checked(18).ok_or(Error::Metadata)?;
    let [version, stage, ..] = *header else {
        return Err(Error::Metadata);
    };
    if version != 1 || stage > 1 {
        return Err(Error::Metadata);
    }
    let head = u16::from_le_bytes(header[2..4].try_into().map_err(|_| Error::Metadata)?);
    let get = u16::from_le_bytes(header[4..6].try_into().map_err(|_| Error::Metadata)?);
    let at = u64::from_le_bytes(header[6..14].try_into().map_err(|_| Error::Metadata)?);
    let length = u32::from_le_bytes(header[14..18].try_into().map_err(|_| Error::Metadata)?);
    let key = text(&mut fields).ok_or(Error::Metadata)?;
    let plan = ReadPlan::new(key, at, length as usize, MAX_OUTPUT)?;
    let Some(plan) = plan else {
        return if fields.is_empty() { Ok(0) } else { Err(Error::Metadata) };
    };
    let size = text(&mut fields).ok_or(Error::Metadata)?;
    let revision = text(&mut fields).ok_or(Error::Metadata)?;
    let request = plan.accept_head(head, size, revision)?;
    if stage == 0 {
        return if fields.is_empty() {
            Ok(request.length() as usize)
        } else {
            Err(Error::Metadata)
        };
    }
    let range = text(&mut fields).ok_or(Error::Metadata)?;
    let length = text(&mut fields).ok_or(Error::Metadata)?;
    let encoding = text(&mut fields).ok_or(Error::Metadata)?;
    let revision = text(&mut fields).ok_or(Error::Metadata)?;
    if !fields.is_empty() {
        return Err(Error::Metadata);
    }
    fn optional(value: &str) -> Result<Option<&str>, Error> {
        if value.is_empty() {
            Ok(None)
        } else {
            value.strip_prefix('1').map(Some).ok_or(Error::Metadata)
        }
    }
    request.validate(GetMetadata {
        status: get,
        content_range: range,
        content_length: optional(length)?,
        content_encoding: optional(encoding)?,
        etag: revision,
    })
}

/// Returns the admitted byte count or a stable negative refusal code.
///
/// The version-1 header is little-endian and contains version (u8), stage
/// (u8), HEAD and GET statuses (u16 each), offset (u64) and length (u32).
/// Length-prefixed UTF-8 fields (u16 length) follow in the order key, HEAD
/// length and HEAD ETag. Stage 1 adds GET range, length, encoding and ETag.
/// Optional headers use an empty field for absence and a leading '1' for
/// presence, including a present empty value. An empty read supplies just the key.
#[must_use]
pub fn check(frame: &[u8]) -> i32 {
    match inspect(frame) {
        Ok(length) => length as i32,
        Err(Error::Key) => -21,
        Err(Error::Range) => -22,
        Err(Error::Budget) => -23,
        Err(Error::Missing) => -24,
        Err(Error::Denied) => -25,
        Err(Error::Changed) => -26,
        Err(Error::Status(_)) => -27,
        Err(Error::Metadata | Error::Short | Error::Long) => -28,
    }
}
