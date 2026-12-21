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

/// Width of a version-1 multipart planning request.
pub const UPLOAD_FRAME: usize = 27;
/// Width of the successful multipart plan.
pub const UPLOAD_RESULT: usize = 12;

/// Admit a known-size upload through the foreign metadata ABI.
///
/// The request starts with version 1, then size, preferred part bytes and in-flight bytes (u64),
/// then requested parallel parts (u16). The reply holds actual largest part bytes (u64),
/// part count and admitted parallel parts (u16 each). All integers are little-endian.
/// # Errors
/// Returns the shared range, budget or malformed-metadata status.
pub fn plan_upload(frame: &[u8]) -> Result<[u8; UPLOAD_RESULT], i32> {
    if frame.len() != UPLOAD_FRAME || frame[0] != 1 {
        return Err(-28);
    }
    let word = |offset| -> Result<u64, i32> {
        Ok(u64::from_le_bytes(
            frame[offset..offset + 8].try_into().map_err(|_| -28)?,
        ))
    };
    let limit = crate::upload::Limits {
        part_bytes: word(9)?,
        in_flight_bytes: word(17)?,
        parallel_parts: u16::from_le_bytes([frame[25], frame[26]]),
    };
    let plan = crate::upload::Plan::new(word(1)?, limit).map_err(|error| match error {
        crate::upload::Error::Budget => -23,
        _ => -22,
    })?;
    let mut result = [0; UPLOAD_RESULT];
    let first = plan.part(1).ok_or(-28)?;
    result[..8].copy_from_slice(&first.length.to_le_bytes());
    result[8..10].copy_from_slice(&plan.part_count().to_le_bytes());
    result[10..].copy_from_slice(&plan.parallel_parts().to_le_bytes());
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn multipart_plan_wire_preserves_large_lengths_and_refuses_invalid_frames() {
        let part = 5 * 1024 * 1024 * 1024_u64;
        let mut request = [0; UPLOAD_FRAME];
        request[0] = 1;
        request[1..9].copy_from_slice(&(part * 10000).to_le_bytes());
        request[9..17].copy_from_slice(&part.to_le_bytes());
        request[17..25].copy_from_slice(&(part * 2).to_le_bytes());
        request[25..].copy_from_slice(&4_u16.to_le_bytes());
        let response = plan_upload(&request).unwrap();
        assert_eq!(response[..8], part.to_le_bytes());
        assert_eq!(response[8..10], 10000_u16.to_le_bytes());
        assert_eq!(response[10..], 2_u16.to_le_bytes());
        assert_eq!(plan_upload(&request[..26]), Err(-28));
        request[17..25].copy_from_slice(&(part - 1).to_le_bytes());
        assert_eq!(plan_upload(&request), Err(-23));
        request[0] = 2;
        assert_eq!(plan_upload(&request), Err(-28));
    }
}
