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

#[cfg(feature = "xar")]
mod index {
    use super::*;
    use std::{format, string::String, vec::Vec};

    const SHA1: &[u8] = include_bytes!("../../tests/fixtures/xar/apple-stored-sha1.xar");
    const SHA512: &[u8] = include_bytes!("../../tests/fixtures/xar/apple-stored-sha512.xar");

    #[test]
    fn xar_index_verifies_native_toc_and_reads_selected_members() {
        for (archive, checksum, encoding) in [
            (SHA1, Checksum::Sha1, Encoding::Stored),
            (ARCHIVE, Checksum::Sha256, Encoding::Zlib),
            (SHA512, Checksum::Sha512, Encoding::Stored),
        ] {
            let mut history = vec![0; 32768];
            let index = Index::open(archive, &mut history, IndexLimits::default()).unwrap();
            assert_eq!(index.checksum(), checksum);
            let entries = index.entries();
            assert_eq!(
                entries.iter().map(|entry| entry.path.as_str()).collect::<Vec<_>>(),
                ["empty", "nested", "nested/data.bin", "hello.txt"]
            );
            assert_eq!(entries[1].kind, "directory");
            assert_eq!(entries[2].data.as_ref().unwrap().encoding, encoding);
            let mut output = [0u8; 768];
            let receipt = index
                .read(2, 0..768, &mut output, &mut history, ReadLimits::default())
                .unwrap();
            assert_eq!(output, core::array::from_fn(|index| (index % 256) as u8));
            assert_eq!(receipt.archived, ChecksumStatus::Verified);
            assert_eq!(receipt.extracted, ChecksumStatus::Verified);
            let mut preview = [0; 7];
            let limits = ReadLimits {
                verify_checksums: false,
                ..ReadLimits::default()
            };
            let receipt = index.read(3, 9..16, &mut preview, &mut history, limits).unwrap();
            assert_eq!(&preview, b"XAR ora");
            assert_eq!(receipt.archived, ChecksumStatus::Pending);
            assert_eq!(receipt.extracted, ChecksumStatus::Pending);
            assert_eq!(receipt.decoded, if encoding == Encoding::Stored { 7 } else { 20 });
            assert_eq!(
                index.read(1, 0..0, &mut [], &mut history, limits),
                Err(IndexError::Profile)
            );
            assert_eq!(index.read(0, 0..0, &mut [], &mut history, limits).unwrap().written, 0);
        }
    }

    #[test]
    fn xar_index_separates_toc_and_member_integrity_and_preserves_output_on_error() {
        let mut history = vec![0; 32768];
        let original = Index::open(SHA1, &mut history, IndexLimits::default()).unwrap();
        let heap = original.heap_offset();
        let entry_offset = original.entries()[3].data.as_ref().unwrap().range.start as usize;

        let mut bad_toc = SHA1.to_vec();
        bad_toc[heap] ^= 1;
        assert!(matches!(
            Index::open(&bad_toc, &mut history, IndexLimits::default()),
            Err(IndexError::Checksum)
        ));

        let mut bad_member = SHA1.to_vec();
        bad_member[heap + entry_offset] ^= 1;
        let index = Index::open(&bad_member, &mut history, IndexLimits::default()).unwrap();
        let mut preview = [7; 5];
        assert_eq!(
            index.read(3, 0..5, &mut preview, &mut history, ReadLimits::default()),
            Err(IndexError::Checksum)
        );
        assert_eq!(preview, [7; 5]);
        let too_small = ReadLimits {
            verify: 4,
            ..ReadLimits::default()
        };
        assert_eq!(
            index.read(3, 0..5, &mut preview, &mut history, too_small),
            Err(IndexError::Limit)
        );
        assert_eq!(preview, [7; 5]);
    }

    #[test]
    fn xar_index_enforces_xml_and_archive_boundaries() {
        let mut history = vec![0; 32768];
        let valid = "<xar><toc><file id='1'><name>a&amp;b</name><type>file</type></file></toc></xar>";
        let archive = unsigned(valid);
        let index = Index::open(&archive, &mut history, IndexLimits::default()).unwrap();
        assert_eq!(index.entries()[0].path, "a&b");
        for (xml, error) in [
            ("<!DOCTYPE xar><xar><toc/></xar>", IndexError::Profile),
            ("<xar xmlns='urn:xar'><toc/></xar>", IndexError::Profile),
            (
                "<xar><toc><file id='1'><name>..</name><type>file</type></file></toc></xar>",
                IndexError::Profile,
            ),
            ("<xar><toc/><toc/></xar>", IndexError::Xml),
            (
                "<xar><toc><file id='1'><name><foo/></name><type>file</type></file></toc></xar>",
                IndexError::Xml,
            ),
            (
                "<xar><toc><file id='1'><name>a</name><type>file</type><data><offset>0</offset><length>1</length><size>1</size></data></file></toc></xar>",
                IndexError::Extent,
            ),
        ] {
            assert!(
                matches!(
                    Index::open(&unsigned(xml), &mut history, IndexLimits::default()),
                    Err(actual) if actual == error
                ),
                "{xml}"
            );
        }
        let limited = IndexLimits {
            tags: 2,
            ..IndexLimits::default()
        };
        assert!(matches!(
            Index::open(&archive, &mut history, limited),
            Err(IndexError::Limit)
        ));

        let mut attributes = String::new();
        for index in 0..129 {
            attributes.push_str(&format!(" a{index}='value>='"));
        }
        let wide = unsigned(&format!("<xar{attributes}><toc/></xar>"));
        assert!(matches!(
            Index::open(&wide, &mut history, IndexLimits::default()),
            Err(IndexError::Limit)
        ));
    }

    /// Package XML policy cases without a XAR digest. Native archives supply
    /// the independent interoperability cases above.
    fn unsigned(xml: &str) -> Vec<u8> {
        let length = deflate::stored_size(deflate::Format::Zlib, xml.len()).unwrap();
        let mut bytes = vec![0; HEADER_BYTES + length];
        bytes[..4].copy_from_slice(b"xar!");
        bytes[5] = HEADER_BYTES as u8;
        bytes[7] = 1;
        bytes[8..16].copy_from_slice(&(length as u64).to_be_bytes());
        bytes[16..24].copy_from_slice(&(xml.len() as u64).to_be_bytes());
        let limits = deflate::EncodeLimits {
            input_bytes: xml.len(),
            output_bytes: length,
            blocks: 1,
        };
        deflate::encode_stored(
            deflate::Format::Zlib,
            xml.as_bytes(),
            &mut bytes[HEADER_BYTES..],
            limits,
        )
        .unwrap();
        bytes
    }
}
