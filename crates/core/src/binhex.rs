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
    /// The header version is outside the supported profile.
    Version,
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
struct Decoder<'a> {
    input: &'a [u8],
    limit: usize,
    at: usize,
    column: usize,
    bits: u16,
    remaining_bits: u8,
    previous: Option<u8>,
    repeating: u8,
    packed_bytes: usize,
}

impl Decoder<'_> {
    fn raw(&mut self) -> Result<u8, Error> {
        if self.at == self.limit {
            return Err(Error::Budget);
        }
        let byte = *self.input.get(self.at).ok_or(Error::Truncated)?;
        self.at += 1;
        Ok(byte)
    }

    /// Ignore bounded preceding text, then admit the exact banner and a colon at column one.
    fn preamble(&mut self, maximum: usize, macutils: bool) -> Result<(), Error> {
        let mut start = 0;
        let mut found = false;
        while self.at < maximum {
            let at = self.at;
            let byte = self.raw()?;
            if matches!(byte, b'\r' | b'\n') {
                let line = &self.input[start..at];
                found |= line == BANNER || (macutils && line == MACUTILS_BANNER);
                start = self.at;
            } else if found {
                return if at == start && byte == b':' {
                    Ok(())
                } else {
                    Err(Error::Framing)
                };
            }
        }
        Err(Error::Budget)
    }

    /// An encoded newline resets line width without disturbing bits in the current quantum.
    fn packed(&mut self) -> Result<Option<u8>, Error> {
        while self.remaining_bits < 8 {
            let symbol = self.raw()?;
            if matches!(symbol, b'\r' | b'\n') {
                self.column = 0;
                continue;
            }
            self.column += 1;
            if self.column > 64 {
                return Err(Error::Framing);
            }
            if symbol == b':' {
                if self.remaining_bits == 6 || self.bits != 0 {
                    return Err(Error::Framing);
                }
                return Ok(None);
            }
            let value = SYMBOLS.get(usize::from(symbol)).copied().unwrap_or(u8::MAX);
            if value == u8::MAX {
                return Err(Error::Framing);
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
    fn next(&mut self) -> Result<u8, Error> {
        if self.repeating > 0 {
            self.repeating -= 1;
            return self.previous.ok_or(Error::Framing);
        }
        let byte = self.packed()?.ok_or(Error::Truncated)?;
        if byte == MARKER {
            match self.packed()?.ok_or(Error::Truncated)? {
                0 => (),
                1 => return Err(Error::Framing),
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

    fn checksum(&mut self, expected: u16, error: Error) -> Result<(), Error> {
        let stored = u16::from_be_bytes([self.next()?, self.next()?]);
        if stored == expected { Ok(()) } else { Err(error) }
    }

    /// A fork checksum covers the full fork even if the consumer only retains a range.
    fn fork(&mut self, size: u32, error: Error, mut output: impl FnMut(u32, u8)) -> Result<(), Error> {
        let mut state = 0;
        for offset in 0..size {
            let byte = self.next()?;
            state = crc_byte(state, byte);
            output(offset, byte);
        }
        self.checksum(state, error)
    }

    fn terminal(&mut self, perl_padding: bool, remaining: u64) -> Result<u8, Error> {
        if self.repeating != 0 {
            return Err(Error::Framing);
        }
        let padding = if perl_padding {
            (3 - self.packed_bytes % 3) % 3
        } else {
            0
        };
        if padding as u64 > remaining {
            return Err(Error::Budget);
        }
        for _ in 0..padding {
            if self.packed()? != Some(0) {
                return Err(Error::Framing);
            }
        }
        if self.packed()?.is_some() || (perl_padding && self.remaining_bits != 0) {
            return Err(Error::Framing);
        }
        while self.at < self.input.len() {
            if !matches!(self.raw()?, b'\r' | b'\n') {
                return Err(Error::Framing);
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
    let (header, _) = open(input, limits, false)?;
    Ok(header)
}

/// Return the verified header and decoder together so reads continue at the exact bit and RLE state.
fn open(input: &[u8], limits: Limits, macutils: bool) -> Result<(Header, Decoder<'_>), Error> {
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
    decoder.preamble(limits.preamble_bytes, macutils)?;
    let name_len = usize::from(decoder.next()?);
    if !(1..=MAX_NAME).contains(&name_len) {
        return Err(Error::Framing);
    }
    let mut bytes = [0; MAX_NAME + HEADER_FIELDS];
    bytes[0] = name_len as u8;
    let length = name_len + HEADER_FIELDS;
    for byte in &mut bytes[1..length] {
        *byte = decoder.next()?;
    }
    decoder.checksum(crc16(&bytes[..length]), Error::Checksum)?;
    if bytes[name_len + 1] != 0 {
        return Err(Error::Version);
    }
    let header = Header { bytes, name_len };
    if header.data_size() > limits.fork_bytes || header.resource_size() > limits.fork_bytes {
        return Err(Error::Budget);
    }
    Ok((header, decoder))
}

/// Admit all logical bytes that must be traversed before starting either fork.
fn admit(header: &Header, fork: Fork, limit: u64) -> Result<u64, Error> {
    let mut work = (header.name_len + HEADER_FIELDS + 2) as u64 + u64::from(header.data_size()) + 2;
    if fork == Fork::Resource {
        work += u64::from(header.resource_size()) + 2;
    }
    limit.checked_sub(work).ok_or(Error::Budget)
}

/// Verify the complete attachment without allocating or retaining fork bytes.
///
/// Returns the number of terminal zero bytes accepted by the selected producer policy.
pub fn verify(input: &[u8], policy: Policy) -> Result<u8, Error> {
    let (header, mut decoder) = open(input, policy.limits, policy.compatibility.macutils_banner)?;
    let remaining = admit(&header, Fork::Resource, policy.decoded_bytes)?;
    decoder.fork(header.data_size(), Error::DataChecksum, |_, _| {})?;
    decoder.fork(header.resource_size(), Error::ResourceChecksum, |_, _| {})?;
    decoder.terminal(policy.compatibility.perl_padding, remaining)
}

/// Return an owned, verified range. A resource read also checks the preceding data and the terminal framing.
///
/// The selected allocation never escapes a failed CRC or terminal check.
#[cfg(feature = "alloc")]
pub fn read(input: &[u8], fork: Fork, offset: u32, length: u32, policy: Policy) -> Result<Selection, Error> {
    let (header, mut decoder) = open(input, policy.limits, policy.compatibility.macutils_banner)?;
    let end = offset.checked_add(length).ok_or(Error::Range)?;
    let size = match fork {
        Fork::Data => header.data_size(),
        Fork::Resource => header.resource_size(),
    };
    if end > size {
        return Err(Error::Range);
    }
    let count = usize::try_from(length).map_err(|_| Error::Budget)?;
    if count > policy.output_bytes {
        return Err(Error::Budget);
    }
    let remaining = admit(&header, fork, policy.decoded_bytes)?;
    let mut bytes = Vec::new();
    bytes.try_reserve_exact(count).map_err(|_| Error::Budget)?;
    let mut select = |index, byte| {
        if (offset..end).contains(&index) {
            bytes.push(byte);
        }
    };
    let terminal_padding = match fork {
        Fork::Data => {
            decoder.fork(size, Error::DataChecksum, select)?;
            None
        }
        Fork::Resource => {
            decoder.fork(header.data_size(), Error::DataChecksum, |_, _| {})?;
            decoder.fork(size, Error::ResourceChecksum, &mut select)?;
            Some(decoder.terminal(policy.compatibility.perl_padding, remaining)?)
        }
    };
    Ok(Selection {
        bytes,
        terminal_padding,
    })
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
}
