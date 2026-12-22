//! Pull ranges in archive coordinates while keeping the result packet private.

use alloc::{borrow::Cow, vec, vec::Vec};

use super::{batch_status, limits, requests, resolve};
use crate::xar::{
    HEADER_BYTES, Header, IndexError, IndexLimits, SourceError,
    binding::{RANGE, RECEIPT_BYTES, encode_receipt, status},
    index::{Catalog, ReadPlan, matches_digest},
};

/// Admit the fixed framing against a wide source, then return the compressed TOC width.
///
/// # Errors
/// Refuses malformed headers and budget excesses before the host fetches the TOC.
pub fn batch_toc_width(prefix: &[u8], source_len: u64) -> Result<usize, i32> {
    Ok(framing(prefix, source_len, IndexLimits::default())?.toc_range().len())
}

/// Admit metadata and checksum work before reading the compressed TOC.
fn framing(prefix: &[u8], source_len: u64, limits: IndexLimits) -> Result<Header, i32> {
    if prefix.len() != HEADER_BYTES {
        return Err(RANGE);
    }
    let header = Header::read(prefix, source_len, limits.toc).map_err(|error| status(error.into()))?;
    Catalog::admit_header(header, limits).map_err(status)?;
    Ok(header)
}

/// Bounded, ordered batch over a fixed snapshot supplied by a host between calls.
#[derive(Clone, Debug)]
pub struct BatchSession {
    digest: Option<DigestRequest>,
    plans: Vec<ReadPlan<'static>>,
    at: usize,
    packet: Vec<u8>,
    width: usize,
}

/// A TOC digest blocks member requests until the host supplies the declared bytes.
#[derive(Clone, Debug)]
struct DigestRequest {
    offset: u64,
    width: usize,
    name: &'static str,
    packed: Vec<u8>,
}

impl BatchSession {
    /// Open from the fixed header and compressed TOC. Requests are planned before any member I/O.
    ///
    /// # Errors
    /// Returns an archive, budget or request status. No session is created on error.
    pub fn open(source_len: u64, prefix: &[u8], packed: &[u8], request: &[u8], flags: u32) -> Result<Self, i32> {
        let (requests, width) = requests(request, flags, None)?;
        let policy = IndexLimits::default();
        let header = framing(prefix, source_len, policy)?;
        let mut digest = None;
        let catalog = Catalog::decode(
            header,
            source_len,
            packed,
            &mut vec![0; 32 * 1024],
            policy,
            |name, range| {
                digest = Some(DigestRequest {
                    offset: header.toc_range().end as u64 + range.start,
                    width: (range.end - range.start) as usize,
                    name,
                    packed: packed.to_vec(),
                });
                Ok(())
            },
        )
        .map_err(|error: SourceError<core::convert::Infallible>| status(error.format_only()))?;
        let selections = resolve(requests, &catalog.entries)?;
        let plans = catalog
            .plan_batch(selections.into_iter(), limits(flags, 1))
            .map_err(batch_status)?
            .into_iter()
            .map(ReadPlan::owned)
            .collect();
        Ok(Self {
            digest,
            plans,
            at: 0,
            packet: Vec::new(),
            width,
        })
    }

    /// The next exact source extent, or none once the complete result is available.
    #[must_use]
    pub fn next_range(&self) -> Option<(u64, usize)> {
        if let Some(digest) = &self.digest {
            return Some((digest.offset, digest.width));
        }
        self.plans.get(self.at).map(|plan| (plan.physical, plan.packed))
    }

    /// Verify the requested extent. Failed attempts do not advance or append bytes.
    ///
    /// # Errors
    /// Refuses an incorrect width, an invalid stream or a checksum disagreement.
    pub fn offer(&mut self, bytes: &[u8]) -> Result<(), i32> {
        if self.next_range().is_none_or(|(_, width)| bytes.len() != width) {
            return Err(RANGE);
        }
        if let Some(digest) = &self.digest {
            if !matches_digest(digest.name, &digest.packed, bytes).map_err(status)? {
                return Err(status(IndexError::Checksum));
            }
            self.digest = None;
            return Ok(());
        }
        let plan = &self.plans[self.at];
        let first = self.packet.len();
        self.packet.resize(first + RECEIPT_BYTES + plan.output.len(), 0);
        let (receipt, output) = self.packet[first..].split_at_mut(RECEIPT_BYTES);
        let mut history = vec![0; 32 * 1024];
        let result = plan.read(output, &mut history, &mut |_, _| Ok(Cow::Borrowed(bytes)));
        match result {
            Ok(result) => {
                receipt.copy_from_slice(&encode_receipt(&result));
                self.at += 1;
                Ok(())
            }
            Err(error) => {
                self.packet.truncate(first);
                Err(status(error.format_only()))
            }
        }
    }

    /// Borrow the complete batch packet after the final selection succeeds.
    ///
    /// # Errors
    /// Refuses incomplete sessions or a destination with the wrong capacity.
    pub fn result(&self, capacity: usize) -> Result<&[u8], i32> {
        if self.at != self.plans.len() || capacity != self.width {
            return Err(RANGE);
        }
        Ok(&self.packet)
    }
}
