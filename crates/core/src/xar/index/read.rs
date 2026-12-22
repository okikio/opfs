//! Read a selected file body with separate stored and decoded checksums.

use alloc::borrow::Cow;
use core::ops::Range;

use crate::{bzip::stream as bzip, deflate, lzma, xz};

use super::{
    Catalog, Data, Digest, Encoding, Error, Index, IndexError, SourceError, matches_digest, source, xml::extent,
};

/// Bounds for a selected read. Complete work is admitted before allocation.
#[derive(Clone, Copy, Debug)]
pub struct ReadLimits {
    /// Maximum stored bytes read, including full checksum coverage when requested.
    pub packed: usize,
    /// Maximum decoded bytes, including bytes outside the selected range.
    pub decoded: usize,
    /// Maximum codec blocks in a compressed member.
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

/// The value owned by a verified index entry. No target follows a filesystem link.
#[derive(Clone, Copy, Debug)]
pub enum ReadTarget {
    /// Body of the file or validated hardlink at this entry ordinal.
    File(usize),
    /// Opaque extended-attribute bytes of this entry.
    Attribute {
        /// Entry ordinal in the index.
        entry: usize,
        /// Attribute ordinal within that entry.
        attribute: usize,
    },
}

impl Index<'_> {
    /// Copy a file body preview into an exactly sized caller buffer.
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
        self.read_target(ReadTarget::File(entry), range, output, history, limits)
    }

    /// Read a file body or extended attribute with the same checksum and work limits.
    ///
    /// # Errors
    /// Invalid targets, ranges, budgets and integrity failures preserve the destination.
    pub fn read_target(
        &self,
        target: ReadTarget,
        range: Range<u64>,
        output: &mut [u8],
        history: &mut [u8],
        limits: ReadLimits,
    ) -> Result<Receipt, IndexError> {
        self.data
            .read(target, range, output, history, limits, source::slice(self.archive))
            .map_err(SourceError::format_only)
    }
}

impl Catalog {
    /// Admit all source and decoded work, then read the selected physical extent.
    pub(in crate::xar) fn read<'src, E>(
        &self,
        target: ReadTarget,
        range: Range<u64>,
        output: &mut [u8],
        history: &mut [u8],
        limits: ReadLimits,
        mut read: impl FnMut(u64, usize) -> Result<Cow<'src, [u8]>, SourceError<E>>,
    ) -> Result<Receipt, SourceError<E>> {
        self.plan(target, range, output.len(), limits)?
            .read(output, history, &mut read)
    }

    /// Resolve read authority and admit physical and decoded widths before any payload fetch.
    pub(super) fn plan(
        &self,
        target: ReadTarget,
        range: Range<u64>,
        length: usize,
        limits: ReadLimits,
    ) -> Result<ReadPlan<'_>, IndexError> {
        let data = match target {
            ReadTarget::File(entry) => {
                let item = self.entries.get(entry).ok_or(IndexError::Extent)?;
                if !matches!(item.kind.as_str(), "file" | "hardlink") {
                    return Err(IndexError::Profile);
                }
                self.payload(entry)
            }
            ReadTarget::Attribute { entry, attribute } => Some(
                &self
                    .entries
                    .get(entry)
                    .and_then(|item| item.attributes.get(attribute))
                    .ok_or(IndexError::Extent)?
                    .data,
            ),
        };
        let width = range.end.checked_sub(range.start).ok_or(IndexError::Extent)?;
        let width = usize::try_from(width).map_err(|_| IndexError::Extent)?;
        if width != length {
            return Err(IndexError::Frame(Error::Size));
        }
        let mut plan = ReadPlan {
            data: data.map(Cow::Borrowed),
            physical: 0,
            packed: 0,
            decoded: 0,
            output: 0..length,
            limits,
        };
        let Some(data) = plan.data.as_deref() else {
            extent(range.start, length as u64, 0)?;
            return Ok(plan);
        };
        extent(range.start, length as u64, data.size)?;
        if matches!(data.encoding, Encoding::Other(_)) {
            return Err(IndexError::Profile);
        }
        let complete = data.encoding != Encoding::Stored
            || (limits.verify_checksums && (data.archived.is_some() || data.extracted.is_some()));
        let stored = if complete {
            data.range.clone()
        } else {
            data.range.start + range.start..data.range.start + range.end
        };
        plan.physical = self.heap_offset as u64 + stored.start;
        plan.packed = usize::try_from(stored.end - stored.start).map_err(|_| IndexError::Limit)?;
        if data.encoding == Encoding::Xz && plan.packed > xz::MAX_INPUT {
            return Err(IndexError::Limit);
        }
        plan.decoded = if complete {
            usize::try_from(data.size).map_err(|_| IndexError::Limit)?
        } else {
            length
        };
        let ceiling = 64 << 20;
        if plan.packed > limits.packed.min(ceiling) || plan.decoded > limits.decoded.min(ceiling) {
            return Err(IndexError::Limit);
        }
        if complete {
            // The requested range fits the complete decoded size admitted above.
            plan.output = range.start as usize..range.end as usize;
        }
        if limits.verify_checksums {
            admit_digest(data.archived.as_ref(), plan.packed, limits.verify)?;
            admit_digest(data.extracted.as_ref(), plan.decoded, limits.verify)?;
        }
        Ok(plan)
    }
}

/// An admitted read. The decoded member may be larger than the copied subrange.
#[derive(Clone, Debug)]
pub(in crate::xar) struct ReadPlan<'a> {
    data: Option<Cow<'a, Data>>,
    pub(in crate::xar) physical: u64,
    pub(in crate::xar) packed: usize,
    pub(super) decoded: usize,
    pub(in crate::xar) output: Range<usize>,
    limits: ReadLimits,
}

impl ReadPlan<'_> {
    /// Retain only the selected member metadata across a host read.
    pub(in crate::xar) fn owned(self) -> ReadPlan<'static> {
        ReadPlan {
            data: self.data.map(|data| Cow::Owned(data.into_owned())),
            physical: self.physical,
            packed: self.packed,
            decoded: self.decoded,
            output: self.output,
            limits: self.limits,
        }
    }

    /// Verify all applicable boundaries before touching the caller's destination.
    pub(in crate::xar) fn read<'src, E>(
        &self,
        output: &mut [u8],
        history: &mut [u8],
        read: &mut impl FnMut(u64, usize) -> Result<Cow<'src, [u8]>, SourceError<E>>,
    ) -> Result<Receipt, SourceError<E>> {
        let Some(data) = self.data.as_deref() else {
            return Ok(receipt(0, 0, 0, ChecksumStatus::Absent, ChecksumStatus::Absent));
        };
        // The index checked the physical extent against the stable source.
        let packed = read(self.physical, self.packed)?;
        let verify = self.limits.verify_checksums;
        if verify {
            check(data.archived.as_ref(), &packed)?;
        }

        let mut scratch;
        let bytes = match data.encoding {
            Encoding::Stored => packed.as_ref(),
            Encoding::Zlib => {
                scratch = alloc::vec![0; self.decoded];
                let written = deflate::decode(
                    deflate::Format::Zlib,
                    &packed,
                    &mut scratch,
                    history,
                    deflate::Limits {
                        input_bytes: self.packed,
                        output_bytes: self.decoded,
                        blocks: self.limits.blocks,
                    },
                )
                .map_err(|error| IndexError::Frame(Error::Deflate(error)))?;
                if written != self.decoded {
                    return Err(IndexError::Frame(Error::Size).into());
                }
                scratch.as_slice()
            }
            Encoding::Bzip => {
                scratch = alloc::vec![0; self.decoded];
                decode_bzip(&packed, &mut scratch, self.limits.blocks)?;
                scratch.as_slice()
            }
            Encoding::Lzma => {
                scratch = alloc::vec![0; self.decoded];
                lzma::decode_alone(&packed, &mut scratch).map_err(|error| match error {
                    lzma::AloneError::Limit => IndexError::Limit,
                    lzma::AloneError::Profile => IndexError::Profile,
                    lzma::AloneError::Size => IndexError::Frame(Error::Size),
                    _ => IndexError::Lzma(error),
                })?;
                scratch.as_slice()
            }
            Encoding::Xz => {
                let index = xz::Archive::open_with_blocks(&packed, self.limits.blocks).map_err(xz_status)?;
                if index.size() != self.decoded as u64 {
                    return Err(IndexError::Frame(Error::Size).into());
                }
                scratch = alloc::vec![0; self.decoded];
                index.read_all(&mut scratch).map_err(xz_status)?;
                scratch.as_slice()
            }
            Encoding::Other(_) => return Err(IndexError::Profile.into()),
        };
        if verify {
            check(data.extracted.as_ref(), bytes)?;
        }
        output.copy_from_slice(&bytes[self.output.clone()]);
        Ok(receipt(
            self.packed,
            self.decoded,
            output.len(),
            if verify && data.archived.is_some() {
                ChecksumStatus::Verified
            } else {
                pending(data.archived.as_ref())
            },
            if verify && data.extracted.is_some() {
                ChecksumStatus::Verified
            } else {
                pending(data.extracted.as_ref())
            },
        ))
    }
}

/// Preserve XZ integrity or budget failures through the archive and foreign bindings.
fn xz_status(error: xz::Error) -> IndexError {
    match error {
        xz::Error::Checksum => IndexError::Checksum,
        xz::Error::Budget => IndexError::Limit,
        xz::Error::Unsupported => IndexError::Profile,
        xz::Error::Range => IndexError::Frame(Error::Size),
        xz::Error::Invalid => IndexError::Xz(error),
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

/// Validate a complete BZip2 stream in private output, including physical EOF.
fn decode_bzip(input: &[u8], output: &mut [u8], blocks: usize) -> Result<(), IndexError> {
    let mut limits = bzip::Limits::default();
    limits.blocks = blocks.min(limits.blocks as usize) as u32;
    limits.input_bytes = input.len() as u64;
    limits.output_bytes = output.len() as u64;
    let status = |error| match error {
        bzip::Error::Budget => IndexError::Limit,
        bzip::Error::BlockChecksum | bzip::Error::StreamChecksum => IndexError::Checksum,
        _ => IndexError::Bzip(error),
    };
    let mut decoder = bzip::Decoder::new(limits).map_err(status)?;
    let (mut read, mut written) = (0, 0);
    loop {
        let step = decoder
            .step(&input[read..], &mut output[written..], true)
            .map_err(status)?;
        read += step.read;
        written += step.written;
        match step.need {
            bzip::Need::Done if written == output.len() => return Ok(()),
            bzip::Need::Done => return Err(Error::Size.into()),
            bzip::Need::Block { bytes } if bytes > (output.len() - written) as u64 => return Err(Error::Size.into()),
            bzip::Need::Input => return Err(IndexError::Bzip(bzip::Error::Truncated)),
            _ => {}
        }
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
