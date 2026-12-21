//! Bounded RFC 1741 BinHex 4.0 header inspection and fork verification.
//!
//! Header inspection and whole-attachment verification allocate nothing. With the `alloc`
//! feature, selected fork bytes are returned only after the applicable CRC and framing checks.

#[cfg(feature = "alloc")]
use alloc::vec::Vec;

#[cfg(feature = "alloc")]
pub mod binding;

const MACUTILS_BANNER: &[u8] = b"(This file must be converted; you knew that already.)";
const BANNER: &[u8] = b"(This file must be converted with BinHex 4.0)";
const ALPHABET: &[u8; 64] = b"!\"#$%&'()*+,-012345689@ABCDEFGHIJKLMNPQRSTUVXYZ[`abcdefhijklmpqr";
const MARKER: u8 = 0x90;
const MAX_NAME: usize = 63;
const HEADER_FIELDS: usize = 20;

const fn alphabet() -> [u8; 128] {
    let mut table = [u8::MAX; 128];
    let mut index = 0;
    while index < ALPHABET.len() {
        table[ALPHABET[index] as usize] = index as u8;
        index += 1;
    }
    table
}

const SYMBOLS: [u8; 128] = alphabet();

/// Limits applied before exposing a verified header or trusting any declared fork length.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Limits {
    /// Bytes allowed through the opening colon.
    pub preamble_bytes: usize,
    /// Maximum encoded bytes consumed by the operation.
    pub input_bytes: usize,
    /// Maximum declared size of each fork.
    pub fork_bytes: u32,
}

/// Why the requested operation could not finish.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Error {
    /// The caller's encoded byte budget or declared fork limit was reached.
    Budget,
    /// The supplied bytes ended before the complete header.
    Truncated,
    /// The banner, encoded header, or run-length sequence is malformed.
    Framing,
    /// The stored header CRC differs from the decoded header.
    Checksum,
    /// The stored data-fork CRC differs from the decoded data.
    DataChecksum,
    /// The stored resource-fork CRC differs from the decoded resource.
    ResourceChecksum,
    /// The selected range runs outside its fork.
    Range,
    /// A streaming consumer stopped accepting output.
    Cancelled,
    /// The header version is outside the supported profile.
    Version,
}

/// A failure from the decoder or the caller's sequential source.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum StreamError<E> {
    /// A transport-neutral format or admission error.
    Format(Error),
    /// The source failed while supplying encoded input.
    Source(E),
}

impl<E> From<Error> for StreamError<E> {
    fn from(error: Error) -> Self {
        Self::Format(error)
    }
}

fn format_only<T>(result: Result<T, StreamError<core::convert::Infallible>>) -> Result<T, Error> {
    result.map_err(|error| match error {
        StreamError::Format(error) => error,
        StreamError::Source(never) => match never {},
    })
}

/// Whether a partial selection must verify the entire selected fork.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum ReadMode {
    /// Verify the entire selected fork even when returning only a range.
    #[default]
    Verified,
    /// A partial selection can stop early. Complete selections still check the CRC.
    Prefix,
}

/// A range within one fork of a sequential attachment.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Range {
    /// Logical fork to read.
    pub fork: Fork,
    /// Zero-based offset within the fork.
    pub offset: u32,
    /// Exact number of bytes to return.
    pub length: u32,
    /// Whether the selected fork must be checked through its end.
    pub mode: ReadMode,
}

/// Integrity observed at successful end of the requested operation.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Receipt {
    /// The data fork CRC was checked successfully.
    pub data_verified: bool,
    /// The resource fork CRC was checked successfully.
    pub resource_verified: bool,
    /// Verified terminal padding, absent when the operation stopped before terminal framing.
    pub terminal_padding: Option<u8>,
}

/// The logical fork to read.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Fork {
    /// The file's data.
    Data,
    /// The file's resource fork.
    Resource,
}

/// Producer compatibility choices. Standard framing is the default.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct Compatibility {
    /// Accept the alternate identifying comment emitted by macutils.
    pub macutils_banner: bool,
    /// Require the zero padding that Convert::BinHex uses to complete its packed quantum.
    pub perl_padding: bool,
}

/// Bounds for fork operations, including bytes traversed to verify skipped content.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Policy {
    /// Encoded input, preamble and declared fork limits.
    pub limits: Limits,
    /// Maximum decoded work, including the header, verified forks and CRC fields.
    pub decoded_bytes: u64,
    /// Maximum selected bytes to retain in a read result.
    pub output_bytes: usize,
    /// Explicit producer compatibility.
    pub compatibility: Compatibility,
}

/// Bytes released after the selected fork has been verified.
#[cfg(feature = "alloc")]
#[derive(Debug, Eq, PartialEq)]
pub struct Selection {
    /// Exact requested bytes.
    pub bytes: Vec<u8>,
    /// Verified terminal padding bytes, or `None` for data reads that stop before the resource fork.
    pub terminal_padding: Option<u8>,
}

/// Metadata covered by the header's CRC16.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Header {
    bytes: [u8; MAX_NAME + HEADER_FIELDS],
    name_len: usize,
}

impl Header {
    /// Original filename bytes. The caller owns display decoding and path policy.
    #[must_use]
    pub fn name(&self) -> &[u8] {
        &self.bytes[1..1 + self.name_len]
    }

    /// Four-byte Macintosh file type code.
    #[must_use]
    pub fn file_type(&self) -> [u8; 4] {
        self.code(2)
    }

    /// Four-byte Macintosh creator code.
    #[must_use]
    pub fn creator(&self) -> [u8; 4] {
        self.code(6)
    }

    /// Original header flag word.
    #[must_use]
    pub fn flags(&self) -> u16 {
        let at = self.name_len + 10;
        u16::from_be_bytes([self.bytes[at], self.bytes[at + 1]])
    }

    /// Declared size of the data fork. Fork bytes have not yet been verified.
    #[must_use]
    pub fn data_size(&self) -> u32 {
        u32::from_be_bytes(self.code(12))
    }

    /// Declared size of the resource fork. Fork bytes have not yet been verified.
    #[must_use]
    pub fn resource_size(&self) -> u32 {
        u32::from_be_bytes(self.code(16))
    }

    /// Each field offset is fixed relative to the last filename byte.
    fn code(&self, offset: usize) -> [u8; 4] {
        let at = self.name_len + offset;
        [
            self.bytes[at],
            self.bytes[at + 1],
            self.bytes[at + 2],
            self.bytes[at + 3],
        ]
    }
}

/// A cursor over a bounded prefix of the encoded input.
struct Decoder<I> {
    input: I,
    limit: usize,
    at: usize,
    column: usize,
    bits: u16,
    remaining_bits: u8,
    previous: Option<u8>,
    repeating: u8,
    packed_bytes: usize,
}

impl<I, E> Decoder<I>
where
    I: Iterator<Item = Result<u8, E>>,
{
    fn raw(&mut self) -> Result<Option<u8>, StreamError<E>> {
        if self.at == self.limit {
            // An exact exhausted source can finish at the limit without another read.
            return if self.input.size_hint().1 == Some(0) {
                Ok(None)
            } else {
                Err(Error::Budget.into())
            };
        }
        match self.input.next().transpose().map_err(StreamError::Source)? {
            Some(byte) => {
                self.at += 1;
                Ok(Some(byte))
            }
            None => Ok(None),
        }
    }

    /// A fixed buffer is enough to recognize either comment in a possibly long preceding line.
    fn preamble(&mut self, maximum: usize, macutils: bool) -> Result<(), StreamError<E>> {
        let mut line = [0; MACUTILS_BANNER.len()];
        let mut length = 0;
        let mut found = false;
        while self.at < maximum {
            let byte = self.raw()?.ok_or(Error::Truncated)?;
            if matches!(byte, b'\r' | b'\n') {
                found |= line
                    .get(..length)
                    .is_some_and(|line| line == BANNER || (macutils && line == MACUTILS_BANNER));
                length = 0;
            } else if found {
                return if length == 0 && byte == b':' {
                    Ok(())
                } else {
                    Err(Error::Framing.into())
                };
            } else if let Some(slot) = line.get_mut(length) {
                *slot = byte;
                length += 1;
            } else {
                length = line.len() + 1;
            }
        }
        Err(Error::Budget.into())
    }

    /// An encoded newline resets line width without disturbing bits in the current quantum.
    fn packed(&mut self) -> Result<Option<u8>, StreamError<E>> {
        while self.remaining_bits < 8 {
            let symbol = self.raw()?.ok_or(Error::Truncated)?;
            if matches!(symbol, b'\r' | b'\n') {
                self.column = 0;
                continue;
            }
            self.column += 1;
            if self.column > 64 {
                return Err(Error::Framing.into());
            }
            if symbol == b':' {
                if self.remaining_bits == 6 || self.bits != 0 {
                    return Err(Error::Framing.into());
                }
                return Ok(None);
            }
            let value = SYMBOLS.get(usize::from(symbol)).copied().unwrap_or(u8::MAX);
            if value == u8::MAX {
                return Err(Error::Framing.into());
            }
            self.bits = (self.bits << 6) | u16::from(value);
            self.remaining_bits += 6;
        }
        self.remaining_bits -= 8;
        let byte = (self.bits >> self.remaining_bits) as u8;
        self.bits &= (1 << self.remaining_bits) - 1;
        self.packed_bytes += 1;
        Ok(Some(byte))
    }

    /// A run can cross the name, fixed fields, or checksum without resetting the decoder.
    fn next(&mut self) -> Result<u8, StreamError<E>> {
        if self.repeating > 0 {
            self.repeating -= 1;
            return self.previous.ok_or_else(|| Error::Framing.into());
        }
        let byte = self.packed()?.ok_or(Error::Truncated)?;
        if byte == MARKER {
            match self.packed()?.ok_or(Error::Truncated)? {
                0 => (),
                1 => return Err(Error::Framing.into()),
                count => {
                    let previous = self.previous.ok_or(Error::Framing)?;
                    self.repeating = count - 2;
                    return Ok(previous);
                }
            }
        }
        self.previous = Some(byte);
        Ok(byte)
    }

    fn checksum(&mut self, expected: u16, error: Error) -> Result<(), StreamError<E>> {
        let stored = u16::from_be_bytes([self.next()?, self.next()?]);
        if stored == expected { Ok(()) } else { Err(error.into()) }
    }

    /// A fork checksum covers the full fork even if the consumer only retains a range.
    fn fork(
        &mut self,
        size: u32,
        error: Error,
        mut output: impl FnMut(u32, u8) -> Result<(), Error>,
    ) -> Result<(), StreamError<E>> {
        let mut state = 0;
        for offset in 0..size {
            let byte = self.next()?;
            state = crc_byte(state, byte);
            output(offset, byte)?;
        }
        self.checksum(state, error)
    }

    fn terminal(&mut self, perl_padding: bool, remaining: u64) -> Result<u8, StreamError<E>> {
        if self.repeating != 0 {
            return Err(Error::Framing.into());
        }
        let padding = if perl_padding {
            (3 - self.packed_bytes % 3) % 3
        } else {
            0
        };
        if padding as u64 > remaining {
            return Err(Error::Budget.into());
        }
        for _ in 0..padding {
            if self.packed()? != Some(0) {
                return Err(Error::Framing.into());
            }
        }
        if self.packed()?.is_some() || (perl_padding && self.remaining_bits != 0) {
            return Err(Error::Framing.into());
        }
        while let Some(byte) = self.raw()? {
            if !matches!(byte, b'\r' | b'\n') {
                return Err(Error::Framing.into());
            }
        }
        Ok(padding as u8)
    }
}

/// Compute CRC16/XMODEM over the decoded header before using its declared sizes.
fn crc16(bytes: &[u8]) -> u16 {
    bytes.iter().copied().fold(0, crc_byte)
}

fn crc_byte(mut state: u16, byte: u8) -> u16 {
    state ^= u16::from(byte) << 8;
    for _ in 0..8 {
        state = (state << 1) ^ (0x1021 & 0u16.wrapping_sub(state >> 15));
    }
    state
}

/// Inspect a buffered prefix containing a complete canonical BinHex 4.0 version-zero header.
///
/// The caller retains the input and can pass a prefix of a large attachment. Work and memory are
/// bounded by the encoded input limit and fixed-size header buffer. No fork content is admitted.
pub fn inspect(input: &[u8], limits: Limits) -> Result<Header, Error> {
    let (header, _) = format_only(open(input.iter().copied().map(Ok), limits, false, u64::MAX))?;
    Ok(header)
}

/// Return the verified header and decoder together so reads continue at the exact bit and RLE state.
fn open<I, E>(
    input: I,
    limits: Limits,
    macutils: bool,
    decoded_bytes: u64,
) -> Result<(Header, Decoder<I>), StreamError<E>>
where
    I: Iterator<Item = Result<u8, E>>,
{
    let mut decoder = Decoder {
        input,
        limit: limits.input_bytes,
        at: 0,
        column: 1,
        bits: 0,
        remaining_bits: 0,
        previous: None,
        repeating: 0,
        packed_bytes: 0,
    };
    // Even the shortest name needs 23 decoded bytes, including the checksum.
    if decoded_bytes < (HEADER_FIELDS + 3) as u64 {
        return Err(Error::Budget.into());
    }
    decoder.preamble(limits.preamble_bytes, macutils)?;
    let name_len = usize::from(decoder.next()?);
    if !(1..=MAX_NAME).contains(&name_len) {
        return Err(Error::Framing.into());
    }
    let length = name_len + HEADER_FIELDS;
    if (length + 2) as u64 > decoded_bytes {
        return Err(Error::Budget.into());
    }
    let mut bytes = [0; MAX_NAME + HEADER_FIELDS];
    bytes[0] = name_len as u8;
    for byte in &mut bytes[1..length] {
        *byte = decoder.next()?;
    }
    decoder.checksum(crc16(&bytes[..length]), Error::Checksum)?;
    if bytes[name_len + 1] != 0 {
        return Err(Error::Version.into());
    }
    let header = Header { bytes, name_len };
    if header.data_size() > limits.fork_bytes || header.resource_size() > limits.fork_bytes {
        return Err(Error::Budget.into());
    }
    Ok((header, decoder))
}

/// The exact selected extent and the work needed to get its requested evidence.
struct Plan {
    range: Range,
    end: u32,
    stop: u32,
    check: bool,
    remaining: u64,
}

impl Plan {
    fn new(header: &Header, range: Range, policy: Policy) -> Result<Self, Error> {
        let end = range.offset.checked_add(range.length).ok_or(Error::Range)?;
        let size = match range.fork {
            Fork::Data => header.data_size(),
            Fork::Resource => header.resource_size(),
        };
        if end > size {
            return Err(Error::Range);
        }
        if u64::from(range.length) > policy.output_bytes as u64 {
            return Err(Error::Budget);
        }
        let check = range.mode == ReadMode::Verified || (range.offset == 0 && end == size);
        let stop = if check {
            size
        } else if range.length == 0 {
            0
        } else {
            end
        };
        let mut work = (header.name_len + HEADER_FIELDS + 2) as u64 + u64::from(stop) + 2 * u64::from(check);
        if range.fork == Fork::Resource && (check || range.length != 0) {
            work += u64::from(header.data_size()) + 2;
        }
        let remaining = policy.decoded_bytes.checked_sub(work).ok_or(Error::Budget)?;
        Ok(Self {
            range,
            end,
            stop,
            check,
            remaining,
        })
    }

    fn visit<I, E>(
        self,
        header: &Header,
        mut decoder: Decoder<I>,
        policy: Policy,
        mut output: impl FnMut(u8) -> Result<(), Error>,
    ) -> Result<Receipt, StreamError<E>>
    where
        I: Iterator<Item = Result<u8, E>>,
    {
        if !self.check && self.range.length == 0 {
            return Ok(Receipt {
                data_verified: false,
                resource_verified: false,
                terminal_padding: None,
            });
        }
        let resource = self.range.fork == Fork::Resource;
        if resource {
            decoder.fork(header.data_size(), Error::DataChecksum, |_, _| Ok(()))?;
        }
        let select = |index, byte| {
            if (self.range.offset..self.end).contains(&index) {
                output(byte)
            } else {
                Ok(())
            }
        };
        if self.check {
            let error = if resource {
                Error::ResourceChecksum
            } else {
                Error::DataChecksum
            };
            decoder.fork(self.stop, error, select)?;
        } else {
            let mut select = select;
            for index in 0..self.stop {
                select(index, decoder.next()?)?;
            }
        }
        let terminal_padding = if self.check && resource {
            Some(decoder.terminal(policy.compatibility.perl_padding, self.remaining)?)
        } else {
            None
        };
        Ok(Receipt {
            data_verified: resource || self.check,
            resource_verified: resource && self.check,
            terminal_padding,
        })
    }
}

/// Verify the complete attachment without allocating or retaining fork bytes.
///
/// Returns the number of terminal zero bytes accepted by the selected producer policy.
pub fn verify(input: &[u8], policy: Policy) -> Result<u8, Error> {
    format_only(verify_from(input.iter().copied().map(Ok), policy))
}

/// Verify both forks and terminal framing from a caller-owned sequential source.
pub fn verify_from<I, E>(input: I, policy: Policy) -> Result<u8, StreamError<E>>
where
    I: IntoIterator<Item = Result<u8, E>>,
{
    let (header, decoder) = open(
        input.into_iter(),
        policy.limits,
        policy.compatibility.macutils_banner,
        policy.decoded_bytes,
    )?;
    let range = Range {
        fork: Fork::Resource,
        offset: 0,
        length: 0,
        mode: ReadMode::Verified,
    };
    let receipt = Plan::new(&header, range, policy)?.visit(&header, decoder, policy, |_| Ok(()))?;
    Ok(receipt.terminal_padding.unwrap_or(0))
}

/// Visit the selected bytes from a sequential source, in chunks of at most 4 KiB.
///
/// A false callback result stops pulling input with `Error::Cancelled`. Successful verification is
/// known only after this function returns a receipt. Stage streamed output when partial publication
/// after a later CRC or source failure would be unsafe. At the input limit, an unknown-length source
/// must prove exhaustion via its iterator's upper bound before terminal verification can succeed.
pub fn visit<I, E>(
    input: I,
    range: Range,
    policy: Policy,
    mut output: impl FnMut(&[u8]) -> bool,
) -> Result<Receipt, StreamError<E>>
where
    I: IntoIterator<Item = Result<u8, E>>,
{
    let (header, decoder) = open(
        input.into_iter(),
        policy.limits,
        policy.compatibility.macutils_banner,
        policy.decoded_bytes,
    )?;
    let mut chunk = [0u8; 4096];
    let mut used = 0;
    let mut remaining = range.length;
    let receipt = Plan::new(&header, range, policy)?.visit(&header, decoder, policy, |byte| {
        chunk[used] = byte;
        used += 1;
        remaining -= 1;
        if used == chunk.len() || remaining == 0 {
            if !output(&chunk[..used]) {
                return Err(Error::Cancelled);
            }
            used = 0;
        }
        Ok(())
    })?;
    Ok(receipt)
}

/// Return an owned, verified range. A resource read also checks the preceding data and the terminal framing.
///
/// The selected allocation never escapes a failed CRC or terminal check.
#[cfg(feature = "alloc")]
pub fn read(input: &[u8], fork: Fork, offset: u32, length: u32, policy: Policy) -> Result<Selection, Error> {
    let range = Range {
        fork,
        offset,
        length,
        mode: ReadMode::Verified,
    };
    let (bytes, receipt) = format_only(read_from(input.iter().copied().map(Ok), range, policy))?;
    Ok(Selection {
        bytes,
        terminal_padding: receipt.terminal_padding,
    })
}

/// Return an owned selection from a sequential source, with exact integrity evidence.
#[cfg(feature = "alloc")]
pub fn read_from<I, E>(input: I, range: Range, policy: Policy) -> Result<(Vec<u8>, Receipt), StreamError<E>>
where
    I: IntoIterator<Item = Result<u8, E>>,
{
    let (header, decoder) = open(
        input.into_iter(),
        policy.limits,
        policy.compatibility.macutils_banner,
        policy.decoded_bytes,
    )?;
    let plan = Plan::new(&header, range, policy)?;
    let count = usize::try_from(range.length).map_err(|_| Error::Budget)?;
    let mut bytes = Vec::new();
    bytes.try_reserve_exact(count).map_err(|_| Error::Budget)?;
    let receipt = plan.visit(&header, decoder, policy, |byte| {
        bytes.push(byte);
        Ok(())
    })?;
    Ok((bytes, receipt))
}

#[cfg(test)]
mod tests {
    use super::*;

    const LIMITS: Limits = Limits {
        preamble_bytes: 64,
        input_bytes: 128,
        fork_bytes: 9,
    };
    const DATA: &[u8] = include_bytes!("../tests/fixtures/binhex/data.hqx");
    const RESOURCE: &[u8] = include_bytes!("../tests/fixtures/binhex/rsrc.hqx");

    #[test]
    fn reads_independent_headers_for_either_fork() {
        let data = inspect(DATA, LIMITS).unwrap();
        assert_eq!(data.name(), b"data.bin");
        assert_eq!(data.file_type(), *b"TEST");
        assert_eq!(data.creator(), *b"OPFS");
        assert_eq!(data.flags(), 0x8000);
        assert_eq!((data.data_size(), data.resource_size()), (9, 0));

        let resource = inspect(RESOURCE, LIMITS).unwrap();
        assert_eq!(resource.name(), b"rsrc.bin");
        assert_eq!((resource.data_size(), resource.resource_size()), (0, 9));
    }

    #[test]
    fn only_requires_a_complete_header() {
        let end = (1..DATA.len())
            .find(|&end| inspect(&DATA[..end], LIMITS).is_ok())
            .unwrap();
        assert!(end < DATA.len());
        assert_eq!(inspect(&DATA[..end - 1], LIMITS), Err(Error::Truncated));
        assert_eq!(inspect(&DATA[..end], LIMITS), inspect(DATA, LIMITS));
        assert_eq!(
            inspect(
                DATA,
                Limits {
                    input_bytes: end - 1,
                    ..LIMITS
                }
            ),
            Err(Error::Budget)
        );
    }

    #[test]
    fn distinguishes_header_corruption_and_fork_limits() {
        let corrupt = include_bytes!("../tests/fixtures/binhex/header-type.hqx");
        assert_eq!(inspect(corrupt, LIMITS), Err(Error::Checksum));
        assert_eq!(
            inspect(
                DATA,
                Limits {
                    preamble_bytes: 5,
                    ..LIMITS
                }
            ),
            Err(Error::Budget)
        );
        assert_eq!(
            inspect(
                DATA,
                Limits {
                    fork_bytes: 8,
                    ..LIMITS
                }
            ),
            Err(Error::Budget)
        );
        assert_eq!(inspect(b"random bytes", LIMITS), Err(Error::Truncated));
    }

    const POLICY: Policy = Policy {
        limits: Limits {
            preamble_bytes: 96,
            input_bytes: 4096,
            fork_bytes: 1024,
        },
        decoded_bytes: 2048,
        output_bytes: 1024,
        compatibility: Compatibility {
            macutils_banner: false,
            perl_padding: false,
        },
    };

    #[test]
    fn verifies_producer_padding_and_alternate_banner_separately() {
        assert_eq!(verify(RESOURCE, POLICY), Err(Error::Framing));
        let perl = Policy {
            compatibility: Compatibility {
                perl_padding: true,
                ..POLICY.compatibility
            },
            ..POLICY
        };
        assert_eq!(verify(RESOURCE, perl), Ok(2));
        let alternate = include_bytes!("../tests/fixtures/binhex/macutils-data.hqx");
        assert!(verify(alternate, POLICY).is_err());
        let macutils = Policy {
            compatibility: Compatibility {
                macutils_banner: true,
                ..POLICY.compatibility
            },
            ..POLICY
        };
        assert_eq!(verify(alternate, macutils), Ok(0));
    }

    #[test]
    fn refuses_corrupt_fork_checks_and_trailing_bytes() {
        let data = include_bytes!("../tests/fixtures/binhex/data-crc.hqx");
        let resource = include_bytes!("../tests/fixtures/binhex/resource-crc.hqx");
        assert_eq!(verify(data, POLICY), Err(Error::DataChecksum));
        assert_eq!(verify(resource, POLICY), Err(Error::ResourceChecksum));
        const ARCHIVE: &[u8] = include_bytes!("../tests/fixtures/binhex/runs.hqx");
        let archive = ARCHIVE;
        assert_eq!(verify(archive, POLICY), Ok(0));
        let mut with_trailer = [0u8; ARCHIVE.len() + 1];
        with_trailer[..archive.len()].copy_from_slice(archive);
        assert_eq!(verify(&with_trailer, POLICY), Err(Error::Framing));
    }

    #[cfg(feature = "alloc")]
    #[test]
    fn reads_independent_fork_ranges_with_declared_verification_scope() {
        const ARCHIVE: &[u8] = include_bytes!("../tests/fixtures/binhex/runs.hqx");
        let archive = ARCHIVE;
        let data = include_bytes!("../tests/fixtures/binhex/runs.data");
        let resource = include_bytes!("../tests/fixtures/binhex/runs.resource");
        let selection = read(archive, Fork::Data, 7, 501, POLICY).unwrap();
        assert_eq!(selection.bytes, data[7..508]);
        assert_eq!(selection.terminal_padding, None);
        let selection = read(archive, Fork::Resource, 11, 499, POLICY).unwrap();
        assert_eq!(selection.bytes, resource[11..510]);
        assert_eq!(selection.terminal_padding, Some(0));

        let bad_resource = include_bytes!("../tests/fixtures/binhex/resource-crc.hqx");
        assert!(read(bad_resource, Fork::Data, 1, 2, POLICY).is_ok());
        assert_eq!(
            read(bad_resource, Fork::Resource, 1, 2, POLICY),
            Err(Error::ResourceChecksum)
        );
    }

    #[cfg(feature = "alloc")]
    #[test]
    fn admits_ranges_and_verification_work_before_allocating_output() {
        assert_eq!(read(DATA, Fork::Data, 8, 2, POLICY), Err(Error::Range));
        assert_eq!(read(DATA, Fork::Data, u32::MAX, 2, POLICY), Err(Error::Range));
        let limited = Policy {
            output_bytes: 1,
            ..POLICY
        };
        assert_eq!(read(DATA, Fork::Data, 0, 2, limited), Err(Error::Budget));
        let limited = Policy {
            decoded_bytes: 4,
            ..POLICY
        };
        assert_eq!(read(DATA, Fork::Data, 9, 0, limited), Err(Error::Budget));
        assert!(read(DATA, Fork::Data, 9, 0, POLICY).unwrap().bytes.is_empty());
    }

    #[test]
    fn reads_in_chunks_without_buffering_the_attachment() {
        const MANY: &[u8] = include_bytes!("../tests/fixtures/binhex/many.hqx");
        let policy = Policy {
            limits: Limits {
                input_bytes: MANY.len(),
                fork_bytes: 70_000,
                ..POLICY.limits
            },
            decoded_bytes: 70_000,
            output_bytes: 16_000,
            ..POLICY
        };
        let range = Range {
            fork: Fork::Data,
            offset: 4094,
            length: 8201,
            mode: ReadMode::Verified,
        };
        for partition in [1, 7, 64, 4096] {
            let input = MANY.chunks(partition).flatten().copied().map(Ok::<_, ()>);
            let mut at = range.offset as usize;
            let mut chunks = 0;
            let receipt = visit(input, range, policy, |chunk| {
                assert!(!chunk.is_empty() && chunk.len() <= 4096);
                chunks += 1;
                for byte in chunk {
                    assert_eq!(*byte, ((at * 17 + at / 257) & 255) as u8);
                    at += 1;
                }
                true
            })
            .unwrap();
            assert_eq!(chunks, 3);
            assert_eq!(at, (range.offset + range.length) as usize);
            assert!(receipt.data_verified && !receipt.resource_verified && receipt.terminal_padding.is_none());
        }

        let reads = core::cell::Cell::new(0);
        let input = MANY
            .iter()
            .copied()
            .inspect(|_| reads.set(reads.get() + 1))
            .map(Ok::<_, ()>);
        let result = visit(input, range, policy, |_| false);
        assert_eq!(result, Err(StreamError::Format(Error::Cancelled)));
        assert!(
            reads.get() < MANY.len() / 2,
            "a stopped consumer must not drain the fork"
        );
    }

    #[test]
    fn preserves_transport_errors_and_does_not_probe_past_the_input_budget() {
        let input = DATA[..10].iter().copied().map(Ok).chain([Err("source closed")]);
        assert_eq!(verify_from(input, POLICY), Err(StreamError::Source("source closed")));

        const RUNS: &[u8] = include_bytes!("../tests/fixtures/binhex/runs.hqx");
        let policy = Policy {
            limits: Limits {
                input_bytes: RUNS.len(),
                ..POLICY.limits
            },
            ..POLICY
        };
        assert_eq!(verify_from(RUNS.iter().copied().map(Ok::<_, ()>), policy), Ok(0));
        let reads = core::cell::Cell::new(0);
        let mut source = RUNS.iter().copied();
        let unknown = core::iter::from_fn(|| {
            reads.set(reads.get() + 1);
            source.next().map(Ok::<_, ()>)
        });
        assert_eq!(verify_from(unknown, policy), Err(StreamError::Format(Error::Budget)));
        assert_eq!(reads.get(), RUNS.len(), "no EOF probe beyond the budget");
    }

    #[cfg(feature = "alloc")]
    #[test]
    fn distinguishes_partial_receipts_from_verified_resource_reads() {
        const RUNS: &[u8] = include_bytes!("../tests/fixtures/binhex/runs.hqx");
        const RESOURCE_CRC: &[u8] = include_bytes!("../tests/fixtures/binhex/resource-crc.hqx");
        const EXPECTED: &[u8] = include_bytes!("../tests/fixtures/binhex/runs.resource");
        let range = Range {
            fork: Fork::Resource,
            offset: 3,
            length: 12,
            mode: ReadMode::Prefix,
        };
        let (bytes, evidence) = read_from(RUNS.iter().copied().map(Ok::<_, ()>), range, POLICY).unwrap();
        assert_eq!(bytes, EXPECTED[3..15]);
        assert!(evidence.data_verified && !evidence.resource_verified && evidence.terminal_padding.is_none());
        let (_, evidence) = read_from(RESOURCE_CRC.iter().copied().map(Ok::<_, ()>), range, POLICY).unwrap();
        assert!(!evidence.resource_verified);
        assert_eq!(
            read_from(
                RESOURCE_CRC.iter().copied().map(Ok::<_, ()>),
                Range {
                    mode: ReadMode::Verified,
                    ..range
                },
                POLICY
            ),
            Err(StreamError::Format(Error::ResourceChecksum))
        );

        let header_end = (1..RUNS.len())
            .find(|&end| inspect(&RUNS[..end], POLICY.limits).is_ok())
            .unwrap();
        let (bytes, evidence) = read_from(
            RUNS[..header_end].iter().copied().map(Ok::<_, ()>),
            Range { length: 0, ..range },
            POLICY,
        )
        .unwrap();
        assert!(bytes.is_empty());
        assert!(!evidence.data_verified && !evidence.resource_verified);
    }
}
