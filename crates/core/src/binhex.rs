//! Allocation-free inspection of the RFC 1741 BinHex 4.0 header.
//!
//! This profile verifies only the header CRC and declared sizes. It does not read either fork or
//! claim that the input includes a complete attachment. Filenames remain Macintosh bytes.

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
    /// Bytes allowed through the encoded header checksum.
    pub input_bytes: usize,
    /// Maximum declared size of each fork.
    pub fork_bytes: u32,
}

/// Why a header could not be inspected.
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
    /// The header version is outside the supported profile.
    Version,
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
    fn preamble(&mut self, maximum: usize) -> Result<(), Error> {
        let mut start = 0;
        let mut found = false;
        while self.at < maximum {
            let at = self.at;
            let byte = self.raw()?;
            if matches!(byte, b'\r' | b'\n') {
                found |= &self.input[start..at] == BANNER;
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
    fn packed(&mut self) -> Result<u8, Error> {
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
                return Err(Error::Truncated);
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
        Ok(byte)
    }

    /// A run can cross the name, fixed fields, or checksum without resetting the decoder.
    fn next(&mut self) -> Result<u8, Error> {
        if self.repeating > 0 {
            self.repeating -= 1;
            return self.previous.ok_or(Error::Framing);
        }
        let byte = self.packed()?;
        if byte == MARKER {
            match self.packed()? {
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
}

/// Compute CRC16/XMODEM over the decoded header before using its declared sizes.
fn crc16(bytes: &[u8]) -> u16 {
    let mut state = 0u16;
    for &byte in bytes {
        state ^= u16::from(byte) << 8;
        for _ in 0..8 {
            state = (state << 1) ^ (0x1021 & 0u16.wrapping_sub(state >> 15));
        }
    }
    state
}

/// Inspect a buffered prefix containing a complete canonical BinHex 4.0 version-zero header.
///
/// The caller retains the input and can pass a prefix of a large attachment. Work and memory are
/// bounded by the encoded input limit and fixed-size header buffer. No fork content is admitted.
pub fn inspect(input: &[u8], limits: Limits) -> Result<Header, Error> {
    let mut decoder = Decoder {
        input,
        limit: limits.input_bytes,
        at: 0,
        column: 1,
        bits: 0,
        remaining_bits: 0,
        previous: None,
        repeating: 0,
    };
    decoder.preamble(limits.preamble_bytes)?;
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
    let stored = u16::from_be_bytes([decoder.next()?, decoder.next()?]);
    if stored != crc16(&bytes[..length]) {
        return Err(Error::Checksum);
    }
    if bytes[name_len + 1] != 0 {
        return Err(Error::Version);
    }
    let header = Header { bytes, name_len };
    if header.data_size() > limits.fork_bytes || header.resource_size() > limits.fork_bytes {
        return Err(Error::Budget);
    }
    Ok(header)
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
}
