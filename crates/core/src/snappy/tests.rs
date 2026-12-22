extern crate std;

use std::vec;

use super::*;

const WIRE: &[u8] = include_bytes!("../../tests/fixtures/snappy/libsnappy.sz");
const IDENTIFIER: &[u8] = STREAM_IDENTIFIER;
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

#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
#[test]
fn snappy_parallel_matches_the_serial_cursor_at_every_lane_count() {
    let wire = [WIRE, WIRE, WIRE].concat();
    let limits = Limits {
        input_bytes: wire.len(),
        output_bytes: (CHUNK_BYTES + 9) * 3,
        chunks: 18,
    };
    let mut frame = Frame::new(&wire, limits).unwrap();
    let mut scratch = vec![0; CHUNK_BYTES];
    let mut expected = std::vec::Vec::new();
    while let Some(chunk) = frame.next(&mut scratch).unwrap() {
        expected.extend_from_slice(chunk.bytes);
    }
    for workers in 1..=4 {
        let mut actual = vec![0xa5; expected.len() + 1];
        assert_eq!(
            decode_frame_parallel(&wire, &mut actual, limits, workers),
            Ok(expected.len())
        );
        assert_eq!(&actual[..expected.len()], expected);
        assert_eq!(actual[expected.len()], 0xa5);
    }
    assert_eq!(decode_frame_parallel(IDENTIFIER, &mut [], limits, 4), Ok(0));
}

#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
#[test]
fn snappy_parallel_preflights_budgets_and_reports_first_bad_chunk() {
    let limits = Limits::default();
    let mut bytes = WIRE.to_vec();
    bytes[3119] ^= 1;
    bytes[3136] ^= 1;
    let mut output = vec![0xa5; CHUNK_BYTES + 9];
    for (worker_count, limits, failure) in [
        (0, limits, ParallelError::Workers),
        (5, limits, ParallelError::Workers),
        (4, Limits { chunks: 5, ..limits }, ParallelError::Frame(Error::Limit)),
        (
            4,
            Limits {
                output_bytes: CHUNK_BYTES,
                ..limits
            },
            ParallelError::Frame(Error::Limit),
        ),
        (
            4,
            Limits {
                input_bytes: WIRE.len() - 1,
                ..limits
            },
            ParallelError::Frame(Error::Limit),
        ),
    ] {
        assert_eq!(
            decode_frame_parallel(&bytes, &mut output, limits, worker_count),
            Err(failure)
        );
        assert!(output.iter().all(|&value| value == 0xa5));
    }
    assert_eq!(
        decode_frame_parallel(&bytes, &mut output[..CHUNK_BYTES], limits, 4),
        Err(ParallelError::Frame(Error::Capacity))
    );
    assert!(output.iter().all(|&value| value == 0xa5));
    for workers in [1, 2, 4] {
        assert_eq!(
            decode_frame_parallel(&bytes, &mut output, limits, workers),
            Err(ParallelError::Chunk {
                wire: 3115..3132,
                error: Error::Checksum
            })
        );
    }
}

#[test]
fn snappy_checksum_matches_bitwise_oracle_across_lengths_and_alignments() {
    let mut bytes = [0; 128];
    for (index, byte) in bytes.iter_mut().enumerate() {
        *byte = (index as u8).wrapping_mul(137).wrapping_add(91);
    }
    for start in 0..16 {
        for width in 0..=97 {
            let input = &bytes[start..start + width];
            let mut state = u32::MAX;
            for &byte in input {
                state ^= u32::from(byte);
                for _ in 0..8 {
                    state = if state & 1 == 1 {
                        (state >> 1) ^ 0x82f6_3b78
                    } else {
                        state >> 1
                    };
                }
            }
            assert_eq!(masked_crc(input), (!state).rotate_right(15).wrapping_add(0xa282_ead8));
        }
    }
}

#[test]
fn snappy_repeat_copies_match_a_history_oracle_across_tails_and_alignments() {
    for distance in 1..=32 {
        for length in 1..=64 {
            let history_len = distance + 3;
            let decoded = history_len + length;
            let mut wire = [0u8; 40];
            wire[0] = decoded as u8;
            wire[1] = ((history_len - 1) << 2) as u8;
            for (index, byte) in wire[2..2 + history_len].iter_mut().enumerate() {
                *byte = (index as u8).wrapping_mul(137).wrapping_add(91);
            }
            let copy = 2 + history_len;
            wire[copy] = (((length - 1) << 2) | 2) as u8;
            wire[copy + 1] = distance as u8;
            for alignment in 0..16 {
                let mut output = [0xa5; 116];
                let end = alignment + decoded;
                assert_eq!(
                    decode_block(&wire[..copy + 3], &mut output[alignment..end]),
                    Ok(decoded)
                );
                assert_eq!(&output[alignment..alignment + history_len], &wire[2..copy]);
                for index in 0..length {
                    assert_eq!(output[alignment + history_len + index], wire[5 + (index % distance)]);
                }
                assert!(output[..alignment].iter().all(|&byte| byte == 0xa5));
                assert!(output[end..].iter().all(|&byte| byte == 0xa5));
            }
        }
    }
}

#[test]
fn snappy_writer_matches_libsnappy_and_stored_wire() {
    let plain = b"opfs".repeat(CHUNK_BYTES / 4);
    let mut scratch = vec![0; CHUNK_BYTES];
    let mut encoder = Encoder::new(&mut scratch);
    let mut output = vec![0xa5; CHUNK_BYTES + 8];
    assert_eq!(
        write_chunk(&plain, &mut output, Some(&mut encoder)).unwrap(),
        &WIRE[10..3098]
    );
    let stored = write_chunk(b"123456789", &mut output, None).unwrap();
    assert_eq!(stored, STORED);
    assert_eq!(output[CHUNK_BYTES + 7], 0xa5);

    let mut empty = Writer::new(&[], WriteLimits::default()).unwrap();
    assert_eq!(empty.next(&mut output, None), Ok(Some(IDENTIFIER)));
    assert_eq!(empty.next(&mut [], None), Ok(None));
}

#[test]
fn snappy_writer_retries_capacity_and_preserves_rejected_output() {
    let mut output = [0xa5; 17];
    let mut writer = Writer::new(
        b"123456789",
        WriteLimits {
            plain_bytes: 9,
            wire_bytes: 27,
            chunks: 2,
        },
    )
    .unwrap();
    assert_eq!(writer.next(&mut output[..9], None), Err(Error::Capacity));
    assert_eq!(output, [0xa5; 17]);
    assert_eq!(writer.next(&mut output, None), Ok(Some(IDENTIFIER)));
    output.fill(0xa5);
    let mut short_storage = [0; 8];
    let mut short = Encoder::new(&mut short_storage);
    assert_eq!(writer.next(&mut output, Some(&mut short)), Err(Error::Capacity));
    assert_eq!(writer.next(&mut output[..16], None), Err(Error::Capacity));
    assert_eq!(output, [0xa5; 17]);
    assert_eq!(writer.next(&mut output, None), Ok(Some(STORED)));
    assert_eq!(writer.next(&mut [], None), Ok(None));

    for limits in [
        WriteLimits {
            chunks: 1,
            ..WriteLimits::default()
        },
        WriteLimits {
            wire_bytes: 26,
            ..WriteLimits::default()
        },
    ] {
        let mut refused = Writer::new(b"123456789", limits).unwrap();
        assert_eq!(refused.next(&mut output, None), Ok(Some(IDENTIFIER)));
        output.fill(0xa5);
        assert_eq!(refused.next(&mut output, None), Err(Error::Limit));
        assert_eq!(output, [0xa5; 17]);
        assert_eq!(refused.next(&mut output, None), Err(Error::Limit));
    }
    assert!(matches!(
        Writer::new(
            b"12",
            WriteLimits {
                plain_bytes: 1,
                ..WriteLimits::default()
            }
        ),
        Err(Error::Limit)
    ));
    assert_eq!(write_chunk(&[], &mut output, None), Err(Error::Size));
    assert_eq!(
        write_chunk(&vec![0; CHUNK_BYTES + 1], &mut output, None),
        Err(Error::Size)
    );
}

fn snappy_writer_cases() -> std::vec::Vec<(std::string::String, std::vec::Vec<u8>)> {
    fn pattern(size: usize) -> std::vec::Vec<u8> {
        (0..size).map(|index| b'a' + (index % 3) as u8).collect()
    }

    // Match the seed and corpus definitions in tests/fixtures/snappy/cases.ts.
    fn noise(size: usize, mut seed: u32) -> std::vec::Vec<u8> {
        (0..size)
            .map(|_| {
                seed ^= seed << 13;
                seed ^= seed >> 17;
                seed ^= seed << 5;
                seed as u8
            })
            .collect()
    }

    let mut mixed = pattern(CHUNK_BYTES);
    mixed.extend(noise(CHUNK_BYTES, 1029));
    mixed.extend(b"123456789");
    let mut cases = vec![("empty".into(), vec![]), ("mixed".into(), mixed)];
    for size in [7, 8, 11, 64, 65, 67, 68, 127, 128, 255, 256, 65535, 65536, 65537] {
        cases.push((std::format!("repeat-{size}"), pattern(size)));
    }
    for size in [59, 60, 61, 255, 256, 257, 8193] {
        let mut plain = noise(size, 1091);
        plain.resize(size + 2048, 0);
        cases.push((std::format!("prefix-{size}"), plain));
    }
    cases
}

fn snappy_writer_wire(input: &[u8], fast: bool) -> std::vec::Vec<u8> {
    let mut writer = Writer::new(input, WriteLimits::default()).unwrap();
    let mut scratch = vec![0; CHUNK_BYTES];
    let mut encoder = Encoder::new(&mut scratch);
    let mut output = vec![0; CHUNK_BYTES + 8];
    let mut wire = vec![];
    while let Some(packet) = writer.next(&mut output, fast.then_some(&mut encoder)).unwrap() {
        wire.extend_from_slice(packet);
    }
    wire
}

#[test]
fn snappy_writer_preserves_plaintext_across_literal_copy_and_chunk_boundaries() {
    for (name, plain) in snappy_writer_cases() {
        for fast in [false, true] {
            let wire = snappy_writer_wire(&plain, fast);
            let mut frame = Frame::new(&wire, Limits::default()).unwrap();
            let mut scratch = vec![0; CHUNK_BYTES];
            let mut expected = plain.chunks(CHUNK_BYTES);
            while let Some(chunk) = frame.next(&mut scratch).unwrap() {
                assert_eq!(Some(chunk.bytes), expected.next(), "{name}");
            }
            assert_eq!(expected.next(), None, "{name}");
        }
    }
}

#[test]
#[ignore = "external libsnappy and portable writer parity use the emitted packets"]
fn snappy_writer_interop_payloads() {
    use std::fmt::Write as _;
    for (name, plain) in snappy_writer_cases() {
        for (strategy, fast) in [("stored", false), ("fast", true)] {
            let wire = snappy_writer_wire(&plain, fast);
            let mut encoded = std::string::String::with_capacity(wire.len() * 2);
            for byte in wire {
                write!(&mut encoded, "{byte:02x}").unwrap();
            }
            std::println!("SNAPPY_WRITE {name} {strategy} {encoded}");
        }
    }
}

#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
#[test]
fn snappy_parallel_writer_matches_serial_at_every_lane_count() {
    let mut cases = snappy_writer_cases();
    // Exercise unequal lane widths, both packed and stored packets, and a short tail.
    let plain = cases.iter().find(|(name, _)| name == "mixed").unwrap().1.repeat(3);
    cases.push(("unequal-lanes".into(), plain));
    for (name, plain) in cases {
        for strategy in [WriteStrategy::Fast, WriteStrategy::Stored] {
            let expected = snappy_writer_wire(&plain, strategy == WriteStrategy::Fast);
            for workers in 1..=4 {
                let mut out = vec![0xa5; expected.len() + 1];
                let length =
                    encode_frame_parallel(&plain, &mut out, WriteLimits::default(), strategy, workers).unwrap();
                assert_eq!(length, expected.len(), "{name}, {strategy:?}, {workers} lanes");
                assert_eq!(&out[..length], expected, "{name}, {strategy:?}, {workers} lanes");
                assert_eq!(out[length], 0xa5);
            }
        }
    }
}

#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
#[test]
fn snappy_parallel_writer_refuses_budgets_without_publishing_a_prefix() {
    let plain = b"opfs".repeat(3 * CHUNK_BYTES / 4);
    let expected = snappy_writer_wire(&plain, true);
    let mut output = vec![0xa5; expected.len()];
    let strategy = WriteStrategy::Fast;
    let default = WriteLimits::default();

    assert_eq!(
        encode_frame_parallel(&plain, &mut output, default, strategy, 5),
        Err(ParallelWriteError::Workers)
    );
    for limits in [
        WriteLimits {
            plain_bytes: plain.len() - 1,
            ..default
        },
        WriteLimits {
            wire_bytes: expected.len() - 1,
            ..default
        },
        WriteLimits { chunks: 3, ..default },
    ] {
        assert_eq!(
            encode_frame_parallel(&plain, &mut output, limits, strategy, 4),
            Err(ParallelWriteError::Frame(Error::Limit))
        );
    }
    assert_eq!(
        encode_frame_parallel(&plain, &mut output[..expected.len() - 1], default, strategy, 3),
        Err(ParallelWriteError::Frame(Error::Capacity))
    );
    assert!(output.iter().all(|&byte| byte == 0xa5));
    assert_eq!(
        encode_frame_parallel(&plain, &mut output, default, strategy, 4),
        Ok(expected.len())
    );
    assert_eq!(output, expected);
}
