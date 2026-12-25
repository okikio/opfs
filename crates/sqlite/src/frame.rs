//! The binary form of parameters and rows. `src/backend/sqlite/engine/frame.ts` is the other side.
//!
//! One statement crosses the boundary as one input and one output, whatever its number of rows. Every number is little
//! endian. A value is a tag byte and its content:
//!
//! ```text
//! 0  null
//! 1  integer   i64
//! 2  real      f64
//! 3  text      u32 length, UTF-8 bytes
//! 4  blob      u32 length, bytes
//! ```
//!
//! Parameters are values without a gap. A reply is `i64` changed rows, `u32` columns, each column name as `u32` length
//! and bytes, and then the values of every row. The end of the reply ends the rows.

/// One parameter, borrowed from the caller's input.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Value<'a> {
    /// SQL `NULL`.
    Null,
    /// A 64-bit integer.
    Integer(i64),
    /// A double.
    Real(f64),
    /// UTF-8 text.
    Text(&'a [u8]),
    /// Bytes.
    Blob(&'a [u8]),
}

/// Splits `count` bytes off the front of `input`.
fn take<'a>(input: &mut &'a [u8], count: usize) -> Option<&'a [u8]> {
    let (head, tail) = input.split_at_checked(count)?;
    *input = tail;
    Some(head)
}

/// Splits a length and that many bytes off the front of `input`.
fn take_bytes<'a>(input: &mut &'a [u8]) -> Option<&'a [u8]> {
    let length = u32::from_le_bytes(take(input, 4)?.try_into().ok()?);
    take(input, usize::try_from(length).ok()?)
}

/// Reads every parameter, or `None` when the input is not complete.
pub fn read(mut input: &[u8]) -> Option<Vec<Value<'_>>> {
    let mut values = Vec::new();
    while let Some((tag, tail)) = input.split_first() {
        input = tail;
        values.push(match tag {
            0 => Value::Null,
            1 => Value::Integer(i64::from_le_bytes(take(&mut input, 8)?.try_into().ok()?)),
            2 => Value::Real(f64::from_le_bytes(take(&mut input, 8)?.try_into().ok()?)),
            3 => Value::Text(take_bytes(&mut input)?),
            4 => Value::Blob(take_bytes(&mut input)?),
            _ => return None,
        });
    }
    Some(values)
}

/// Appends a length and `bytes`. SQLite limits one value to less than 2 GiB, so the length always fits.
pub fn write_bytes(output: &mut Vec<u8>, bytes: &[u8]) {
    let length = u32::try_from(bytes.len()).expect("SQLite values are shorter than 2 GiB");
    output.extend_from_slice(&length.to_le_bytes());
    output.extend_from_slice(bytes);
}

/// Appends one value.
pub fn write(output: &mut Vec<u8>, value: Value<'_>) {
    match value {
        Value::Null => output.push(0),
        Value::Integer(value) => {
            output.push(1);
            output.extend_from_slice(&value.to_le_bytes());
        }
        Value::Real(value) => {
            output.push(2);
            output.extend_from_slice(&value.to_le_bytes());
        }
        Value::Text(value) => {
            output.push(3);
            write_bytes(output, value);
        }
        Value::Blob(value) => {
            output.push(4);
            write_bytes(output, value);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_back_what_it_writes() {
        let values = [
            Value::Null,
            Value::Integer(i64::MIN),
            Value::Real(0.5),
            Value::Text("é".as_bytes()),
            Value::Blob(&[0, 255]),
        ];
        let mut output = Vec::new();
        for value in values {
            write(&mut output, value);
        }
        assert_eq!(read(&output).unwrap(), values);
    }

    #[test]
    fn refuses_a_short_or_unknown_value() {
        for input in [&[1, 0][..], &[3, 5, 0, 0, 0, 1], &[3, 255, 255, 255, 255], &[9]] {
            assert_eq!(read(input), None);
        }
    }
}
