extern crate std;

use std::vec;

use super::*;
use crate::Sha256;

const ARCHIVE: &[u8] = include_bytes!("../../tests/fixtures/xar/apple-gzip-sha256.xar");
const LIMITS: Limits = Limits {
    packed: 1024,
    xml: 4096,
    blocks: 32,
};

#[test]
fn xar_toc_decodes_apple_bytes_exactly() {
    let header = Header::read(&ARCHIVE[..HEADER_BYTES], ARCHIVE.len() as u64, LIMITS).unwrap();
    assert_eq!(header.toc_range(), 28..967);
    assert_eq!(header.xml_bytes(), 3741);
    assert_eq!(header.checksum(), Checksum::Sha256);

    let mut xml = vec![0; header.xml_bytes()];
    let mut history = vec![0; 32768];
    let text = header
        .decode_toc(&ARCHIVE[header.toc_range()], &mut xml, &mut history)
        .unwrap();
    let mut digest = Sha256::new();
    digest.update(text.as_bytes());
    assert_eq!(
        digest.digest(),
        [
            0x09, 0xd5, 0x14, 0x64, 0x4f, 0x06, 0xce, 0x7a, 0x09, 0x6b, 0x64, 0xbf, 0xb0, 0xb0, 0x4d, 0xa7, 0x76, 0x85,
            0x53, 0xcc, 0x96, 0xc4, 0x97, 0x0f, 0xca, 0x3f, 0xbf, 0xed, 0x6b, 0xcc, 0x14, 0x27,
        ]
    );
}

#[test]
fn xar_toc_admits_header_before_reading_payload() {
    let extent = ARCHIVE.len() as u64;
    for length in 0..HEADER_BYTES {
        assert_eq!(Header::read(&ARCHIVE[..length], extent, LIMITS), Err(Error::Truncated));
    }
    assert_eq!(Header::read(ARCHIVE, 966, LIMITS), Err(Error::Truncated));
    for (packed, xml) in [(938, 3741), (939, 3740)] {
        assert_eq!(
            Header::read(ARCHIVE, extent, Limits { packed, xml, ..LIMITS }),
            Err(Error::Limit)
        );
    }
    let mut prefix: [u8; HEADER_BYTES] = ARCHIVE[..HEADER_BYTES].try_into().unwrap();
    prefix[4..6].copy_from_slice(&64u16.to_be_bytes());
    assert_eq!(Header::read(&prefix, extent, LIMITS), Err(Error::Profile));
    prefix[4..6].copy_from_slice(&28u16.to_be_bytes());
    for (code, checksum) in [
        (0, Checksum::None),
        (1, Checksum::Sha1),
        (3, Checksum::Sha256),
        (4, Checksum::Sha512),
    ] {
        prefix[27] = code;
        assert_eq!(Header::read(&prefix, extent, LIMITS).unwrap().checksum(), checksum);
    }
    prefix[27] = 2;
    assert_eq!(Header::read(&prefix, extent, LIMITS), Err(Error::Profile));
    prefix[27] = 3;
    prefix[8..16].copy_from_slice(&u64::MAX.to_be_bytes());
    let unlimited = Limits {
        packed: usize::MAX,
        xml: usize::MAX,
        blocks: usize::MAX,
    };
    assert_eq!(Header::read(&prefix, u64::MAX, unlimited), Err(Error::Limit));
}

#[test]
fn xar_toc_checks_envelope_output_width_and_block_budget() {
    let source = ARCHIVE.len() as u64;
    let header = Header::read(ARCHIVE, source, LIMITS).unwrap();
    let mut xml = vec![0; header.xml_bytes()];
    let mut history = vec![0; 32768];
    let mut packed = ARCHIVE[header.toc_range()].to_vec();
    let short = &packed[..packed.len() - 1];
    assert_eq!(header.decode_toc(short, &mut xml, &mut history), Err(Error::Size));
    assert_eq!(
        header.decode_toc(&packed, &mut xml[..3], &mut history),
        Err(Error::Size)
    );
    let no_blocks = Header::read(ARCHIVE, source, Limits { blocks: 0, ..LIMITS }).unwrap();
    assert_eq!(
        no_blocks.decode_toc(&packed, &mut xml, &mut history),
        Err(Error::Deflate(deflate::Error::BlockLimit))
    );

    *packed.last_mut().unwrap() ^= 1;
    assert_eq!(
        header.decode_toc(&packed, &mut xml, &mut history),
        Err(Error::Deflate(deflate::Error::Checksum))
    );

    let mut prefix: [u8; HEADER_BYTES] = ARCHIVE[..HEADER_BYTES].try_into().unwrap();
    prefix[16..24].copy_from_slice(&3742u64.to_be_bytes());
    let one_long = Header::read(&prefix, source, LIMITS).unwrap();
    xml.push(0);
    assert_eq!(
        one_long.decode_toc(&ARCHIVE[header.toc_range()], &mut xml, &mut history),
        Err(Error::Size)
    );
}

#[test]
fn xar_toc_refuses_non_utf8_and_trailing_zlib_bytes() {
    // Node zlib's single-byte frame for 0xFF has a valid Adler-32.
    let packed = [120, 156, 251, 15, 0, 1, 0, 1, 0, 0];
    let mut prefix: [u8; HEADER_BYTES] = ARCHIVE[..HEADER_BYTES].try_into().unwrap();
    prefix[16..24].copy_from_slice(&1u64.to_be_bytes());
    let mut history = vec![0; 32768];
    let mut xml = [0];
    prefix[8..16].copy_from_slice(&9u64.to_be_bytes());
    let header = Header::read(&prefix, 37, LIMITS).unwrap();
    assert_eq!(
        header.decode_toc(&packed[..9], &mut xml, &mut history),
        Err(Error::Utf8)
    );
    prefix[8..16].copy_from_slice(&10u64.to_be_bytes());
    let header = Header::read(&prefix, 38, LIMITS).unwrap();
    assert_eq!(
        header.decode_toc(&packed, &mut xml, &mut history),
        Err(Error::Deflate(deflate::Error::Trailing))
    );
}
