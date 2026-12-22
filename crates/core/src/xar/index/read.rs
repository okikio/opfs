//! Read a selected regular file with separate stored and decoded checksums.

use alloc::borrow::Cow;
use core::ops::Range;

use crate::deflate;

use super::{Catalog, Digest, Encoding, Error, Index, IndexError, SourceError, matches_digest, source, xml::extent};

/// Bounds for a selected read. Complete work is admitted before allocation.
#[derive(Clone, Copy, Debug)]
pub struct ReadLimits {
    /// Maximum stored bytes read, including full checksum coverage when requested.
    pub packed: usize,
    /// Maximum decoded bytes, including bytes outside the selected range.
    pub decoded: usize,
    /// Maximum DEFLATE blocks in a compressed member.
    pub blocks: usize,
    /// Maximum bytes under either single checksum scope.
    pub verify: usize,
    /// Whether to verify the member's declared checksums.
    pub verify_checksums: bool,
}

impl Default for ReadLimits {
    fn default() -> Self {
        Self {
            packed: 16 << 20,
            decoded: 16 << 20,
            blocks: 100_000,
            verify: 1 << 20,
            verify_checksums: true,
        }
    }
}

/// Verification status of one checksum scope.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ChecksumStatus {
    /// The archive declares no checksum for this scope.
    Absent,
    /// The caller requested a read without verifying the declared checksum.
    Pending,
    /// The checksum matched the complete bytes in its scope.
    Verified,
}

/// Work and integrity reported after a selected member read.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Receipt {
    /// Heap bytes read.
    pub packed: usize,
    /// Logical bytes materialized or borrowed.
    pub decoded: usize,
    /// Output bytes written.
    pub written: usize,
    /// Checksum of archived bytes.
    pub archived: ChecksumStatus,
    /// Checksum of decoded bytes.
    pub extracted: ChecksumStatus,
}

impl Index<'_> {
    /// Copy a regular member preview into an exactly sized caller buffer.
    ///
    /// For stored data with verification disabled, reads only the requested span.
    /// Compressed or verified members admit complete bytes and verify the relevant
    /// boundaries before copying to output. Pass 32 KiB of history for zlib.
    ///
    /// # Errors
    ///
    /// Refuses non-files, unknown encoding or requested digest algorithms, invalid
    /// extents, exceeded limits, and framing or checksum errors. Output is unchanged
    /// on error. Offsets are relative to the selected decoded member.
    pub fn read(
        &self,
        entry: usize,
        range: Range<u64>,
        output: &mut [u8],
        history: &mut [u8],
        limits: ReadLimits,
    ) -> Result<Receipt, IndexError> {
        self.data
            .read(entry, range, output, history, limits, source::slice(self.archive))
            .map_err(SourceError::format_only)
    }
}

impl Catalog {
    /// Admit all source and decoded work, then read the selected physical extent.
    pub(super) fn read<'src, E>(
        &self,
        entry: usize,
        range: Range<u64>,
        output: &mut [u8],
        history: &mut [u8],
        limits: ReadLimits,
        mut read: impl FnMut(u64, usize) -> Result<Cow<'src, [u8]>, SourceError<E>>,
    ) -> Result<Receipt, SourceError<E>> {
        let entry = self.entries.get(entry).ok_or(IndexError::Extent)?;
        if entry.kind != "file" {
            return Err(IndexError::Profile.into());
        }
        let length = range.end.checked_sub(range.start).ok_or(IndexError::Extent)?;
        let length = usize::try_from(length).map_err(|_| IndexError::Extent)?;
        if length != output.len() {
            return Err(IndexError::Frame(Error::Size).into());
        }
        let Some(data) = &entry.data else {
            extent(range.start, length as u64, 0)?;
            return Ok(receipt(0, 0, 0, ChecksumStatus::Absent, ChecksumStatus::Absent));
        };
        extent(range.start, length as u64, data.size)?;
        if matches!(data.encoding, Encoding::Other(_)) {
            return Err(IndexError::Profile.into());
        }
        let verify = limits.verify_checksums;
        let archived = pending(data.archived.as_ref());
        let extracted = pending(data.extracted.as_ref());
        let complete =
            data.encoding == Encoding::Zlib || (verify && (data.archived.is_some() || data.extracted.is_some()));
        let stored_range = if complete {
            data.range.clone()
        } else {
            data.range.start + range.start..data.range.start + range.end
        };
        let packed_len = usize::try_from(stored_range.end - stored_range.start).map_err(|_| IndexError::Limit)?;
        let decoded = if complete {
            usize::try_from(data.size).map_err(|_| IndexError::Limit)?
        } else {
            length
        };
        let ceiling = 64 << 20;
        if packed_len > limits.packed.min(ceiling) || decoded > limits.decoded.min(ceiling) {
            return Err(IndexError::Limit.into());
        }
        if verify {
            admit_digest(data.archived.as_ref(), packed_len, limits.verify)?;
            admit_digest(data.extracted.as_ref(), decoded, limits.verify)?;
        }
        // Indexing checked the heap extent against the declared source length.
        // The selected subrange fits that extent even when its offset exceeds usize.
        let packed = read(self.heap_offset as u64 + stored_range.start, packed_len)?;
        if verify {
            check(data.archived.as_ref(), &packed)?;
        }

        let mut scratch;
        let bytes = if data.encoding == Encoding::Zlib {
            scratch = alloc::vec![0; decoded];
            let written = deflate::decode(
                deflate::Format::Zlib,
                &packed,
                &mut scratch,
                history,
                deflate::Limits {
                    input_bytes: packed.len(),
                    output_bytes: decoded,
                    blocks: limits.blocks,
                },
            )
            .map_err(|error| IndexError::Frame(Error::Deflate(error)))?;
            if written != decoded {
                return Err(IndexError::Frame(Error::Size).into());
            }
            scratch.as_slice()
        } else {
            packed.as_ref()
        };
        if verify {
            check(data.extracted.as_ref(), bytes)?;
        }
        output.copy_from_slice(if complete {
            &bytes[range.start as usize..range.end as usize]
        } else {
            bytes
        });
        Ok(receipt(
            packed.len(),
            decoded,
            length,
            if verify && data.archived.is_some() {
                ChecksumStatus::Verified
            } else {
                archived
            },
            if verify && data.extracted.is_some() {
                ChecksumStatus::Verified
            } else {
                extracted
            },
        ))
    }
}

/// Check supported labels and limits before doing any member hash or decode.
fn admit_digest(digest: Option<&Digest>, bytes: usize, limit: usize) -> Result<(), IndexError> {
    if let Some(digest) = digest {
        if !matches!(digest.algorithm.as_str(), "sha1" | "sha256" | "sha512") {
            return Err(IndexError::Profile);
        }
        if bytes > limit.min(16 << 20) {
            return Err(IndexError::Limit);
        }
    }
    Ok(())
}

fn check(digest: Option<&Digest>, bytes: &[u8]) -> Result<(), IndexError> {
    if let Some(digest) = digest {
        if !matches_digest(&digest.algorithm, bytes, &digest.bytes)? {
            return Err(IndexError::Checksum);
        }
    }
    Ok(())
}

fn pending(digest: Option<&Digest>) -> ChecksumStatus {
    if digest.is_some() {
        ChecksumStatus::Pending
    } else {
        ChecksumStatus::Absent
    }
}

fn receipt(
    packed: usize,
    decoded: usize,
    written: usize,
    archived: ChecksumStatus,
    extracted: ChecksumStatus,
) -> Receipt {
    Receipt {
        packed,
        decoded,
        written,
        archived,
        extracted,
    }
}
