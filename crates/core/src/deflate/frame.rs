//! Exact raw, zlib and gzip framing around the resumable DEFLATE state.

use super::{Error, Limits, Raw, Status, Step};

/// One raw stream or one member around raw DEFLATE.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Format {
    /// RFC 1951 bytes with no wrapper.
    Raw,
    /// RFC 1950 header and Adler-32 trailer. Supply an explicit dictionary constructor for FDICT.
    Zlib,
    /// One RFC 1952 member with optional header fields and a CRC32/ISIZE trailer.
    Gzip,
}

/// Decode one exact stream without allocating, returning the number of bytes written.
///
/// Gzip requires a 32 KiB history window. Zlib uses its declared window, up to 32 KiB. The supplied
/// output can be larger than the decoded stream. Surplus bytes after the final block or trailer are refused.
///
/// # Errors
///
/// Returns a framing, checksum or policy error. On error, treat the entire output as scratch.
pub fn decode(
    format: Format,
    input: &[u8],
    output: &mut [u8],
    history: &mut [u8],
    limits: Limits,
) -> Result<usize, Error> {
    decode_complete(FrameDecoder::new(format, history, limits)?, input, output)
}

/// Decode a series of RFC 1952 gzip members, reusing the caller's 32 KiB history window.
///
/// The input, decoded-byte and block budgets cover the full sequence. Each member starts with empty history.
/// # Errors
/// Returns a terminal format or policy error. Treat the entire output as scratch on failure.
pub fn decode_gzip_members(
    input: &[u8],
    output: &mut [u8],
    history: &mut [u8],
    limits: Limits,
) -> Result<usize, Error> {
    decode_complete(FrameDecoder::new_gzip_members(history, limits)?, input, output)
}

/// Decode one exact RFC 1950 stream, optionally using the supplied preset dictionary when FDICT is set.
///
/// The decoder hashes the full dictionary and seeds only the suffix that fits the declared window.
/// # Errors
/// Returns a format or budget error. Treat the complete output as scratch on failure.
pub fn decode_zlib_with_dictionary(
    input: &[u8],
    output: &mut [u8],
    history: &mut [u8],
    dictionary: &[u8],
    limits: Limits,
) -> Result<usize, Error> {
    decode_complete(
        FrameDecoder::new_zlib_with_dictionary(history, dictionary, limits)?,
        input,
        output,
    )
}

fn decode_complete(mut decoder: FrameDecoder<&mut [u8]>, input: &[u8], output: &mut [u8]) -> Result<usize, Error> {
    let step = decoder.step(input, output, true)?;
    match step.status {
        Status::Done => Ok(step.written),
        Status::Output => Err(Error::OutputLimit),
        Status::Input => Err(Error::Truncated),
    }
}

#[derive(Clone, Copy, Debug)]
enum Phase {
    Header,
    DictionaryId,
    ExtraLength,
    Extra(usize),
    Name,
    Comment,
    HeaderCrc,
    Deflate,
    Trailer,
    End,
}

/// Advance a raw, gzip or zlib stream across arbitrary input and output spans.
///
/// Uses either a caller-owned history window or, with the `alloc` feature, an owned window. The
/// only input carried across calls is framing and token state. Provisional plaintext must not
/// be treated as verified until the caller observes `Status::Done`.
#[derive(Clone, Debug)]
pub struct FrameDecoder<History> {
    history: History,
    window: usize,
    raw: Raw,
    format: Format,
    concatenated: bool,
    dictionary: Option<(u32, usize)>,
    phase: Phase,
    limits: Limits,
    input: usize,
    checksum: u32,
    failed: bool,
    final_remaining: Option<usize>,
    flags: u8,
    field: [u8; 10],
    held: usize,
}

impl<'a> FrameDecoder<&'a mut [u8]> {
    /// Start a stream using a borrowed history window.
    ///
    /// # Errors
    ///
    /// Rejects an invalid history extent. A frame that declares a larger window is refused when read.
    pub fn new(format: Format, history: &'a mut [u8], limits: Limits) -> Result<Self, Error> {
        Self::with_history(format, history, limits)
    }

    /// Start a zlib stream with caller-owned history and a known preset dictionary.
    ///
    /// The dictionary is borrowed only during construction. The caller must keep it stable during that call.
    /// # Errors
    /// Rejects an invalid history extent.
    pub fn new_zlib_with_dictionary(history: &'a mut [u8], dictionary: &[u8], limits: Limits) -> Result<Self, Error> {
        let mut decoder = Self::new(Format::Zlib, history, limits)?;
        decoder.seed_dictionary(adler32(dictionary, 1), dictionary);
        Ok(decoder)
    }

    /// Read consecutive gzip members through physical EOF using a borrowed 32 KiB window.
    /// # Errors
    /// Returns a window error unless the history is exactly 32 KiB.
    pub fn new_gzip_members(history: &'a mut [u8], limits: Limits) -> Result<Self, Error> {
        let mut decoder = Self::new(Format::Gzip, history, limits)?;
        decoder.concatenated = true;
        Ok(decoder)
    }
}

#[cfg(feature = "alloc")]
impl FrameDecoder<alloc::vec::Vec<u8>> {
    /// Start a stream using an owned 32 KiB history window.
    ///
    /// # Errors
    ///
    /// Returns a limit error if the history allocation cannot be reserved.
    pub fn owned(format: Format, limits: Limits) -> Result<Self, Error> {
        let mut history = alloc::vec::Vec::new();
        history.try_reserve_exact(32768).map_err(|_| Error::OutputLimit)?;
        history.resize(32768, 0);
        Self::with_history(format, history, limits)
    }

    /// Read consecutive gzip members through physical EOF using one owned 32 KiB window.
    /// # Errors
    /// Returns a limit error if the history allocation cannot be reserved.
    pub fn owned_gzip_members(limits: Limits) -> Result<Self, Error> {
        let mut decoder = Self::owned(Format::Gzip, limits)?;
        decoder.concatenated = true;
        Ok(decoder)
    }

    /// The binding already computed the identifier before retaining at most one window of bytes.
    pub(super) fn owned_zlib_prepared(id: u32, suffix: &[u8], limits: Limits) -> Result<Self, Error> {
        let mut decoder = Self::owned(Format::Zlib, limits)?;
        decoder.seed_dictionary(id, suffix);
        Ok(decoder)
    }
}

impl<History: AsMut<[u8]>> FrameDecoder<History> {
    fn with_history(format: Format, mut history: History, limits: Limits) -> Result<Self, Error> {
        let bytes = history.as_mut();
        if format == Format::Gzip && bytes.len() != 32768 {
            return Err(Error::Window);
        }
        let window = bytes.len();
        let raw = Raw::new(bytes, &[], limits)?;
        Ok(Self {
            history,
            window,
            raw,
            format,
            concatenated: false,
            dictionary: None,
            phase: if format == Format::Raw {
                Phase::Deflate
            } else {
                Phase::Header
            },
            limits,
            input: 0,
            checksum: if format == Format::Gzip { u32::MAX } else { 1 },
            failed: false,
            final_remaining: None,
            flags: 0,
            field: [0; 10],
            held: 0,
        })
    }

    fn seed_dictionary(&mut self, id: u32, dictionary: &[u8]) {
        let length = dictionary.len().min(self.window);
        self.history.as_mut()[..length].copy_from_slice(&dictionary[dictionary.len() - length..]);
        self.dictionary = Some((id, length));
    }

    /// Feed this span and write into the supplied output. Supply the unconsumed input again after
    /// `Status::Output`. Set `final_input` only when the supplied span ends at physical EOF.
    /// Keep it set while draining any remaining output from that final span.
    ///
    /// The decoder requires physical EOF even if its final block or trailer already ended. An
    /// empty final span can confirm EOF. In concatenated gzip mode, the next byte begins another member.
    /// Single-stream modes reject any additional bytes.
    ///
    /// # Errors
    ///
    /// Errors are terminal. Discard this call's output if it fails. EOF without a complete stream
    /// is truncation.
    pub fn step(&mut self, input: &[u8], output: &mut [u8], final_input: bool) -> Result<Step, Error> {
        if self.failed {
            return Err(Error::Failed);
        }
        if let Some(remaining) = self.final_remaining {
            if input.len() > remaining {
                self.failed = true;
                return Err(Error::Trailing);
            }
            if !final_input || input.len() != remaining {
                self.failed = true;
                return Err(Error::Truncated);
            }
        }
        if input.len() > self.limits.input_bytes - self.input {
            self.failed = true;
            return Err(Error::InputLimit);
        }
        let result = self.drive(input, output, final_input);
        match result {
            Ok(step) if step.status == Status::Input && final_input => {
                self.failed = true;
                Err(Error::Truncated)
            }
            Ok(step) => {
                self.input += step.read;
                if final_input {
                    self.final_remaining = Some(input.len() - step.read);
                }
                Ok(step)
            }
            Err(error) => {
                self.failed = true;
                Err(error)
            }
        }
    }

    fn drive(&mut self, input: &[u8], output: &mut [u8], final_input: bool) -> Result<Step, Error> {
        let mut read = 0;
        let mut written = 0;
        let status = loop {
            match self.phase {
                Phase::Header if self.format == Format::Zlib => {
                    if !self.field(input, &mut read, 2, false) {
                        break Status::Input;
                    }
                    let [method, flags] = [self.field[0], self.field[1]];
                    let scale = method >> 4;
                    if method & 15 != 8 || scale > 7 || u16::from_be_bytes([method, flags]) % 31 != 0 {
                        return Err(Error::Header);
                    }
                    let dictionary = flags & 32 != 0;
                    if dictionary && self.dictionary.is_none() {
                        return Err(Error::Dictionary);
                    }
                    let window = 1 << (scale + 8);
                    if window > self.window {
                        return Err(Error::Window);
                    }
                    self.window = window;
                    self.phase = if dictionary {
                        Phase::DictionaryId
                    } else {
                        Phase::Deflate
                    };
                }
                Phase::DictionaryId => {
                    if !self.field(input, &mut read, 4, false) {
                        break Status::Input;
                    }
                    let (id, seeded) = self.dictionary.take().ok_or(Error::Dictionary)?;
                    if self.field[..4] != id.to_be_bytes() {
                        return Err(Error::Checksum);
                    }
                    // CINFO can reduce the window after construction. Keep only the latest bytes in that window.
                    let length = seeded.min(self.window);
                    self.history.as_mut().copy_within(seeded - length..seeded, 0);
                    self.raw.head = length & (self.window - 1);
                    self.raw.available = length;
                    self.phase = Phase::Deflate;
                }
                Phase::Header => {
                    if !self.field(input, &mut read, 10, true) {
                        break Status::Input;
                    }
                    if self.field[..3] != [31, 139, 8] || self.field[3] & 224 != 0 {
                        return Err(Error::Header);
                    }
                    self.flags = self.field[3];
                    self.gzip_next();
                }
                Phase::ExtraLength => {
                    if !self.field(input, &mut read, 2, true) {
                        break Status::Input;
                    }
                    self.phase = Phase::Extra(usize::from(u16::from_le_bytes([self.field[0], self.field[1]])));
                }
                Phase::Extra(remaining) => {
                    let count = remaining.min(input.len() - read);
                    self.checksum = crate::crc32(&input[read..read + count], self.checksum);
                    read += count;
                    if count != remaining {
                        self.phase = Phase::Extra(remaining - count);
                        break Status::Input;
                    }
                    self.gzip_next();
                }
                Phase::Name | Phase::Comment => {
                    let bytes = &input[read..];
                    let zero = bytes.iter().position(|&byte| byte == 0);
                    let count = zero.map_or(bytes.len(), |index| index + 1);
                    self.checksum = crate::crc32(&bytes[..count], self.checksum);
                    read += count;
                    if zero.is_none() {
                        break Status::Input;
                    }
                    self.gzip_next();
                }
                Phase::HeaderCrc => {
                    if !self.field(input, &mut read, 2, false) {
                        break Status::Input;
                    }
                    if !self.checksum as u16 != u16::from_le_bytes([self.field[0], self.field[1]]) {
                        return Err(Error::Checksum);
                    }
                    self.gzip_next();
                }
                Phase::Deflate => {
                    let step = self.raw.step(
                        &mut self.history.as_mut()[..self.window],
                        &input[read..],
                        &mut output[written..],
                    )?;
                    read += step.read;
                    let start = written;
                    written += step.written;
                    let bytes = &output[start..written];
                    self.checksum = match self.format {
                        Format::Raw => self.checksum,
                        Format::Zlib => adler32(bytes, self.checksum),
                        Format::Gzip => crate::crc32(bytes, self.checksum),
                    };
                    if step.status != Status::Done {
                        break step.status;
                    }
                    self.phase = if self.format == Format::Raw {
                        Phase::End
                    } else {
                        Phase::Trailer
                    };
                }
                Phase::Trailer => {
                    let size = if self.format == Format::Zlib { 4 } else { 8 };
                    if !self.field(input, &mut read, size, false) {
                        break Status::Input;
                    }
                    let valid = if self.format == Format::Zlib {
                        self.field[..4] == self.checksum.to_be_bytes()
                    } else {
                        self.field[..4] == (!self.checksum).to_le_bytes()
                            && self.field[4..8] == (self.raw.output as u32).to_le_bytes()
                    };
                    if !valid {
                        return Err(Error::Checksum);
                    }
                    self.phase = Phase::End;
                }
                Phase::End => {
                    if read == input.len() {
                        break if final_input { Status::Done } else { Status::Input };
                    }
                    if !self.concatenated {
                        return Err(Error::Trailing);
                    }
                    // Carry the unused budgets forward. Raw starts with zero available history even though
                    // the same backing window now contains plaintext from the preceding member.
                    let limits = Limits {
                        input_bytes: self.limits.input_bytes - self.input - read,
                        output_bytes: self.raw.limits.output_bytes - self.raw.output,
                        blocks: self.raw.limits.blocks - self.raw.blocks,
                    };
                    self.raw = Raw::new(self.history.as_mut(), &[], limits)?;
                    self.checksum = u32::MAX;
                    self.phase = Phase::Header;
                }
            }
        };
        Ok(Step { read, written, status })
    }

    /// Carry only the bytes of the current fixed-width framing field.
    fn field(&mut self, input: &[u8], read: &mut usize, size: usize, crc: bool) -> bool {
        let count = (size - self.held).min(input.len() - *read);
        let bytes = &input[*read..*read + count];
        self.field[self.held..self.held + count].copy_from_slice(bytes);
        if crc {
            self.checksum = crate::crc32(bytes, self.checksum);
        }
        self.held += count;
        *read += count;
        if self.held == size {
            self.held = 0;
            return true;
        }
        false
    }

    /// Consume optional gzip fields in wire order and start a fresh payload checksum.
    fn gzip_next(&mut self) {
        for (flag, phase) in [
            (4, Phase::ExtraLength),
            (8, Phase::Name),
            (16, Phase::Comment),
            (2, Phase::HeaderCrc),
        ] {
            if self.flags & flag != 0 {
                self.phase = phase;
                self.flags &= !flag;
                return;
            }
        }
        self.checksum = u32::MAX;
        self.phase = Phase::Deflate;
    }
}

/// Each 5552-byte group keeps both unreduced sums within u32.
pub(super) fn adler32(bytes: &[u8], checksum: u32) -> u32 {
    let (mut low, mut high) = (checksum & 65535, checksum >> 16);
    for chunk in bytes.chunks(5552) {
        for &byte in chunk {
            low += u32::from(byte);
            high += low;
        }
        low %= 65521;
        high %= 65521;
    }
    high << 16 | low
}
