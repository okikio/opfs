extern crate std;

use std::vec;

use super::*;

const WIRE: &[u8] = include_bytes!("../../tests/fixtures/snappy/libsnappy.sz");
const IDENTIFIER: &[u8] = b"\xff\x06\x00\x00sNaPpY";
const STORED: &[u8] = b"\x01\x0d\x00\x00\xe5\xb0\x8a\xc7123456789";

#[test]
fn snappy_frame_reads_libsnappy_chunks_with_exact_work() {
    let limits = Limits {
        input_bytes: WIRE.len(),
        output_bytes: CHUNK_BYTES + 9,
        chunks: 6,
    };
    let mut frame = Frame::new(WIRE, limits).unwrap();
    let mut scratch = vec![0xa5; CHUNK_BYTES];
    let first = frame.next(&mut scratch).unwrap().unwrap();
    assert_eq!(first.wire, 10..3098);
    assert_eq!(first.bytes.len(), CHUNK_BYTES);
    assert!(first.bytes.chunks_exact(4).all(|chunk| chunk == b"opfs"));
    let second = frame.next(&mut scratch).unwrap().unwrap();
    assert_eq!(second.wire, 3115..3132);
    assert_eq!(second.bytes, b"123456789");
    let empty = frame.next(&mut scratch).unwrap().unwrap();
    assert_eq!(empty.wire, 3132..WIRE.len());
    assert!(empty.bytes.is_empty());
    assert_eq!(frame.next(&mut scratch), Ok(None));

    let mut short = Frame::new(WIRE, Limits { chunks: 5, ..limits }).unwrap();
    assert!(short.next(&mut scratch).unwrap().is_some());
    assert!(short.next(&mut scratch).unwrap().is_some());
    assert_eq!(short.next(&mut scratch), Err(Error::Limit));
    let mut short = Frame::new(
        WIRE,
        Limits {
            output_bytes: CHUNK_BYTES - 1,
            ..limits
        },
    )
    .unwrap();
    scratch.fill(0xa5);
    assert_eq!(short.next(&mut scratch), Err(Error::Limit));
    assert!(scratch.iter().all(|&byte| byte == 0xa5));
    assert!(matches!(
        Frame::new(
            WIRE,
            Limits {
                input_bytes: WIRE.len() - 1,
                ..limits
            }
        ),
        Err(Error::Limit)
    ));
}

#[test]
fn snappy_frame_preserves_chunk_integrity_and_retry_position() {
    let mut scratch = vec![0xa5; CHUNK_BYTES];
    let mut frame = Frame::new(WIRE, Limits::default()).unwrap();
    assert_eq!(frame.next(&mut scratch[..CHUNK_BYTES - 1]), Err(Error::Capacity));
    assert!(scratch.iter().all(|&byte| byte == 0xa5));
    assert_eq!(frame.next(&mut scratch).unwrap().unwrap().bytes.len(), CHUNK_BYTES);

    let mut corrupt = WIRE.to_vec();
    corrupt[3119] ^= 1; // CRC of the second chunk.
    let mut frame = Frame::new(&corrupt, Limits::default()).unwrap();
    assert!(frame.next(&mut scratch).unwrap().is_some());
    assert_eq!(frame.next(&mut scratch), Err(Error::Checksum));
    assert_eq!(frame.next(&mut scratch), Err(Error::Checksum));

    let mut frame = Frame::new(&WIRE[..WIRE.len() - 1], Limits::default()).unwrap();
    assert!(frame.next(&mut scratch).unwrap().is_some());
    assert!(frame.next(&mut scratch).unwrap().is_some());
    assert_eq!(frame.next(&mut scratch), Err(Error::Truncated));
}

#[test]
fn snappy_frame_checks_identifiers_and_skips_only_optional_chunks() {
    for (wire, error) in [
        (&[][..], Error::Identifier),
        (STORED, Error::Identifier),
        (&b"\xff\x05\x00\x00sNaPp"[..], Error::Identifier),
        (&b"\xff\x06\x00\x00sNapPy"[..], Error::Identifier),
    ] {
        let mut frame = Frame::new(wire, Limits::default()).unwrap();
        assert_eq!(frame.next(&mut []), Err(error));
    }
    for tag in [2, 127, 128, 254] {
        let wire = [IDENTIFIER, &[tag, 1, 0, 0, 0xff], STORED].concat();
        let mut frame = Frame::new(&wire, Limits::default()).unwrap();
        let mut scratch = [0; 9];
        if tag < 128 {
            assert_eq!(frame.next(&mut scratch), Err(Error::Unsupported));
        } else {
            assert_eq!(frame.next(&mut scratch).unwrap().unwrap().bytes, b"123456789");
        }
    }
}

#[test]
fn snappy_raw_admits_all_copy_widths_and_overlapping_matches() {
    for wire in [
        &[5, 0, b'A', 1, 1][..],
        &[5, 0, b'A', 14, 1, 0],
        &[5, 0, b'A', 15, 1, 0, 0, 0],
    ] {
        let mut output = [0xa5; 6];
        assert_eq!(decode_block(wire, &mut output), Ok(5));
        assert_eq!(&output, b"AAAAA\xa5");
        for at in 0..wire.len() {
            assert!(decode_block(&wire[..at], &mut output).is_err());
        }
    }
    let wire = [&[61, 240, 60][..], &[0x7f; 61]].concat();
    let mut output = [0; 61];
    assert_eq!(decode_block(&wire, &mut output), Ok(61));
    assert_eq!(output, [0x7f; 61]);
    assert_eq!(decode_block(&[1, 1, 0], &mut output), Err(Error::Distance));
    assert_eq!(decode_block(&[0, 0, 4], &mut output), Err(Error::Size));
    assert_eq!(block_size(&[255, 255, 255, 255, 16]), Err(Error::Size));
    assert_eq!(block_size(&[255, 255, 255, 255, 15]), Ok(u32::MAX as usize));
    assert_eq!(decode_block(&wire, &mut output[..60]), Err(Error::Capacity));
}

#[test]
fn snappy_frame_refuses_decoded_lengths_beyond_the_wire_profile() {
    let input = [IDENTIFIER, &[0, 7, 0, 0, 0, 0, 0, 0, 0x81, 0x80, 4]].concat();
    let mut frame = Frame::new(&input, Limits::default()).unwrap();
    assert_eq!(frame.next(&mut []), Err(Error::Size));
    assert_eq!(masked_crc(b"123456789"), 0xc78a_b0e5);
}
