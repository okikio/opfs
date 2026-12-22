extern crate std;

use super::*;
use std::{vec, vec::Vec};

const FIXTURES: &str = include_str!("../../../tests/fixtures/lz4-write.tsv");

fn fixtures() -> impl Iterator<Item = (EncodeOptions, Vec<u8>, Vec<u8>)> {
    FIXTURES.lines().filter(|line| !line.starts_with('#')).map(|line| {
        let mut fields = line.split('\t');
        let profile = fields.next().unwrap();
        let length = fields.next().unwrap().parse::<usize>().unwrap();
        let block_bytes = fields.next().unwrap().parse().unwrap();
        let strategy = match fields.next().unwrap() {
            "fast" => EncodeStrategy::Fast,
            "stored" => EncodeStrategy::Stored,
            _ => panic!("unexpected writer strategy"),
        };
        let options = EncodeOptions {
            block_bytes,
            strategy,
            block_checksum: fields.next() == Some("1"),
            content_checksum: fields.next() == Some("1"),
            content_size: (fields.next() == Some("1")).then_some(length),
        };
        let wire = fields.next().unwrap().as_bytes();
        let expected = wire
            .chunks_exact(2)
            .map(|pair| u8::from_str_radix(core::str::from_utf8(pair).unwrap(), 16).unwrap())
            .collect();
        let mut state = 0x167f_a227u32;
        let plain = (0..length)
            .map(|index| match profile {
                "repeat" => 123,
                "mixed" if index >= 65536 => {
                    state ^= state << 13;
                    state ^= state >> 17;
                    state ^= state << 5;
                    state as u8
                }
                "period" | "mixed" => (index % 37) as u8,
                _ => panic!("unexpected plaintext profile"),
            })
            .collect();
        (options, plain, expected)
    })
}

fn collect(encoder: &mut FrameEncoder<'_>, plain: &[u8], read_size: usize, write_size: usize) -> Vec<u8> {
    let mut packet = vec![0xa5; write_size];
    let mut written = Vec::new();
    let (mut at, mut edge) = (0, plain.len().min(read_size));
    loop {
        let step = encoder
            .step(&plain[at..edge], &mut packet, edge == plain.len())
            .unwrap();
        at += step.read;
        written.extend_from_slice(&packet[..step.written]);
        assert!(packet[step.written..].iter().all(|&byte| byte == 0xa5));
        packet.fill(0xa5);
        match step.status {
            FrameStatus::Input => {
                assert_eq!(at, edge);
                assert!(edge < plain.len());
                edge = (edge + read_size).min(plain.len());
            }
            FrameStatus::Output => assert_eq!(step.written, write_size),
            FrameStatus::Done => break,
        }
    }
    assert_eq!(at, plain.len());
    assert_eq!(encoder.progress().input_bytes, plain.len());
    assert_eq!(encoder.progress().output_bytes, written.len());
    written
}

#[test]
fn lz4_writer_borrowed_spans_match_typescript_and_liblz4_fixtures() {
    for (options, plain, expected) in fixtures() {
        let limit = EncodeLimits {
            input_bytes: plain.len(),
            output_bytes: expected.len(),
            blocks: plain.len().div_ceil(options.block_bytes),
        };
        let size = options.block_bytes.min(plain.len());
        let mut staging = vec![0; size];
        let mut candidate = vec![0; size];
        let mut positions = vec![0; MATCH_SLOTS];
        let sizes = if plain.len() < 1024 {
            [1, 17, 31]
        } else {
            [193, 8191, 65536]
        };
        for (read, written) in sizes.into_iter().zip([3, 277, 65536]) {
            let mut encoder = FrameEncoder::new(options, limit, &mut staging, &mut candidate, &mut positions).unwrap();
            let actual = collect(&mut encoder, &plain, read, written);
            assert_eq!(actual, expected, "{options:?}");
            assert_eq!(
                encoder.progress().compressed_blocks + encoder.progress().stored_blocks,
                limit.blocks
            );
        }
    }
}

#[test]
fn lz4_writer_admits_complete_packets_and_checks_final_suffixes() {
    let options = EncodeOptions {
        strategy: EncodeStrategy::Stored,
        ..EncodeOptions::default()
    };
    let input = b"plaintext";
    let mut staging = [0; 16];
    let mut output = [0xa5; 7];
    let limit = EncodeLimits {
        input_bytes: input.len(),
        output_bytes: 7 + 4 + 4 + 8,
        blocks: 1,
    };
    let mut encoder = FrameEncoder::new(options, limit, &mut staging, &mut [], &mut []).unwrap();
    assert_eq!(
        encoder.step(&[], &mut output, false).unwrap().status,
        FrameStatus::Input
    );
    output.fill(0xa5);
    assert_eq!(encoder.step(input, &mut output, true), Err(EncodeError::OutputLimit));
    assert_eq!(output, [0xa5; 7]);
    assert_eq!(encoder.progress().output_bytes, 7);
    assert_eq!(encoder.step(&[], &mut output, true), Err(EncodeError::Failed));

    let limit = EncodeLimits {
        output_bytes: 100,
        ..limit
    };
    let mut encoder = FrameEncoder::new(options, limit, &mut staging, &mut [], &mut []).unwrap();
    assert_eq!(encoder.step(input, &mut [], true).unwrap().read, 0);
    assert_eq!(encoder.step(input, &mut output, false), Err(EncodeError::FinalInput));

    let options = EncodeOptions {
        content_size: Some(input.len()),
        ..options
    };
    let mut encoder = FrameEncoder::new(options, limit, &mut staging, &mut [], &mut []).unwrap();
    assert_eq!(
        encoder.step(&input[..2], &mut output, true),
        Err(EncodeError::ContentSize)
    );

    let options = EncodeOptions {
        content_size: Some(2),
        ..options
    };
    let mut encoder = FrameEncoder::new(options, limit, &mut staging, &mut [], &mut []).unwrap();
    assert_eq!(encoder.step(input, &mut output, false), Err(EncodeError::ContentSize));

    let options = EncodeOptions::default();
    let plain = [123u8; 32];
    let limit = EncodeLimits {
        input_bytes: plain.len(),
        ..limit
    };
    let mut staging = [0; 32];
    let mut encoder = FrameEncoder::new(options, limit, &mut staging, &mut [], &mut []).unwrap();
    assert_eq!(encoder.step(&plain, &mut output, true), Err(EncodeError::Scratch));
}

#[cfg(feature = "alloc")]
#[test]
fn lz4_writer_owned_matches_with_incrementally_acquired_scratch() {
    let (options, plain, expected) = fixtures()
        .find(|(options, _, _)| options.block_bytes == 65536 && options.content_size == Some(65536 + 997))
        .unwrap();
    let max = EncodeLimits {
        input_bytes: plain.len(),
        output_bytes: expected.len(),
        blocks: 2,
    };
    let mut encoder = FrameEncoder::owned(options, max).unwrap();
    assert_eq!(collect(&mut encoder, &plain, 1, 271), expected);
    assert_eq!(
        (encoder.progress().compressed_blocks, encoder.progress().stored_blocks),
        (1, 1)
    );
}

#[test]
fn lz4_writer_block_comparisons_are_independent_of_alignment_and_tail_width() {
    let mut positions = vec![0; MATCH_SLOTS];
    let (positions, _) = positions.split_first_chunk_mut().unwrap();
    let mut scratch = [0xa5; 319];
    let mut decoded = [0xa5; 319];
    for alignment in 0..16 {
        for length in 0..=256 {
            let mut bytes = [0xde; 319];
            for (index, byte) in bytes[alignment..alignment + length].iter_mut().enumerate() {
                *byte = (index % 3 + usize::from(index == 42)) as u8;
            }
            let plain = &bytes[alignment..alignment + length];
            if let Some(encoded) = encode_block(plain, &mut scratch[..length], positions) {
                assert!(encoded < length);
                assert_eq!(
                    crate::lz4::sequences(&scratch[..encoded], 0, length, Some((&mut decoded[..length], &[]))),
                    Ok(length)
                );
                assert_eq!(&decoded[..length], plain);
            } else {
                assert!(length < 16);
            }
        }
    }
}
