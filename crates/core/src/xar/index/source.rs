//! Source adapters for stable byte slices and exact positional callbacks.

use alloc::{borrow::Cow, vec, vec::Vec};
use core::{convert::Infallible, ops::Range};

use super::{
    BatchError, BatchLimits, BatchRead, BatchSourceError, Catalog, Checksum, Data, Entry, IndexError, IndexLimits,
    ReadLimits, ReadTarget, Receipt, Selection, TargetSelection, batch::read_lane,
};

/// An archive error or the transport failure returned by a positional reader.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SourceError<E> {
    /// XAR syntax, integrity, or resource admission failed.
    Archive(IndexError),
    /// The positional reader failed while filling an admitted range.
    Read(E),
}

impl<E> From<IndexError> for SourceError<E> {
    fn from(error: IndexError) -> Self {
        Self::Archive(error)
    }
}

impl SourceError<Infallible> {
    /// Slice reads do not invoke a fallible transport.
    pub(in crate::xar) fn format_only(self) -> IndexError {
        match self {
            Self::Archive(error) => error,
            Self::Read(never) => match never {},
        }
    }
}

/// A XAR file index that retains a positional reader instead of archive bytes.
#[derive(Debug)]
pub struct RangeIndex<R> {
    data: Catalog,
    read: R,
}

impl<R> RangeIndex<R> {
    /// Open a XAR1 archive from a source with a fixed length in bytes.
    ///
    /// The callback must fill the complete requested span or return an error.
    /// Provide stable snapshot bytes for the lifetime of the index. The callback
    /// receives absolute offsets, with nonempty requests of at most 64 KiB.
    /// Only the fixed header, compressed TOC, and its declared digest are read.
    ///
    /// # Errors
    ///
    /// Transport errors are preserved. Invalid framing, metadata, integrity,
    /// or limits refuse the archive before any entries are returned.
    pub fn open<E>(
        source_bytes: u64,
        mut read: R,
        history: &mut [u8],
        limits: IndexLimits,
    ) -> Result<Self, SourceError<E>>
    where
        R: FnMut(u64, &mut [u8]) -> Result<(), E>,
    {
        let data = Catalog::open(source_bytes, history, limits, collect(&mut read))?;
        Ok(Self { data, read })
    }

    /// Entries in TOC document order.
    #[must_use]
    pub fn entries(&self) -> &[Entry] {
        &self.data.entries
    }

    /// Effective payload for an entry ordinal, including a validated hardlink alias.
    #[must_use]
    pub fn data(&self, entry: usize) -> Option<&Data> {
        self.data.payload(entry)
    }

    /// Algorithm of the verified compressed TOC digest, or none if absent.
    #[must_use]
    pub fn checksum(&self) -> Checksum {
        self.data.checksum
    }

    /// Archive offset from which all entry and attribute ranges are measured.
    #[must_use]
    pub fn heap_offset(&self) -> usize {
        self.data.heap_offset
    }

    /// Read a selected file body range into an exactly sized destination.
    ///
    /// Stored previews with verification disabled read only the requested range.
    /// Compressed and verified reads admit their complete stored and decoded
    /// work first. The destination remains unchanged if reading, decoding, or
    /// verification fails.
    ///
    /// # Errors
    ///
    /// Preserves errors from the positional callback and refuses the same
    /// format, integrity and budget failures as the slice reader.
    pub fn read<E>(
        &mut self,
        entry: usize,
        range: Range<u64>,
        output: &mut [u8],
        history: &mut [u8],
        limits: ReadLimits,
    ) -> Result<Receipt, SourceError<E>>
    where
        R: FnMut(u64, &mut [u8]) -> Result<(), E>,
    {
        self.read_target(ReadTarget::File(entry), range, output, history, limits)
    }

    /// Read a file body or extended attribute from the same stable snapshot.
    ///
    /// # Errors
    /// Preserves the destination and original transport failure on error.
    pub fn read_target<E>(
        &mut self,
        target: ReadTarget,
        range: Range<u64>,
        output: &mut [u8],
        history: &mut [u8],
        limits: ReadLimits,
    ) -> Result<Receipt, SourceError<E>>
    where
        R: FnMut(u64, &mut [u8]) -> Result<(), E>,
    {
        self.data
            .read(target, range, output, history, limits, collect(&mut self.read))
    }

    /// Read an ordered batch through this snapshot after preflighting every selection.
    /// The synchronous reader stays on the calling thread and uses one lane.
    ///
    /// # Errors
    /// Refuses unsupported worker counts, invalid or over-budget selections and source failures.
    /// When any request fails, earlier results are dropped.
    pub fn read_batch<E>(
        &mut self,
        selections: &[Selection],
        limits: BatchLimits,
    ) -> Result<Vec<BatchRead>, BatchSourceError<E>>
    where
        R: FnMut(u64, &mut [u8]) -> Result<(), E>,
    {
        self.read_selections(selections.iter().copied().map(TargetSelection::from), limits)
    }

    /// Preflight an ordered batch containing file bodies and extended attributes.
    ///
    /// # Errors
    /// Preserves the original transport failure and returns no partial results.
    pub fn read_targets<E>(
        &mut self,
        selections: &[TargetSelection],
        limits: BatchLimits,
    ) -> Result<Vec<BatchRead>, BatchSourceError<E>>
    where
        R: FnMut(u64, &mut [u8]) -> Result<(), E>,
    {
        self.read_selections(selections.iter().copied(), limits)
    }

    fn read_selections<E>(
        &mut self,
        selections: impl ExactSizeIterator<Item = TargetSelection>,
        limits: BatchLimits,
    ) -> Result<Vec<BatchRead>, BatchSourceError<E>>
    where
        R: FnMut(u64, &mut [u8]) -> Result<(), E>,
    {
        if limits.workers != 1 {
            return Err(BatchSourceError::Batch(BatchError::Width));
        }
        let plans = self
            .data
            .plan_batch(selections, limits)
            .map_err(BatchSourceError::Batch)?;
        read_lane(&plans, 0, collect(&mut self.read))
    }
}

/// Borrow the already resident range, without a gather buffer.
pub(super) fn slice<'a>(archive: &'a [u8]) -> impl FnMut(u64, usize) -> Result<Cow<'a, [u8]>, SourceError<Infallible>> {
    move |offset, length| {
        let offset = usize::try_from(offset).map_err(|_| IndexError::Extent)?;
        let end = offset.checked_add(length).ok_or(IndexError::Extent)?;
        Ok(Cow::Borrowed(archive.get(offset..end).ok_or(IndexError::Extent)?))
    }
}

/// Allocate only the admitted range, and keep unsent or partial bytes private
/// if the reader fails. The returned buffer does not borrow the callback.
fn collect<E>(
    read: &mut impl FnMut(u64, &mut [u8]) -> Result<(), E>,
) -> impl FnMut(u64, usize) -> Result<Cow<'static, [u8]>, SourceError<E>> {
    move |mut offset, length| {
        const REQUEST_BYTES: usize = 64 * 1024;
        let mut buffer = vec![0; length];
        for chunk in buffer.chunks_mut(REQUEST_BYTES) {
            read(offset, chunk).map_err(SourceError::Read)?;
            // The caller admitted the complete range against the source length.
            offset += chunk.len() as u64;
        }
        Ok(Cow::Owned(buffer))
    }
}
