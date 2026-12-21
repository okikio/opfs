extern crate std;

use super::{Decoder, Error, Format, FrameDecoder, Limits, Status, decode, decode_gzip_members};
use std::vec;
use std::vec::Vec;

const STORED: &[u8] = include_bytes!("../../tests/fixtures/deflate/stored.raw");
const FIXED: &[u8] = include_bytes!("../../tests/fixtures/deflate/fixed.raw");
const DYNAMIC: &[u8] = include_bytes!("../../tests/fixtures/deflate/dynamic.raw");
const ZLIB: &[u8] = include_bytes!("../../tests/fixtures/deflate/dynamic.zlib");
const GZIP: &[u8] = include_bytes!("../../tests/fixtures/deflate/dynamic.gzip");

fn limits(input_bytes: usize, output_bytes: usize) -> Limits {
    Limits {
        input_bytes,
        output_bytes,
        blocks: 64,
    }
}

fn original(size: usize) -> Vec<u8> {
    (0..size).map(|at| (((at % 7001) * 23) % 251) as u8).collect()
}

/// Keep feeding unconsumed input from the same transport segment until the decoder needs another.
fn segmented(input: &[u8], expected: &[u8], input_quantum: usize, output_quantum: usize) {
    let mut history = vec![0xff; 32768];
    let mut decoder = Decoder::new(&mut history, &[], limits(input.len(), expected.len())).unwrap();
    let mut result = Vec::new();
    let mut buffer = vec![0xaa; output_quantum];
    let mut start = 0;
    let mut edge = input_quantum.min(input.len());
    loop {
        let step = decoder.step(&input[start..edge], &mut buffer).unwrap();
        assert!(step.read <= edge - start && step.written <= buffer.len());
        assert!(buffer[step.written..].iter().all(|&byte| byte == 0xaa));
        result.extend_from_slice(&buffer[..step.written]);
        buffer.fill(0xaa);
        start += step.read;
        match step.status {
            Status::Done => {
                assert_eq!(start, input.len());
                assert_eq!(result, expected);
                break;
            }
            Status::Input => {
                assert_eq!(start, edge);
                assert!(start < input.len(), "truncated valid vector");
                edge = (edge + input_quantum).min(input.len());
            }
            Status::Output => assert_eq!(step.written, buffer.len()),
        }
    }
}

#[test]
fn decodes_independent_blocks_across_source_and_output_windows() {
    for (kind, packed, length) in [(0, STORED, 1001), (1, FIXED, 70113), (2, DYNAMIC, 135001)] {
        assert_eq!((packed[0] >> 1) & 3, kind);
        let expected = original(length);
        for input in [1, 11, 1024, packed.len()] {
            for output in [1, 7, 257, 8192] {
                segmented(packed, &expected, input, output);
            }
        }
    }
}

#[test]
fn verifies_zlib_and_gzip_framing_and_refuses_trailing_bytes() {
    let mut history = vec![0; 32768];
    let expected = original(135001);
    let mut out = vec![0xff; expected.len() + 1];
    for (format, packed) in [(Format::Raw, DYNAMIC), (Format::Zlib, ZLIB), (Format::Gzip, GZIP)] {
        let size = decode(
            format,
            packed,
            &mut out,
            &mut history,
            limits(packed.len(), expected.len()),
        )
        .unwrap();
        assert_eq!(&out[..size], &expected);
        assert_eq!(out[size], 0xff);
        let mut trailing = packed.to_vec();
        trailing.push(0);
        assert!(
            decode(
                format,
                &trailing,
                &mut out,
                &mut history,
                limits(trailing.len(), expected.len())
            )
            .is_err()
        );
        if format != Format::Raw {
            let mut corrupt = packed.to_vec();
            let last = corrupt.len() - 1;
            corrupt[last] ^= 1;
            assert_eq!(
                decode(
                    format,
                    &corrupt,
                    &mut out,
                    &mut history,
                    limits(corrupt.len(), expected.len())
                ),
                Err(Error::Checksum)
            );
        }
    }
    let mut corrupt = GZIP.to_vec();
    corrupt[12] ^= 1;
    assert_eq!(
        decode(
            Format::Gzip,
            &corrupt,
            &mut out,
            &mut history,
            limits(corrupt.len(), expected.len())
        ),
        Err(Error::Checksum)
    );
    let mut concatenated = GZIP.to_vec();
    concatenated.extend_from_slice(GZIP);
    assert_eq!(
        decode(
            Format::Gzip,
            &concatenated,
            &mut out,
            &mut history,
            limits(concatenated.len(), expected.len())
        ),
        Err(Error::Trailing)
    );
}

#[test]
fn enforces_terminal_block_and_budget_even_with_exact_plaintext() {
    let mut history = vec![0; 32768];
    let mut out = [0; 1];
    let complete = [0x73, 0x04, 0];
    for cut in 0..complete.len() {
        assert_eq!(
            decode(Format::Raw, &complete[..cut], &mut out, &mut history, limits(3, 1)),
            Err(Error::Truncated)
        );
    }
    assert_eq!(
        decode(Format::Raw, &[0x73, 0x04, 0, 0], &mut out, &mut history, limits(4, 1)),
        Err(Error::Trailing)
    );
    let mut decoder = Decoder::new(&mut history, &[], limits(2, 1)).unwrap();
    assert_eq!(decoder.step(&complete, &mut out), Err(Error::InputLimit));
    assert_eq!(decoder.step(&[], &mut out), Err(Error::Failed));
    let blocks = [0, 0, 0, 255, 255, 1, 1, 0, 254, 255, 65];
    let budget = Limits {
        blocks: 1,
        ..limits(blocks.len(), 1)
    };
    assert_eq!(
        decode(Format::Raw, &blocks, &mut out, &mut history, budget),
        Err(Error::BlockLimit)
    );
    assert_eq!(
        decode(Format::Raw, &complete, &mut [], &mut history, limits(3, 0)),
        Err(Error::OutputLimit)
    );
    assert_eq!(
        decode(Format::Raw, &[0x07], &mut out, &mut history, limits(1, 1)),
        Err(Error::Block)
    );
}

#[test]
fn keeps_following_input_and_enforces_dictionary_bounds() {
    let mut history = vec![0; 32768];
    // Node zlib independently encoded "hi" with a 512-byte window and with a preset dictionary.
    let narrow = [24, 149, 203, 200, 4, 0, 1, 59, 0, 210];
    let dictionary = [120, 187, 1, 59, 0, 210, 203, 200, 4, 0, 1, 59, 0, 210];
    let mut out = [0; 2];
    assert_eq!(
        decode(Format::Zlib, &narrow, &mut out, &mut history[..512], limits(10, 2)),
        Ok(2)
    );
    assert_eq!(out, *b"hi");
    assert_eq!(
        decode(Format::Zlib, &dictionary, &mut out, &mut history, limits(14, 2)),
        Err(Error::Dictionary)
    );

    let mut decoder = Decoder::new(&mut history, &[], limits(4, 1)).unwrap();
    let step = decoder.step(&[0x73, 0x04, 0, 91], &mut out).unwrap();
    assert_eq!(
        step,
        super::Step {
            read: 3,
            written: 1,
            status: Status::Done
        }
    );
    assert_eq!(out[0], b'A');

    // Independently verified raw match at distance 32768, followed by an end code.
    let packed = [0x03, 0xde, 0xff, 0x0f, 0x00];
    let mut dictionary = vec![0; 32768];
    dictionary[..3].copy_from_slice(&[12, 34, 56]);
    let mut out = [0; 3];
    let mut decoder = Decoder::new(&mut history, &dictionary, limits(packed.len(), 3)).unwrap();
    assert_eq!(decoder.step(&packed, &mut out).unwrap().status, Status::Done);
    assert_eq!(out, [12, 34, 56]);
    let mut decoder = Decoder::new(&mut history, &dictionary[1..], limits(packed.len(), 3)).unwrap();
    assert_eq!(decoder.step(&packed, &mut out), Err(Error::Distance));
}

#[test]
fn streams_framed_members_through_split_headers_and_trailers() {
    let expected = original(135001);
    for (format, fixture) in [(Format::Raw, DYNAMIC), (Format::Zlib, ZLIB), (Format::Gzip, GZIP)] {
        for span in [1, 13, fixture.len()] {
            for space in [1, 253, 8192] {
                let mut window = vec![0; 32768];
                let mut decoder =
                    super::FrameDecoder::new(format, window.as_mut_slice(), limits(fixture.len(), expected.len()))
                        .unwrap();
                let mut output = vec![0; space];
                let mut decoded = Vec::new();
                let mut at = 0;
                let mut edge = span.min(fixture.len());
                loop {
                    let step = decoder.step(&fixture[at..edge], &mut output, false).unwrap();
                    at += step.read;
                    decoded.extend_from_slice(&output[..step.written]);
                    match step.status {
                        Status::Input if at == fixture.len() => break,
                        Status::Input => {
                            assert_eq!(at, edge);
                            edge = (edge + span).min(fixture.len());
                        }
                        Status::Output => assert_eq!(step.written, space),
                        Status::Done => panic!("the producer has not confirmed EOF"),
                    }
                }
                assert_eq!(decoded, expected);
                let end = decoder.step(&[], &mut [], true).unwrap();
                assert_eq!(
                    end,
                    super::Step {
                        read: 0,
                        written: 0,
                        status: Status::Done
                    }
                );
            }
        }
    }
}

// Python gzip.compress with mtime=0 produced these members for empty input and b"tail\0\xff".
const GZIP_EMPTY: &[u8] = &[31, 139, 8, 0, 0, 0, 0, 0, 2, 255, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0];
const GZIP_TAIL: &[u8] = &[
    31, 139, 8, 0, 0, 0, 0, 0, 2, 255, 43, 73, 204, 204, 97, 248, 15, 0, 201, 213, 194, 175, 6, 0, 0, 0,
];

#[test]
fn gzip_members_preserve_order_and_carry_only_framing_across_spans() {
    let mut window = vec![0xff; 32768];
    let packed = [GZIP, GZIP_EMPTY, GZIP_TAIL, GZIP_EMPTY].concat();
    let mut expected = original(135001);
    expected.extend_from_slice(b"tail\0\xff");
    let mut output = vec![0xff; expected.len() + 3];
    assert_eq!(
        decode_gzip_members(&packed, &mut output, &mut window, limits(packed.len(), expected.len())),
        Ok(expected.len())
    );
    assert_eq!(&output[..expected.len()], &expected);
    assert_eq!(&output[expected.len()..], &[0xff; 3]);

    // Enumerate every two-span partition, including an empty first or last span and an empty member.
    let short = [GZIP_TAIL, GZIP_EMPTY, GZIP_TAIL].concat();
    for split in 0..=short.len() {
        for capacity in [1, 6, 12] {
            let mut decoder = FrameDecoder::new_gzip_members(&mut window, limits(short.len(), 12)).unwrap();
            let mut found = Vec::new();
            for (span, final_input) in [(&short[..split], false), (&short[split..], true)] {
                let mut remaining = span;
                loop {
                    let step = decoder.step(remaining, &mut output[..capacity], final_input).unwrap();
                    found.extend_from_slice(&output[..step.written]);
                    remaining = &remaining[step.read..];
                    if step.status != Status::Output {
                        assert!(remaining.is_empty());
                        assert_eq!(step.status, if final_input { Status::Done } else { Status::Input });
                        break;
                    }
                    assert_eq!(step.written, capacity);
                }
            }
            assert_eq!(found, b"tail\0\xfftail\0\xff");
        }
    }
}

#[test]
fn gzip_members_preserve_aggregate_limits_and_isolate_member_history() {
    let mut window = vec![0xff; 32768];
    let mut output = [0xff; 256];
    let packed = [GZIP_TAIL, GZIP_EMPTY, GZIP_TAIL].concat();
    let budget = Limits {
        input_bytes: packed.len(),
        output_bytes: 12,
        blocks: 3,
    };
    for (budget, error) in [
        (
            Limits {
                input_bytes: packed.len() - 1,
                ..budget
            },
            Error::InputLimit,
        ),
        (
            Limits {
                output_bytes: 11,
                ..budget
            },
            Error::OutputLimit,
        ),
        (Limits { blocks: 2, ..budget }, Error::BlockLimit),
    ] {
        assert_eq!(
            decode_gzip_members(&packed, &mut output, &mut window, budget),
            Err(error)
        );
    }
    let mut decoder = FrameDecoder::new_gzip_members(&mut window, budget).unwrap();
    assert_eq!(
        decoder.step(GZIP_TAIL, &mut output, false).unwrap().status,
        Status::Input
    );
    assert_eq!(
        decoder.step(GZIP_EMPTY, &mut output, false).unwrap().status,
        Status::Input
    );
    assert_eq!(decoder.step(GZIP_TAIL, &mut output, true).unwrap().status, Status::Done);

    let mut corrupt = packed.clone();
    let checksum = corrupt.len() - 8;
    corrupt[checksum] ^= 1;
    let garbage = [GZIP_TAIL, &[0; 10], GZIP_TAIL].concat();
    for (bytes, error) in [
        (&[][..], Error::Truncated),
        (&packed[..packed.len() - 1], Error::Truncated),
        (&corrupt, Error::Checksum),
        (&garbage, Error::Header),
    ] {
        let mut decoder = FrameDecoder::new_gzip_members(&mut window, limits(bytes.len(), output.len())).unwrap();
        assert_eq!(decoder.step(bytes, &mut output, true), Err(error));
        assert_eq!(decoder.step(&[], &mut output, true), Err(Error::Failed));
    }

    // Python zlib emitted the second raw block using "abcd" repeated 64 times as a preset dictionary.
    let abcd = [
        31, 139, 8, 0, 0, 0, 0, 0, 2, 255, 75, 76, 74, 78, 73, 28, 193, 24, 0, 162, 36, 98, 250, 0, 1, 0, 0,
    ];
    let dependent = [&abcd[..], &abcd[..10], &[0x1b, 0xe9, 0x18, 0x00], &abcd[19..]].concat();
    assert_eq!(
        decode_gzip_members(&dependent, &mut output, &mut window, limits(dependent.len(), 512)),
        Err(Error::Distance)
    );
}

#[test]
fn zlib_dictionary_checks_full_identifier_and_seeds_the_declared_window() {
    let dictionary = (0..40003).map(|at| ((at * 73) ^ (at >> 6)) as u8).collect::<Vec<_>>();
    let mut history = vec![0xff; 32768];
    let mut incorrect = dictionary.clone();
    // This byte lies outside either retained window but still changes the full identifier.
    incorrect[0] ^= 1;
    for row in include_str!("../../tests/fixtures/deflate/zlib-dictionary.tsv").lines() {
        let (length, hex) = row.split_once('\t').unwrap();
        let length: usize = length.parse().unwrap();
        let wire = (0..hex.len())
            .step_by(2)
            .map(|at| u8::from_str_radix(&hex[at..at + 2], 16).unwrap())
            .collect::<Vec<_>>();
        let mut expect = dictionary[dictionary.len() - length..].repeat(4);
        expect.extend_from_slice(b"\0tail\xff");
        let budget = limits(wire.len(), expect.len());
        let mut result = vec![0xff; expect.len() + 1];
        assert_eq!(
            super::decode_zlib_with_dictionary(&wire, &mut result, &mut history, &dictionary, budget),
            Ok(expect.len())
        );
        assert_eq!(&result[..expect.len()], &expect);
        assert_eq!(result[expect.len()], 0xff);
        assert_eq!(
            decode(Format::Zlib, &wire, &mut result, &mut history, budget),
            Err(Error::Dictionary)
        );
        assert_eq!(
            super::decode_zlib_with_dictionary(&wire, &mut result, &mut history, &incorrect, budget),
            Err(Error::Checksum)
        );
        for cut in 2..6 {
            assert_eq!(
                super::decode_zlib_with_dictionary(&wire[..cut], &mut result, &mut history, &dictionary, budget),
                Err(Error::Truncated)
            );
        }
        for split in 0..=wire.len() {
            let mut decoder = FrameDecoder::new_zlib_with_dictionary(&mut history, &dictionary, budget).unwrap();
            let mut bytes = Vec::new();
            for (mut remaining, end) in [(&wire[..split], false), (&wire[split..], true)] {
                loop {
                    let step = decoder.step(remaining, &mut result[..19], end).unwrap();
                    remaining = &remaining[step.read..];
                    bytes.extend_from_slice(&result[..step.written]);
                    if step.status != Status::Output {
                        assert!(remaining.is_empty());
                        assert_eq!(step.status, if end { Status::Done } else { Status::Input });
                        break;
                    }
                }
            }
            assert_eq!(bytes, expect);
        }
    }
    // The same opt-in decoder accepts regular zlib without seeding history.
    let expected = original(135001);
    let mut result = vec![0; expected.len()];
    assert_eq!(
        super::decode_zlib_with_dictionary(
            ZLIB,
            &mut result,
            &mut history,
            &dictionary,
            limits(ZLIB.len(), expected.len())
        ),
        Ok(expected.len())
    );
    assert_eq!(result, expected);
}

#[test]
fn zlib_dictionary_writer_matches_reference_wire_across_block_boundaries() {
    use super::{EncodeError, EncodeLimits, FIXED_MATCH_SLOTS, FixedEncoder, ZLIB_DICTIONARY_SCRATCH_BYTES};
    let dictionary = (0..40003).map(|at| ((at * 73) ^ (at >> 6)) as u8).collect::<Vec<_>>();
    let mut scratch = vec![0; ZLIB_DICTIONARY_SCRATCH_BYTES];
    let mut positions = vec![0; FIXED_MATCH_SLOTS];
    for row in include_str!("../../tests/fixtures/deflate/zlib-dictionary-write.tsv").lines() {
        let (length, hex) = row.split_once('\t').unwrap();
        let length: usize = length.parse().unwrap();
        let wire = (0..hex.len())
            .step_by(2)
            .map(|at| u8::from_str_radix(&hex[at..at + 2], 16).unwrap())
            .collect::<Vec<_>>();
        let plain = (0..length)
            .map(|at| dictionary[dictionary.len() - 900 + at % 900])
            .collect::<Vec<_>>();
        let budget = EncodeLimits {
            input_bytes: length,
            output_bytes: wire.len(),
            blocks: 3,
        };
        for width in [1, 503, 16384] {
            let mut encoder =
                FixedEncoder::new_zlib_with_dictionary(&mut scratch, &mut positions, &dictionary, budget).unwrap();
            let mut result = Vec::new();
            let mut consumed = 0;
            let mut edge = width.min(length);
            let mut span = [0xff; 9];
            loop {
                let step = encoder.step(&plain[consumed..edge], &mut span, edge == length).unwrap();
                consumed += step.read;
                result.extend_from_slice(&span[..step.written]);
                match step.status {
                    Status::Input => {
                        assert_eq!(consumed, edge);
                        edge = (edge + width).min(length);
                    }
                    Status::Output => assert_eq!(step.written, span.len()),
                    Status::Done => break,
                }
            }
            assert_eq!(consumed, length);
            assert_eq!(result, wire);
        }
        let tight = EncodeLimits {
            output_bytes: wire.len() - 1,
            ..budget
        };
        match FixedEncoder::new_zlib_with_dictionary(&mut scratch, &mut positions, &dictionary, tight) {
            Ok(mut encoder) => assert_eq!(
                encoder.step(&plain, &mut vec![0; wire.len()], true),
                Err(EncodeError::OutputLimit)
            ),
            Err(error) => assert_eq!(error, EncodeError::OutputLimit),
        }
    }
}

#[cfg(feature = "alloc")]
#[test]
fn zlib_dictionary_batch_matches_the_independently_decoded_writer_fixture() {
    use super::binding::{BUDGET, FIXED_BATCH_CAPACITY, RANGE, prepare_fixed_dictionary_batch};
    let dictionary = (0..40003).map(|at| ((at * 73) ^ (at >> 6)) as u8).collect::<Vec<_>>();
    let plaintext = &dictionary[dictionary.len() - 900..];
    let suffix = &dictionary[dictionary.len() - 32768..];
    let reference = include_str!("../../tests/fixtures/deflate/zlib-dictionary-write.tsv")
        .lines()
        .find_map(|row| row.strip_prefix("900\t"))
        .unwrap();
    let wire = (0..reference.len())
        .step_by(2)
        .map(|at| u8::from_str_radix(&reference[at..at + 2], 16).unwrap())
        .collect::<Vec<_>>();
    let mut buffer = vec![0xa5; FIXED_BATCH_CAPACITY];
    assert_eq!(
        prepare_fixed_dictionary_batch(plaintext, 1, suffix, &mut buffer),
        Err(RANGE)
    );
    assert_eq!(
        prepare_fixed_dictionary_batch(plaintext, 3, &dictionary, &mut buffer),
        Err(RANGE)
    );
    assert_eq!(
        prepare_fixed_dictionary_batch(plaintext, 3, suffix, &mut buffer[..4]),
        Err(BUDGET)
    );
    assert!(buffer.iter().all(|&byte| byte == 0xa5));
    let length = prepare_fixed_dictionary_batch(plaintext, 3, suffix, &mut buffer).unwrap();
    let whole = usize::from(u16::from_le_bytes([buffer[0], buffer[1]]));
    assert_eq!(length, whole + 4);
    let mut assembled = buffer[4..length].to_vec();
    if buffer[2] != 0 {
        assembled.push(buffer[3]);
    }
    assert_eq!(&assembled, &wire[6..wire.len() - 4]);
    assert!(buffer[length..].iter().all(|&byte| byte == 0xa5));
}

#[test]
fn keeps_eof_and_footer_failures_terminal_in_a_framed_stream() {
    let mut output = vec![0; 135001];
    let mut history = vec![0; 32768];
    for (format, bytes) in [(Format::Zlib, ZLIB), (Format::Gzip, GZIP)] {
        let mut decoder =
            super::FrameDecoder::new(format, history.as_mut_slice(), limits(bytes.len() + 1, 135001)).unwrap();
        assert_eq!(decoder.step(bytes, &mut output, false).unwrap().status, Status::Input);
        assert_eq!(decoder.step(&[0], &mut [], true), Err(Error::Trailing));
        assert_eq!(decoder.step(&[], &mut [], true), Err(Error::Failed));
        let mut decoder =
            super::FrameDecoder::new(format, history.as_mut_slice(), limits(bytes.len(), 135001)).unwrap();
        assert_eq!(
            decoder
                .step(&bytes[..bytes.len() - 1], &mut output, false)
                .unwrap()
                .status,
            Status::Input
        );
        assert_eq!(decoder.step(&[], &mut [], true), Err(Error::Truncated));
    }
}

#[test]
fn an_eof_span_cannot_be_reopened_after_output_backpressure() {
    let packed = [0x73, 4, 0];
    let mut history = vec![0; 32768];
    let mut decoder = super::FrameDecoder::new(Format::Raw, history.as_mut_slice(), limits(4, 1)).unwrap();
    let initial = decoder.step(&packed, &mut [], true).unwrap();
    assert_eq!(initial.status, Status::Output);
    let mut tail = packed[initial.read..].to_vec();
    tail.push(0);
    assert_eq!(decoder.step(&tail, &mut [0], true), Err(Error::Trailing));
}

#[test]
fn match_copy_matches_bytewise_history() {
    // Cover source and destination wrap, overlapping periods, and resumed matches.
    for capacity in [256, 32768] {
        let initial: Vec<u8> = (0..capacity).map(|i| ((i * 73) ^ (i >> 3)) as u8).collect();
        let mut window = initial.clone();
        let mut expected_window = initial.clone();

        for head in [0, 1, 15, 16, capacity - 17, capacity - 1] {
            for distance in (1..=35).chain([63, 64, 65, capacity - 1, capacity]) {
                for length in [1, 15, 16, 17, 31, 32, 33, 63, 64, 65, 257, 258] {
                    expected_window.copy_from_slice(&initial);
                    window.copy_from_slice(&initial);
                    let mut decoder = super::Raw::new(&mut window, &[], limits(0, length)).unwrap();
                    decoder.head = head;
                    decoder.available = distance;

                    let mut expected = [0; 258];
                    let mut expected_head = head;
                    for byte in &mut expected[..length] {
                        *byte = expected_window[expected_head.wrapping_sub(distance) % capacity];
                        expected_window[expected_head] = *byte;
                        expected_head = (expected_head + 1) % capacity;
                    }

                    for quantum in [length, 17] {
                        window.copy_from_slice(&initial);
                        decoder.head = head;
                        decoder.available = distance;
                        decoder.output = 0;
                        let mut output = [0; 258];
                        for chunk in output[..length].chunks_mut(quantum) {
                            decoder.copy_match(&mut window, distance, chunk);
                        }
                        assert_eq!(&output[..length], &expected[..length]);
                        assert_eq!(window, expected_window);
                        assert_eq!(decoder.head, expected_head);
                        assert_eq!(decoder.available, (distance + length).min(capacity));
                        assert_eq!(decoder.output, length);
                    }
                }
            }
        }
    }
}

mod writer {
    use super::*;
    use crate::deflate::{
        EncodeError, EncodeLimits, FIXED_MATCH_SLOTS, FIXED_SCRATCH_BYTES, FixedEncoder, STORED_SCRATCH_BYTES, Step,
        StoredEncoder, encode_fixed, encode_stored, stored_size,
    };
    use sha2::{Digest, Sha256};
    use std::format;

    fn write(format: Format, plain: &[u8], in_size: usize, out_size: usize) -> Vec<u8> {
        let size = stored_size(format, plain.len()).unwrap();
        let limits = EncodeLimits {
            input_bytes: plain.len(),
            output_bytes: size,
            blocks: plain.len() / 16384 + 1,
        };
        let mut scratch = vec![0xff; STORED_SCRATCH_BYTES];
        let mut encoder = StoredEncoder::new(format, &mut scratch, limits).unwrap();
        streamed(plain, in_size, out_size, |input, output, final_input| {
            encoder.step(input, output, final_input).unwrap()
        })
    }

    fn streamed(
        plain: &[u8],
        in_size: usize,
        out_size: usize,
        mut advance: impl FnMut(&[u8], &mut [u8], bool) -> Step,
    ) -> Vec<u8> {
        let mut result = Vec::new();
        let mut buffer = vec![0xac; out_size];
        let mut read = 0;
        let mut end = in_size.min(plain.len());
        let start = advance(&plain[..end], &mut [], end == plain.len());
        assert_eq!(start.written, 0);
        read += start.read;
        assert_ne!(start.status, Status::Done);
        if start.status == Status::Input {
            end = (end + in_size).min(plain.len());
        }
        loop {
            let step = advance(&plain[read..end], &mut buffer, end == plain.len());
            assert!(step.read <= end - read && step.written <= buffer.len());
            assert!(buffer[step.written..].iter().all(|&byte| byte == 0xac));
            read += step.read;
            result.extend_from_slice(&buffer[..step.written]);
            buffer.fill(0xac);
            match step.status {
                Status::Output => assert_eq!(step.written, out_size),
                Status::Input => {
                    assert_eq!(read, end);
                    assert!(end < plain.len());
                    end = (end + in_size).min(plain.len());
                }
                Status::Done => {
                    assert_eq!(read, plain.len());
                    return result;
                }
            }
        }
    }

    #[test]
    fn stored_writer_matches_independent_wire_bytes_across_spans() {
        for line in include_str!("../../tests/fixtures/deflate/write.tsv").lines() {
            let mut fields = line.split('\t');
            let format = match fields.next().unwrap() {
                "raw" => Format::Raw,
                "zlib" => Format::Zlib,
                "gzip" => Format::Gzip,
                _ => panic!("unknown writer fixture"),
            };
            let length = fields.next().unwrap().parse().unwrap();
            let digest = fields.next().unwrap();
            let plain: Vec<u8> = (0..length).map(|at| ((at * 73 + at / 17) % 251) as u8).collect();
            let size = stored_size(format, length).unwrap();
            let mut buffered = vec![0xac; size + 2];
            let budgets = EncodeLimits {
                input_bytes: length,
                output_bytes: size,
                blocks: length / 16384 + 1,
            };
            assert_eq!(
                encode_stored(format, &plain, &mut buffered[..size - 1], budgets),
                Err(EncodeError::OutputLimit)
            );
            assert!(buffered.iter().all(|&byte| byte == 0xac));
            assert_eq!(encode_stored(format, &plain, &mut buffered, budgets), Ok(size));
            assert_eq!(buffered[size..], [0xac; 2]);
            for (input, output) in [(length + 1, 1), (17, 251), (4093, 65536), (1, 8)] {
                let packed = write(format, &plain, input, output);
                assert_eq!(packed, buffered[..size]);
                assert_eq!(format!("{:x}", Sha256::digest(&packed)), digest, "{format:?}: {length}");
                let mut decoded = vec![0; length];
                let mut history = vec![0; 32768];
                assert_eq!(
                    decode(
                        format,
                        &packed,
                        &mut decoded,
                        &mut history,
                        limits(packed.len(), length)
                    ),
                    Ok(length)
                );
                assert_eq!(decoded, plain);
            }
        }
    }

    fn profile(kind: &str, length: usize) -> Vec<u8> {
        let mut seed = 0x1357_9bdfu32;
        let mut random_byte = || {
            seed ^= seed << 13;
            seed ^= seed >> 17;
            seed ^= seed << 5;
            seed as u8
        };
        match kind {
            "periodic" => (0..length).map(|i| ((i * 31 + 17) % 251) as u8).collect(),
            "mixed" => (0..length)
                .map(|i| match i {
                    0..16384 => 0,
                    16384..32768 => random_byte(),
                    _ => (i % 7) as u8,
                })
                .collect(),
            "long" => {
                let pattern: Vec<_> = (0..8193).map(|_| random_byte()).collect();
                (0..length).map(|i| pattern[i % pattern.len()]).collect()
            }
            _ => panic!("unknown fixed writer payload"),
        }
    }

    #[test]
    fn fixed_writer_matches_typescript_wires_checked_by_zlib() {
        let mut scratch = vec![0xa5; FIXED_SCRATCH_BYTES];
        let mut positions = vec![0x5555; FIXED_MATCH_SLOTS];
        for line in include_str!("../../tests/fixtures/deflate/fixed-write.tsv").lines() {
            let mut fields = line.split_whitespace();
            let format = match fields.next().unwrap() {
                "raw" => Format::Raw,
                "zlib" => Format::Zlib,
                "gzip" => Format::Gzip,
                _ => panic!("unknown fixed writer wrapper"),
            };
            let kind = fields.next().unwrap();
            let length = fields.next().unwrap().parse().unwrap();
            let size = fields.next().unwrap().parse().unwrap();
            let digest = fields.next().unwrap();
            let plain = profile(kind, length);
            assert!(size <= stored_size(format, length).unwrap());
            let budgets = EncodeLimits {
                input_bytes: length,
                output_bytes: size,
                blocks: length / 16384 + 1,
            };
            let mut buffered = vec![0xac; size + 8];
            assert_eq!(
                encode_fixed(format, &plain, &mut buffered, &mut scratch, &mut positions, budgets),
                Ok(size),
                "{format:?} {kind} {length}",
            );
            assert_eq!(
                format!("{:x}", Sha256::digest(&buffered[..size])),
                digest,
                "{format:?} {kind} {length}"
            );
            assert_eq!(buffered[size..], [0xac; 8]);

            for (input, output) in [(length + 1, 1), (17, 251), (4093, 65536)] {
                let mut encoder = FixedEncoder::new(format, &mut scratch, &mut positions, budgets).unwrap();
                let packed = streamed(&plain, input, output, |input, output, final_input| {
                    encoder.step(input, output, final_input).unwrap()
                });
                assert_eq!(packed, buffered[..size]);
            }
            let mut decoded = vec![0; length];
            let mut history = vec![0; 32768];
            assert_eq!(
                decode(
                    format,
                    &buffered[..size],
                    &mut decoded,
                    &mut history,
                    limits(size, length)
                ),
                Ok(length)
            );
            assert_eq!(decoded, plain);
        }
    }

    #[test]
    fn fixed_writer_uses_the_actual_encoded_budget_and_preserves_final_input() {
        let mut scratch = vec![0; FIXED_SCRATCH_BYTES];
        let mut positions = vec![0; FIXED_MATCH_SLOTS];
        let plain = vec![0; 16384 * 2];
        let mut output = vec![0; 400];
        let limits = EncodeLimits {
            input_bytes: plain.len(),
            output_bytes: output.len(),
            blocks: 3,
        };

        assert!(matches!(
            FixedEncoder::new(
                Format::Gzip,
                &mut scratch[..STORED_SCRATCH_BYTES],
                &mut positions,
                limits
            ),
            Err(EncodeError::Scratch)
        ));
        assert!(matches!(
            FixedEncoder::new(Format::Gzip, &mut scratch, &mut positions[..1], limits),
            Err(EncodeError::Scratch)
        ));
        let used = encode_fixed(Format::Gzip, &plain, &mut output, &mut scratch, &mut positions, limits).unwrap();
        assert!(used < 400 && used < stored_size(Format::Gzip, plain.len()).unwrap());
        let mut too_short = FixedEncoder::new(
            Format::Gzip,
            &mut scratch,
            &mut positions,
            EncodeLimits {
                output_bytes: used - 1,
                ..limits
            },
        )
        .unwrap();
        assert_eq!(too_short.step(&plain, &mut output, true), Err(EncodeError::OutputLimit));
        assert_eq!(too_short.step(&[], &mut output, true), Err(EncodeError::Failed));

        let mut encoder = FixedEncoder::new(Format::Gzip, &mut scratch, &mut positions, limits).unwrap();
        let first = encoder.step(&plain, &mut output[..1], true).unwrap();
        assert_eq!(
            first,
            Step {
                read: 0,
                written: 1,
                status: Status::Output
            }
        );
        assert_eq!(encoder.step(&plain, &mut output, false), Err(EncodeError::FinalInput));
    }

    #[test]
    fn stored_writer_rejects_limit_failures_before_writing() {
        let mut scratch = vec![0x5a; STORED_SCRATCH_BYTES];
        let budget = EncodeLimits {
            input_bytes: 16384,
            output_bytes: 16394,
            blocks: 2,
        };
        assert!(matches!(
            StoredEncoder::new(Format::Raw, &mut scratch[..100], budget),
            Err(EncodeError::Scratch)
        ));
        assert!(matches!(
            StoredEncoder::new(
                Format::Gzip,
                &mut scratch,
                EncodeLimits {
                    output_bytes: 22,
                    ..budget
                }
            ),
            Err(EncodeError::OutputLimit)
        ));
        assert!(matches!(
            StoredEncoder::new(Format::Raw, &mut scratch, EncodeLimits { blocks: 0, ..budget }),
            Err(EncodeError::BlockLimit)
        ));
        assert_eq!(stored_size(Format::Gzip, usize::MAX), None);
        let plain = vec![3; 16384];
        for (limits, error) in [
            (
                EncodeLimits {
                    input_bytes: 16383,
                    ..budget
                },
                EncodeError::InputLimit,
            ),
            (
                EncodeLimits {
                    output_bytes: 16393,
                    ..budget
                },
                EncodeError::OutputLimit,
            ),
            (EncodeLimits { blocks: 1, ..budget }, EncodeError::BlockLimit),
        ] {
            let mut writer = StoredEncoder::new(Format::Raw, &mut scratch, limits).unwrap();
            let mut output = [0x5a; 32];
            assert_eq!(writer.step(&plain, &mut output, true), Err(error));
            assert_eq!(output, [0x5a; 32]);
            assert_eq!(writer.step(&[], &mut output, true), Err(EncodeError::Failed));
        }
    }

    #[test]
    fn stored_writer_preserves_final_input_under_backpressure() {
        let mut scratch = vec![0; STORED_SCRATCH_BYTES];
        let limits = EncodeLimits {
            input_bytes: 8,
            output_bytes: 31,
            blocks: 1,
        };
        for (next, final_input) in [(&b"abc"[..], false), (&b""[..], true), (&b"abcd"[..], true)] {
            let mut writer = StoredEncoder::new(Format::Gzip, &mut scratch, limits).unwrap();
            let step = writer.step(b"abc", &mut [0], true).unwrap();
            assert_eq!(
                step,
                Step {
                    read: 0,
                    written: 1,
                    status: Status::Output
                }
            );
            let mut output = [0x5a; 32];
            assert_eq!(
                writer.step(next, &mut output, final_input),
                Err(EncodeError::FinalInput)
            );
            assert_eq!(output, [0x5a; 32]);
        }

        let mut writer = StoredEncoder::new(Format::Gzip, &mut scratch, limits).unwrap();
        let mut output = [0; 32];
        let step = writer.step(b"abc", &mut output[..1], true).unwrap();
        assert_eq!(step.read, 0);
        let step = writer.step(b"abc", &mut output[1..], true).unwrap();
        assert_eq!(
            step,
            Step {
                read: 3,
                written: 25,
                status: Status::Done
            }
        );
        assert_eq!(
            writer.step(&[], &mut [], true),
            Ok(Step {
                read: 0,
                written: 0,
                status: Status::Done
            })
        );
    }
}
