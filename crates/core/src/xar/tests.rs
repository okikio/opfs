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
    use std::{cell::RefCell, format, string::String, vec::Vec};

    const XZ: &[u8] = include_bytes!("../../tests/fixtures/xar/libarchive-xz-sha1.xar");
    const LZMA: &[u8] = include_bytes!("../../tests/fixtures/xar/libarchive-lzma-sha1.xar");
    const BZIP: &[u8] = include_bytes!("../../tests/fixtures/xar/apple-bzip2-sha1.xar");
    const SHA1: &[u8] = include_bytes!("../../tests/fixtures/xar/apple-stored-sha1.xar");
    const SHA512: &[u8] = include_bytes!("../../tests/fixtures/xar/apple-stored-sha512.xar");

    #[test]
    fn xar_range_reads_only_header_toc_digest_then_selected_bytes() {
        for archive in [SHA1, ARCHIVE, SHA512, BZIP, LZMA, XZ] {
            let requests = RefCell::new(Vec::new());
            let mut history = vec![0; 32768];
            let mut index = RangeIndex::open(
                archive.len() as u64,
                |offset, output: &mut [u8]| -> Result<(), ()> {
                    requests.borrow_mut().push((offset, output.len()));
                    let start = offset as usize;
                    output.copy_from_slice(archive.get(start..start + output.len()).ok_or(())?);
                    Ok(())
                },
                &mut history,
                IndexLimits::default(),
            )
            .unwrap();
            let heap = index.heap_offset() as u64;
            let digest = match index.checksum() {
                Checksum::Sha1 => 20,
                Checksum::Sha256 => 32,
                Checksum::Sha512 => 64,
                Checksum::None => unreachable!(),
            };
            assert_eq!(
                &*requests.borrow(),
                &[(0, HEADER_BYTES), (28, (heap - 28) as usize), (heap, digest)]
            );
            let native = Index::open(archive, &mut history, IndexLimits::default()).unwrap();
            assert_eq!(index.entries(), native.entries());
            let hello = native
                .entries()
                .iter()
                .position(|entry| entry.path == "hello.txt")
                .unwrap();
            let data = native.entries()[hello].data.as_ref().unwrap();
            let stored = data.encoding == Encoding::Stored;
            let size = (data.range.end - data.range.start) as usize;
            let member = heap + data.range.start;
            let limits = ReadLimits {
                verify_checksums: false,
                ..ReadLimits::default()
            };
            requests.borrow_mut().clear();
            let mut preview = [0; 7];
            let received = index.read(hello, 9..16, &mut preview, &mut history, limits).unwrap();
            assert_eq!(&preview, b"XAR ora");
            assert_eq!(
                &*requests.borrow(),
                &[if stored { (member + 9, 7) } else { (member, size) }]
            );
            let mut expected = [0; 7];
            assert_eq!(
                received,
                native.read(hello, 9..16, &mut expected, &mut history, limits).unwrap()
            );
            assert_eq!(preview, expected);

            requests.borrow_mut().clear();
            let tight = ReadLimits { packed: 0, ..limits };
            assert_eq!(
                index.read(hello, 9..16, &mut preview, &mut history, tight),
                Err(IndexError::Limit.into())
            );
            assert!(requests.borrow().is_empty());
            index
                .read(hello, 9..16, &mut preview, &mut history, ReadLimits::default())
                .unwrap();
            assert_eq!(&*requests.borrow(), &[(member, size)]);
        }
    }

    #[test]
    fn xar_range_preserves_wide_offsets_and_transport_failure() {
        const OFFSET: u64 = (1u64 << 32) + 123;
        const CHUNK: usize = 64 * 1024;
        const LENGTH: usize = CHUNK + 17;
        let archive = unsigned(&format!(
            "<xar><toc><file id='1'><name>sparse</name><type>file</type><data><offset>{OFFSET}</offset><length>{LENGTH}</length><size>{LENGTH}</size></data></file></toc></xar>"
        ));
        let member = archive.len() as u64 + OFFSET;
        let requests = RefCell::new(Vec::new());
        let mut history = vec![0; 32768];
        let mut index = RangeIndex::open(
            member + LENGTH as u64,
            |offset, output: &mut [u8]| -> Result<(), &'static str> {
                requests.borrow_mut().push((offset, output.len()));
                if offset < archive.len() as u64 {
                    let start = offset as usize;
                    output.copy_from_slice(archive.get(start..start + output.len()).ok_or("metadata range")?);
                } else if offset == member + CHUNK as u64 {
                    return Err("disconnected");
                } else if offset >= member {
                    output.fill(b'A');
                } else {
                    return Err("read a hole");
                }
                Ok(())
            },
            &mut history,
            IndexLimits::default(),
        )
        .unwrap();
        requests.borrow_mut().clear();
        let mut preview = [0; 4];
        index
            .read(0, 8..12, &mut preview, &mut history, ReadLimits::default())
            .unwrap();
        assert_eq!(preview, *b"AAAA");
        assert_eq!(&*requests.borrow(), &[(member + 8, 4)]);

        requests.borrow_mut().clear();
        let mut destination = vec![7; LENGTH];
        assert_eq!(
            index.read(
                0,
                0..LENGTH as u64,
                &mut destination,
                &mut history,
                ReadLimits::default()
            ),
            Err(SourceError::Read("disconnected"))
        );
        assert_eq!(&*requests.borrow(), &[(member, CHUNK), (member + CHUNK as u64, 17)]);
        assert!(destination.iter().all(|&byte| byte == 7));
    }

    #[test]
    fn xar_positional_batch_preflights_aggregate_work_and_preserves_source_errors() {
        let prefix = include_bytes!("../../tests/fixtures/xar/sparse-prefix.xar");
        let member = prefix.len() as u64 + (1u64 << 32) + 123;
        let calls = RefCell::new(Vec::new());
        let mut index = RangeIndex::open(
            member + 65553,
            |offset, output: &mut [u8]| {
                calls.borrow_mut().push((offset, output.len()));
                if offset < prefix.len() as u64 {
                    let start = offset as usize;
                    output.copy_from_slice(&prefix[start..start + output.len()]);
                } else if offset == member + 65536 {
                    return Err("short read");
                } else {
                    assert!(offset >= member);
                    output.fill(b'A');
                }
                Ok(())
            },
            &mut vec![0; 32768],
            IndexLimits::default(),
        )
        .unwrap();
        assert_eq!(&*calls.borrow(), &[(0, 28), (28, prefix.len() - 28)]);
        calls.borrow_mut().clear();

        let preview = Selection {
            entry: 0,
            offset: 8,
            length: 4,
        };
        let whole = Selection {
            entry: 0,
            offset: 0,
            length: 65553,
        };
        let limits = BatchLimits::default();
        assert_eq!(
            index.read_batch(&[preview, preview], BatchLimits { packed: 7, ..limits }),
            Err(BatchSourceError::Batch(BatchError::Limit(1)))
        );
        assert_eq!(
            index.read_batch(&[preview], BatchLimits { workers: 2, ..limits }),
            Err(BatchSourceError::Batch(BatchError::Width))
        );
        assert!(calls.borrow().is_empty());

        assert_eq!(
            index.read_batch(&[preview, whole, preview], limits),
            Err(BatchSourceError::Source {
                request: 1,
                error: "short read"
            })
        );
        assert_eq!(
            &*calls.borrow(),
            &[(member + 8, 4), (member, 65536), (member + 65536, 17)]
        );
        let selection = index.read_batch(&[preview], limits).unwrap();
        assert_eq!(selection[0].bytes, b"AAAA");
        assert_eq!(selection[0].receipt.packed, 4);
    }

    #[test]
    fn xar_hardlink_reads_use_one_original_in_either_toc_order() {
        let mut history = vec![0; 32 * 1024];
        for (archive, alias, width) in [
            (
                &include_bytes!("../../tests/fixtures/xar/apple-hardlink.xar")[..],
                0,
                34,
            ),
            (
                &include_bytes!("../../tests/fixtures/xar/libarchive-hardlink.xar")[..],
                1,
                34,
            ),
            (
                &include_bytes!("../../tests/fixtures/xar/apple-empty-hardlink.xar")[..],
                0,
                0,
            ),
        ] {
            let original = 1 - alias;
            let limits = IndexLimits::default();
            let index = Index::open(archive, &mut history, limits).unwrap();
            assert_eq!(index.entries()[alias].path, "alias");
            assert_eq!(index.entries()[original].path, "original");
            assert!(index.entries()[alias].data.is_none());
            assert_eq!(index.data(alias), index.data(original));
            let mut range_index = RangeIndex::open(
                archive.len() as u64,
                |at, output: &mut [u8]| {
                    let at = at as usize;
                    output.copy_from_slice(&archive[at..at + output.len()]);
                    Ok::<_, core::convert::Infallible>(())
                },
                &mut history,
                limits,
            )
            .unwrap();
            assert_eq!(range_index.data(alias), index.data(original));
            let mut preview = vec![0; width];
            let mut positional = vec![0; width];
            let range = 0..width as u64;
            let receipt = index
                .read(alias, range.clone(), &mut preview, &mut history, ReadLimits::default())
                .unwrap();
            assert_eq!(
                range_index
                    .read(alias, range, &mut positional, &mut history, ReadLimits::default())
                    .unwrap(),
                receipt
            );
            assert_eq!(preview, b"The hardlink body is stored once.\n"[..width]);
            assert_eq!(preview, positional);
            assert_eq!(binding::read(archive, b"alias", 0, width, 0).unwrap().0, preview);
            #[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
            {
                let selections = [alias, original].map(|entry| Selection {
                    entry,
                    offset: 0,
                    length: width,
                });
                let limits = BatchLimits {
                    workers: 2,
                    ..BatchLimits::default()
                };
                let batch = index.read_parallel(&selections, limits).unwrap();
                for selection in batch {
                    assert_eq!(selection.bytes, preview);
                    assert_eq!(selection.receipt, receipt);
                }
            }
            if width != 0 {
                assert_eq!(receipt.archived, ChecksumStatus::Verified);
                assert_eq!(receipt.extracted, ChecksumStatus::Verified);
            }
        }
    }

    #[test]
    fn xar_hardlink_refuses_ambiguous_or_missing_payload_authority() {
        let alias = "<file id='2'><name>alias</name><type link='1'>hardlink</type></file>";
        let mut history = vec![0; 32 * 1024];
        for (link, target) in [
            (alias, ""),
            (alias, "<file id='1'><name>plain</name><type>file</type></file>"),
            (
                alias,
                "<file id='1'><name>cycle</name><type link='2'>hardlink</type></file>",
            ),
            (
                alias,
                "<file id='1'><name>self</name><type link='1'>hardlink</type></file>",
            ),
            (
                "<file id='2'><name>alias</name><type link='1'>hardlink</type><link>./original</link></file>",
                "<file id='1'><name>original</name><type link='original'>hardlink</type></file>",
            ),
            (
                "<file id='2'><name>alias</name><type link='1'>hardlink</type><data/></file>",
                "<file id='1'><name>original</name><type link='original'>hardlink</type></file>",
            ),
        ] {
            let bytes = unsigned(&format!("<xar><toc>{link}{target}</toc></xar>"));
            assert!(matches!(
                Index::open(&bytes, &mut history, IndexLimits::default()),
                Err(IndexError::Xml)
            ));
        }
    }

    #[test]
    fn xar_reads_apple_attribute_bytes_and_keeps_file_body_separate() {
        let bytes = include_bytes!("../../tests/fixtures/xar/apple-zlib-attribute.xar");
        let mut history = vec![0; 32 * 1024];
        let index = Index::open(bytes, &mut history, IndexLimits::default()).unwrap();
        let entry = index.entries().iter().position(|item| item.path == "member").unwrap();
        let attribute = index.entries()[entry]
            .attributes
            .iter()
            .position(|item| item.name == "com.okikio.fixture")
            .unwrap();
        let target = ReadTarget::Attribute { entry, attribute };
        let mut preview = [0; 5];
        let receipt = index
            .read_target(target, 3..8, &mut preview, &mut history, ReadLimits::default())
            .unwrap();
        assert_eq!(&preview, b"OPFS-");
        assert_eq!(receipt.archived, ChecksumStatus::Verified);
        assert_eq!(receipt.extracted, ChecksumStatus::Verified);
        assert_eq!((receipt.packed, receipt.decoded), (20, 12));
        index
            .read(entry, 0..5, &mut preview, &mut history, ReadLimits::default())
            .unwrap();
        assert_eq!(&preview, b"the f");

        let selector = b"member\0com.okikio.fixture";
        assert_eq!(binding::read(bytes, selector, 3, 5, 0), Err(binding::RANGE));
        assert_eq!(binding::read(bytes, selector, 3, 5, 2).unwrap().0, b"OPFS-");
        let mut request = vec![1, 0, 0, 0];
        request.extend_from_slice(&3u64.to_le_bytes());
        request.extend_from_slice(&5u32.to_le_bytes());
        request.extend_from_slice(&(selector.len() as u32).to_le_bytes());
        request.extend_from_slice(selector);
        let packet = binding::batch_at(
            bytes.len() as u64,
            |offset, span| {
                let at = offset as usize;
                span.copy_from_slice(&bytes[at..at + span.len()]);
                Ok::<_, ()>(())
            },
            &request,
            2,
            None,
        )
        .unwrap();
        assert_eq!(&packet[16..], b"OPFS-");
    }

    #[test]
    fn xar_index_verifies_native_toc_and_reads_selected_members() {
        for (archive, checksum, encoding) in [
            (SHA1, Checksum::Sha1, Encoding::Stored),
            (ARCHIVE, Checksum::Sha256, Encoding::Zlib),
            (BZIP, Checksum::Sha1, Encoding::Bzip),
            (LZMA, Checksum::Sha1, Encoding::Lzma),
            (XZ, Checksum::Sha1, Encoding::Xz),
            (SHA512, Checksum::Sha512, Encoding::Stored),
        ] {
            let mut history = vec![0; 32768];
            let index = Index::open(archive, &mut history, IndexLimits::default()).unwrap();
            assert_eq!(index.checksum(), checksum);
            let entries = index.entries();
            assert_eq!(
                entries.iter().map(|entry| entry.path.as_str()).collect::<Vec<_>>(),
                if matches!(encoding, Encoding::Lzma | Encoding::Xz) {
                    ["empty", "hello.txt", "nested", "nested/data.bin"]
                } else {
                    ["empty", "nested", "nested/data.bin", "hello.txt"]
                }
            );
            let nested = entries.iter().position(|entry| entry.path == "nested").unwrap();
            let data = entries
                .iter()
                .position(|entry| entry.path == "nested/data.bin")
                .unwrap();
            let hello = entries.iter().position(|entry| entry.path == "hello.txt").unwrap();
            assert_eq!(entries[nested].kind, "directory");
            assert_eq!(entries[data].data.as_ref().unwrap().encoding, encoding);
            let mut output = [0u8; 768];
            let receipt = index
                .read(data, 0..768, &mut output, &mut history, ReadLimits::default())
                .unwrap();
            assert_eq!(output, core::array::from_fn(|index| (index % 256) as u8));
            assert_eq!(receipt.archived, ChecksumStatus::Verified);
            assert_eq!(receipt.extracted, ChecksumStatus::Verified);
            let mut preview = [0; 7];
            let limits = ReadLimits {
                verify_checksums: false,
                ..ReadLimits::default()
            };
            let receipt = index.read(hello, 9..16, &mut preview, &mut history, limits).unwrap();
            assert_eq!(&preview, b"XAR ora");
            assert_eq!(receipt.archived, ChecksumStatus::Pending);
            assert_eq!(receipt.extracted, ChecksumStatus::Pending);
            assert_eq!(receipt.decoded, if encoding == Encoding::Stored { 7 } else { 20 });
            assert_eq!(
                index.read(nested, 0..0, &mut [], &mut history, limits),
                Err(IndexError::Profile)
            );
            let reversed = core::ops::Range { start: 16, end: 9 };
            assert_eq!(
                index.read(hello, reversed, &mut preview, &mut history, limits),
                Err(IndexError::Extent)
            );
            #[cfg(target_pointer_width = "32")]
            assert_eq!(
                index.read(hello, 0..(u32::MAX as u64 + 1), &mut preview, &mut history, limits),
                Err(IndexError::Extent)
            );
            assert_eq!(index.read(0, 0..0, &mut [], &mut history, limits).unwrap().written, 0);
        }
    }

    #[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
    mod parallel {
        use super::*;
        use crate::xar::{BatchError, BatchLimits, BatchRead, Selection};

        #[test]
        fn xar_parallel_preserves_selection_order_and_serial_receipts() {
            let paths = [
                ("hello.txt", 9, 7),
                ("empty", 0, 0),
                ("nested/data.bin", 250, 64),
                ("hello.txt", 2, 11),
                ("nested/data.bin", 0, 768),
                ("hello.txt", 9, 7),
                ("nested/data.bin", 750, 18),
            ];
            for archive in [SHA1, ARCHIVE, SHA512, BZIP, LZMA, XZ] {
                let mut history = vec![0; 32768];
                let index = Index::open(archive, &mut history, IndexLimits::default()).unwrap();
                let selections = paths.map(|(path, offset, length)| Selection {
                    entry: index.entries().iter().position(|entry| entry.path == path).unwrap(),
                    offset,
                    length,
                });
                let expected: Vec<_> = selections
                    .iter()
                    .map(|selection| {
                        let mut bytes = vec![0; selection.length];
                        let range = selection.offset..selection.offset + selection.length as u64;
                        let receipt = index
                            .read(selection.entry, range, &mut bytes, &mut history, ReadLimits::default())
                            .unwrap();
                        BatchRead { bytes, receipt }
                    })
                    .collect();
                for workers in 1..=4 {
                    let actual = index
                        .read_parallel(
                            &selections,
                            BatchLimits {
                                workers,
                                packed: expected.iter().map(|item| item.receipt.packed).sum(),
                                decoded: expected.iter().map(|item| item.receipt.decoded).sum(),
                                output: expected.iter().map(|item| item.bytes.len()).sum(),
                                ..BatchLimits::default()
                            },
                        )
                        .unwrap();
                    assert_eq!(actual, expected);
                }
            }
        }

        #[test]
        fn xar_parallel_checks_batch_limits_before_reads_and_reports_first_failed_request() {
            let mut history = vec![0; 32768];
            let original = Index::open(SHA1, &mut history, IndexLimits::default()).unwrap();
            let mut archive = SHA1.to_vec();
            for entry in [2, 3] {
                let offset = original.entries()[entry].data.as_ref().unwrap().range.start as usize;
                archive[original.heap_offset() + offset] ^= 1;
            }
            let index = Index::open(&archive, &mut history, IndexLimits::default()).unwrap();
            let empty = Selection {
                entry: 0,
                offset: 0,
                length: 0,
            };
            let first = Selection {
                entry: 3,
                offset: 0,
                length: 5,
            };
            let second = Selection {
                entry: 2,
                offset: 0,
                length: 5,
            };
            let selections = [empty, first, empty, second];

            let limits = BatchLimits {
                workers: 4,
                ..BatchLimits::default()
            };
            assert_eq!(index.read_parallel(&[], limits), Err(BatchError::Width));
            assert_eq!(index.read_parallel(&[empty; 65], limits), Err(BatchError::Width));
            assert_eq!(
                index.read_parallel(&selections, BatchLimits { workers: 5, ..limits }),
                Err(BatchError::Width)
            );
            for limited in [
                BatchLimits { output: 9, ..limits },
                BatchLimits { packed: 20, ..limits },
                BatchLimits { decoded: 20, ..limits },
            ] {
                assert_eq!(index.read_parallel(&selections, limited), Err(BatchError::Limit(3)));
            }
            let invalid = Selection {
                offset: u64::MAX,
                ..second
            };
            assert_eq!(
                index.read_parallel(&[first, invalid], limits),
                Err(BatchError::Read {
                    request: 1,
                    error: IndexError::Extent
                })
            );
            for workers in 1..=4 {
                assert_eq!(
                    index.read_parallel(&selections, BatchLimits { workers, ..limits }),
                    Err(BatchError::Read {
                        request: 1,
                        error: IndexError::Checksum
                    })
                );
            }
        }
    }

    #[test]
    fn xar_xz_verifies_zero_output_and_unselected_blocks_and_the_declared_size() {
        let mut packed = *include_bytes!("../../tests/fixtures/xar/xz-empty-block-crc32.xz");
        let wrap = |packed: &[u8], decoded: usize| {
            let mut archive = unsigned(&format!(
                "<xar><toc><file id='1'><name>f</name><type>file</type><data><offset>0</offset><length>{}</length><size>{decoded}</size><encoding style='application/x-xz'/></data></file></toc></xar>",
                packed.len(),
            ));
            archive.extend_from_slice(packed);
            archive
        };
        let mut history = vec![0; 32768];
        let limits = ReadLimits {
            verify_checksums: false,
            ..ReadLimits::default()
        };
        let original = wrap(&packed, 0);
        let index = Index::open(&original, &mut history, IndexLimits::default()).unwrap();
        assert_eq!(index.read(0, 0..0, &mut [], &mut history, limits).unwrap().written, 0);
        assert_eq!(
            index.read(0, 0..0, &mut [], &mut history, ReadLimits { blocks: 0, ..limits }),
            Err(IndexError::Limit)
        );
        let wrong = wrap(&packed, 1);
        let index = Index::open(&wrong, &mut history, IndexLimits::default()).unwrap();
        let mut output = [7];
        assert_eq!(
            index.read(0, 0..1, &mut output, &mut history, limits),
            Err(IndexError::Frame(Error::Size))
        );
        assert_eq!(output, [7]);
        packed[28] = 1; // The CRC32 field for the zero-output block.
        let corrupt = wrap(&packed, 0);
        let index = Index::open(&corrupt, &mut history, IndexLimits::default()).unwrap();
        assert_eq!(
            index.read(0, 0..0, &mut [], &mut history, limits),
            Err(IndexError::Checksum)
        );

        let mut two = *include_bytes!("../../tests/fixtures/xar/xz-two-block-sha256.xz");
        let original = wrap(&two, 768);
        let index = Index::open(&original, &mut history, IndexLimits::default()).unwrap();
        let mut preview = [7; 5];
        index.read(0, 254..259, &mut preview, &mut history, limits).unwrap();
        assert_eq!(preview, [254, 255, 0, 1, 2]);

        // The second block starts at 308 and ends at 604 with a 32-byte check.
        two[572] ^= 1;
        let corrupt = wrap(&two, 768);
        let index = Index::open(&corrupt, &mut history, IndexLimits::default()).unwrap();
        preview.fill(7);
        assert_eq!(
            index.read(0, 254..259, &mut preview, &mut history, limits),
            Err(IndexError::Checksum)
        );
        assert_eq!(preview, [7; 5]);
    }

    #[test]
    fn xar_lzma_checks_exact_size_dictionary_and_marker_before_publication() {
        use crate::lzma::{AloneError, decode_alone};

        let mut history = vec![0; 32768];
        let index = Index::open(LZMA, &mut history, IndexLimits::default()).unwrap();
        let data = index
            .entries()
            .iter()
            .find(|entry| entry.path == "hello.txt")
            .unwrap()
            .data
            .as_ref()
            .unwrap();
        let base = index.heap_offset();
        let packed = &LZMA[base + data.range.start as usize..base + data.range.end as usize];
        let mut output = [0; 20];
        assert_eq!(decode_alone(packed, &mut output), Ok(()));
        assert_eq!(&output, b"authored XAR oracle\n");

        let mut known = packed.to_vec();
        known[5..13].copy_from_slice(&20u64.to_le_bytes());
        assert_eq!(decode_alone(&known, &mut output), Ok(()));
        assert_eq!(decode_alone(&known, &mut [0; 21]), Err(AloneError::Size));
        assert_eq!(decode_alone(packed, &mut [0; 21]), Err(AloneError::Size));
        assert_eq!(decode_alone(packed, &mut [0; 19]), Err(AloneError::Size));

        let mut trailing = packed.to_vec();
        trailing.push(0);
        assert_eq!(decode_alone(&trailing, &mut output), Err(AloneError::Trailing));
        known[1..5].copy_from_slice(&((8u32 << 20) + 1).to_le_bytes());
        assert_eq!(decode_alone(&known, &mut output), Err(AloneError::Limit));

        let mut damaged = unsigned(&format!(
            "<xar><toc><file id='1'><name>f</name><type>file</type><data><offset>0</offset><length>{}</length><size>20</size><encoding style='application/x-lzma'/></data></file></toc></xar>",
            packed.len() - 1,
        ));
        damaged.extend_from_slice(&packed[..packed.len() - 1]);
        let damaged = Index::open(&damaged, &mut history, IndexLimits::default()).unwrap();
        let mut preview = [7; 7];
        assert!(matches!(
            damaged.read(0, 9..16, &mut preview, &mut history, ReadLimits::default()),
            Err(IndexError::Lzma(AloneError::Kernel(_)))
        ));
        assert_eq!(preview, [7; 7]);
    }

    #[test]
    fn xar_bzip_checks_block_integrity_even_without_member_digests() {
        let mut history = vec![0; 32768];
        let index = Index::open(BZIP, &mut history, IndexLimits::default()).unwrap();
        let member = index.heap_offset() + index.entries()[3].data.as_ref().unwrap().range.start as usize;
        let mut damaged = BZIP.to_vec();
        // BZh header and block marker precede the stored block CRC.
        damaged[member + 10] ^= 1;
        let index = Index::open(&damaged, &mut history, IndexLimits::default()).unwrap();
        let limits = ReadLimits {
            verify_checksums: false,
            ..ReadLimits::default()
        };
        let mut preview = [7; 7];
        assert_eq!(
            index.read(3, 9..16, &mut preview, &mut history, limits),
            Err(IndexError::Checksum)
        );
        assert_eq!(preview, [7; 7]);
        let original = Index::open(BZIP, &mut history, IndexLimits::default()).unwrap();
        assert_eq!(
            original.read(3, 9..16, &mut preview, &mut history, ReadLimits { blocks: 0, ..limits }),
            Err(IndexError::Limit)
        );
        assert_eq!(preview, [7; 7]);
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
