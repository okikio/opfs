//! Raw LZO1X blocks with caller-owned output.
//!
//! The parser accepts legacy blocks and the version 1 zero-run extension.
//! The writer emits legacy blocks. Neither operation allocates when the caller
//! supplies scratch and output. EOF proves framing; the container owns checksums.

#[cfg(feature = "alloc")]
pub mod binding;
mod write;
pub use write::{WriteError, encode_block, maximum_encoded_len, scratch_words};

const MIN_BLOCK_BYTES: usize = 3;

/// Why a complete raw block could not be accepted.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ReadError {
    /// The input ended inside an instruction or literal extent.
    Truncated,
    /// A copy would refer to bytes outside the output history.
    History,
    /// The declared output bound was exceeded.
    Budget,
    /// Output length differs from the caller's exact destination.
    Size,
    /// The bitstream version is outside the supported profile.
    Version,
    /// The end marker is invalid or additional bytes follow it.
    Terminal,
}

/// Return the exact decoded length without writing any output.
///
/// The scan checks history distances, extension lengths, and the terminal
/// marker. It never expands matches.
/// # Errors
/// Returns the first rejected format instruction or output bound.
pub fn measure_block(input: &[u8], maximum: usize) -> Result<usize, ReadError> {
    walk(input, maximum, None)
}

/// Decode one complete block into an exact-size destination.
///
/// A preflight scan verifies the entire block and size. Every error leaves
/// the destination untouched, including a malformed final instruction.
/// # Errors
/// Returns a format or output size refusal.
pub fn decode_block(input: &[u8], output: &mut [u8]) -> Result<(), ReadError> {
    if measure_block(input, output.len())? != output.len() {
        return Err(ReadError::Size);
    }
    walk(input, output.len(), Some(output)).map(|_| ())
}

/// Consume an admitted span and keep the unconsumed suffix as the cursor.
fn take<'a>(input: &mut &'a [u8], length: usize) -> Result<&'a [u8], ReadError> {
    let (bytes, rest) = input.split_at_checked(length).ok_or(ReadError::Truncated)?;
    *input = rest;
    Ok(bytes)
}

fn byte(input: &mut &[u8]) -> Result<usize, ReadError> {
    Ok(usize::from(take(input, 1)?[0]))
}

fn word(input: &[u8]) -> Result<usize, ReadError> {
    Ok(usize::from(u16::from_le_bytes(
        *input.first_chunk().ok_or(ReadError::Truncated)?,
    )))
}

/// Zero extension bytes each add 255; the final nonzero byte closes the operand.
fn length(input: &mut &[u8], field: usize, direct: usize, base: usize, room: usize) -> Result<usize, ReadError> {
    if field != 0 {
        return Ok(field + direct);
    }
    let mut count = base;
    loop {
        let next = byte(input)?;
        let add = if next == 0 { 255 } else { next };
        if add > room.saturating_sub(count) {
            return Err(ReadError::Budget);
        }
        count += add;
        if next != 0 {
            return Ok(count);
        }
    }
}

struct Instruction {
    matched: usize,
    // A zero distance with a nonempty matched extent is a version 1 zero run.
    distance: usize,
    literals: usize,
    next: usize,
}

fn literals(count: usize) -> Instruction {
    Instruction {
        matched: 0,
        distance: 0,
        literals: count,
        next: count.min(4),
    }
}

fn matched(count: usize, distance: usize, follow: usize) -> Instruction {
    Instruction {
        matched: count,
        distance,
        literals: follow,
        next: follow,
    }
}

/// Read one complete instruction. A recognized end marker leaves no bytes behind.
fn instruction(
    input: &mut &[u8],
    opcode: usize,
    state: usize,
    rle: bool,
    room: usize,
) -> Result<Option<Instruction>, ReadError> {
    let result = match opcode {
        0..=15 if state == 0 => literals(length(input, opcode, 3, 18, room)?),
        0..=15 => {
            let high = byte(input)? << 2;
            let base = if state == 4 { 2049 } else { 1 };
            let count = if state == 4 { 3 } else { 2 };
            matched(count, high + (opcode >> 2) + base, opcode & 3)
        }
        64.. => {
            let high = byte(input)? << 3;
            matched((opcode >> 5) + 1, high + ((opcode >> 2) & 7) + 1, opcode & 3)
        }
        _ => {
            let far = opcode < 32;
            if far && rle && opcode & 248 == 24 {
                let follow = word(input)?;
                if follow & 0xfffc == 0xfffc {
                    let bytes = take(input, 3)?;
                    return Ok(Some(matched(
                        ((usize::from(bytes[2]) << 3) | (opcode & 7)) + 4,
                        0,
                        follow & 3,
                    )));
                }
            }
            let (field, base) = if far { (opcode & 7, 9) } else { (opcode & 31, 33) };
            let count = length(input, field, 2, base, room)?;
            let operand = word(take(input, 2)?)?;
            let offset = (operand >> 2) + if far { (opcode & 8) << 11 } else { 0 };
            if far && offset == 0 {
                return if count == 3 && input.is_empty() {
                    Ok(None)
                } else {
                    Err(ReadError::Terminal)
                };
            }
            matched(count, offset + if far { 16384 } else { 1 }, operand & 3)
        }
    };
    Ok(Some(result))
}

/// Walk identical instructions in preflight and output modes.
fn walk(mut input: &[u8], maximum: usize, mut output: Option<&mut [u8]>) -> Result<usize, ReadError> {
    if input.len() < MIN_BLOCK_BYTES {
        return Err(ReadError::Truncated);
    }
    // A three-byte block beginning in 17 can be the canonical empty block.
    let rle = if input.len() >= 5 && input[0] == 17 {
        match take(&mut input, 2)?[1] {
            0 => false,
            1 => true,
            _ => return Err(ReadError::Version),
        }
    } else {
        false
    };
    let mut published = 0;
    let mut state = 0;
    let mut initial = true;
    loop {
        let opcode = byte(&mut input)?;
        let step = if initial && opcode > 17 {
            Some(literals(opcode - 17))
        } else {
            instruction(&mut input, opcode, state, rle, maximum - published)?
        };
        let Some(step) = step else {
            return Ok(published);
        };
        initial = false;
        if step.distance > published {
            return Err(ReadError::History);
        }
        let bytes = take(&mut input, step.literals)?;
        let room = maximum - published;
        if step.matched > room || bytes.len() > room - step.matched {
            return Err(ReadError::Budget);
        }
        let literal_start = published + step.matched;
        let end = literal_start + bytes.len();
        if let Some(destination) = &mut output {
            copy_match(destination, published, step.distance, step.matched);
            destination[literal_start..end].copy_from_slice(bytes);
        }
        published = end;
        state = step.next;
    }
}

/// Seed an overlapping match from history, then double the repeated prefix.
/// Long matches use bulk copies without reading beyond the emitted prefix.
fn copy_match(output: &mut [u8], at: usize, distance: usize, count: usize) {
    if count == 0 {
        return;
    }
    if distance == 0 {
        output[at..at + count].fill(0);
        return;
    }
    if distance == 1 {
        let value = output[at - 1];
        output[at..at + count].fill(value);
        return;
    }
    let mut written = count.min(distance);
    output.copy_within(at - distance..at - distance + written, at);
    while written < count {
        let part = written.min(count - written);
        output.copy_within(at..at + part, at + written);
        written += part;
    }
}

#[cfg(test)]
mod tests;
