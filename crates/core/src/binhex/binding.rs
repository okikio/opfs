//! Bounded BinHex profile shared by foreign hosts.

use alloc::vec::Vec;

use super::{Compatibility, Error, Fork, Limits, Policy, Range, ReadMode, Receipt, format_only};

/// Largest encoded attachment accepted by one call.
pub const MAX_INPUT: usize = 32 * 1024 * 1024;
/// Largest selected range returned by one call.
pub const MAX_OUTPUT: usize = 16 * 1024 * 1024;

const POLICY: Policy = Policy {
    limits: Limits {
        preamble_bytes: 4096,
        input_bytes: MAX_INPUT,
        fork_bytes: 64 * 1024 * 1024,
    },
    decoded_bytes: 64 * 1024 * 1024,
    output_bytes: MAX_OUTPUT,
    compatibility: Compatibility {
        macutils_banner: false,
        perl_padding: false,
    },
};

/// Run the version-one buffered contract. Bit 0 selects the resource fork, bit 1 the macutils
/// banner, bit 2 Convert::BinHex padding and bit 3 an unchecked prefix. Other bits are rejected.
pub fn read(source: &[u8], offset: u32, length: u32, flags: u32) -> Result<(Vec<u8>, Receipt), i32> {
    if flags & !15 != 0 {
        return Err(-1);
    }
    if source.len() > MAX_INPUT || u64::from(length) > MAX_OUTPUT as u64 {
        return Err(-2);
    }
    let fork = if flags & 1 == 0 { Fork::Data } else { Fork::Resource };
    let compatibility = Compatibility {
        macutils_banner: flags & 2 != 0,
        perl_padding: flags & 4 != 0,
    };
    let mode = if flags & 8 == 0 {
        ReadMode::Verified
    } else {
        ReadMode::Prefix
    };
    format_only(super::read_from(
        source.iter().copied().map(Ok),
        Range {
            fork,
            offset,
            length,
            mode,
        },
        Policy {
            compatibility,
            ..POLICY
        },
    ))
    .map_err(|error| match error {
        Error::Range | Error::Cancelled => -1,
        Error::Budget => -2,
        Error::Truncated | Error::Framing => -3,
        Error::Checksum | Error::DataChecksum | Error::ResourceChecksum => -4,
        Error::Version => -5,
    })
}

/// Success status. Zero means the data fork alone was checked. Values one through three mean
/// both forks and terminal framing were checked and encode padding plus one. Four means that
/// neither fork was checked.
pub fn status(receipt: &Receipt) -> i32 {
    if let Some(count) = receipt.terminal_padding {
        i32::from(count) + 1
    } else if receipt.data_verified {
        0
    } else {
        4
    }
}
