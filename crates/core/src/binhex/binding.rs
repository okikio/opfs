//! Bounded BinHex profile shared by foreign hosts.

use super::{Compatibility, Error, Fork, Limits, Policy, Selection};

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
/// banner and bit 2 Convert::BinHex padding. Other bits are rejected.
pub fn read(source: &[u8], offset: u32, length: u32, flags: u32) -> Result<Selection, i32> {
    if flags & !7 != 0 {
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
    super::read(
        source,
        fork,
        offset,
        length,
        Policy {
            compatibility,
            ..POLICY
        },
    )
    .map_err(|error| match error {
        Error::Range | Error::Cancelled => -1,
        Error::Budget => -2,
        Error::Truncated | Error::Framing => -3,
        Error::Checksum | Error::DataChecksum | Error::ResourceChecksum => -4,
        Error::Version => -5,
    })
}

/// Successful status. Zero means the call verified only the selected data fork. Positive values
/// encode the verified terminal padding byte count plus one.
pub fn status(selection: &Selection) -> i32 {
    selection.terminal_padding.map_or(0, |count| i32::from(count) + 1)
}
