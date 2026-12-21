//! Compact canonical Huffman tables shared by fixed codes and dynamic block alphabets.

use super::{Cursor, Error};

#[derive(Clone, Debug)]
pub(super) struct Tree {
    counts: [u16; 16],
    symbols: [u16; 288],
    width: u8,
}

pub(super) enum Alphabet {
    Codes,
    Literal,
    Distance,
}

impl Tree {
    pub(super) const fn empty() -> Self {
        Self {
            counts: [0; 16],
            symbols: [0; 288],
            width: 0,
        }
    }

    /// Store symbols in length/symbol order. A degenerate distance alphabet can be empty
    /// when every decoded token is a literal or the end of the block.
    pub(super) const fn build(lengths: &[u8], kind: Alphabet) -> Result<Self, Error> {
        let mut tree = Self::empty();
        let mut symbol = 0;
        while symbol < lengths.len() {
            let length = lengths[symbol];
            if length > 15 {
                return Err(Error::Tree);
            }
            if length != 0 {
                tree.counts[length as usize] += 1;
                if length > tree.width {
                    tree.width = length;
                }
            }
            symbol += 1;
        }
        if tree.width == 0 {
            return if matches!(kind, Alphabet::Distance) {
                Ok(tree)
            } else {
                Err(Error::Tree)
            };
        }
        let mut remaining = 1i32;
        let mut offsets = [0usize; 16];
        let mut length = 1;
        while length <= tree.width as usize {
            remaining = remaining * 2 - tree.counts[length] as i32;
            if remaining < 0 {
                return Err(Error::Tree);
            }
            offsets[length] = offsets[length - 1] + tree.counts[length - 1] as usize;
            length += 1;
        }
        if remaining != 0 && (matches!(kind, Alphabet::Codes) || tree.width != 1) {
            return Err(Error::Tree);
        }
        symbol = 0;
        while symbol < lengths.len() {
            let length = lengths[symbol] as usize;
            if length != 0 {
                tree.symbols[offsets[length]] = symbol as u16;
                offsets[length] += 1;
            }
            symbol += 1;
        }
        Ok(tree)
    }

    /// Deflate transmits Huffman codes with their most significant code bit first.
    pub(super) fn read(&self, cursor: &mut Cursor<'_>) -> Result<u16, Error> {
        let mut code = 0u16;
        let mut first = 0u16;
        let mut index = 0;
        for length in 1..=usize::from(self.width) {
            code = (code << 1) | cursor.read(1)? as u16;
            let count = self.counts[length];
            if code < first + count {
                return Ok(self.symbols[index + usize::from(code - first)]);
            }
            first = (first + count) << 1;
            index += usize::from(count);
        }
        Err(Error::Code)
    }
}

const fn fixed_literal() -> Tree {
    let mut lengths = [0u8; 288];
    let mut index = 0;
    while index < lengths.len() {
        lengths[index] = match index {
            0..=143 => 8,
            144..=255 => 9,
            256..=279 => 7,
            _ => 8,
        };
        index += 1;
    }
    match Tree::build(&lengths, Alphabet::Literal) {
        Ok(tree) => tree,
        Err(_) => panic!("RFC 1951 fixed literal tree"),
    }
}

pub(super) static FIXED_LITERAL: Tree = fixed_literal();
pub(super) static FIXED_DISTANCE: Tree = match Tree::build(&[5; 32], Alphabet::Distance) {
    Ok(tree) => tree,
    Err(_) => panic!("RFC 1951 fixed distance tree"),
};
