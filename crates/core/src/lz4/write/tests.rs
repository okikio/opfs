extern crate std;

use super::*;
use crate::lz4::encode_block;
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

#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
mod parallel {
    use super::*;
    use crate::lz4::{FrameDecoder, FrameLimits, ParallelEncodeError, encode_frame_parallel};

    #[test]
    fn lz4_writer_parallel_matches_fixtures() {
        for (options, plain, expected) in fixtures() {
            let limits = EncodeLimits {
                input_bytes: plain.len(),
                output_bytes: expected.len(),
                blocks: plain.len().div_ceil(options.block_bytes),
            };
            for workers in [1, 2, 4] {
                let mut target = vec![0xab; expected.len() + 7];
                let written = encode_frame_parallel(&plain, &mut target, options, limits, workers).unwrap();
                assert_eq!(written.output_bytes, expected.len());
                assert_eq!(&target[..written.output_bytes], expected);
                assert_eq!(&target[written.output_bytes..], &[0xab; 7]);
            }
        }
    }

    #[test]
    fn lz4_writer_parallel_recycles_lanes_and_refuses_cumulative_limits() {
        let block = 65536;
        let mut seed = 0x93_a5_9f_aeu32;
        let plain: Vec<u8> = (0..(block * 11 + 13))
            .map(|index| {
                if index / block % 3 != 1 {
                    return (index % 31) as u8;
                }
                seed ^= seed << 13;
                seed ^= seed >> 17;
                seed ^= seed << 5;
                seed as u8
            })
            .collect();
        let options = EncodeOptions {
            content_size: Some(plain.len()),
            ..EncodeOptions::default()
        };
        let limits = EncodeLimits {
            input_bytes: plain.len(),
            output_bytes: plain.len() + 128,
            blocks: 12,
        };
        let mut local = FrameEncoder::owned(options, limits).unwrap();
        let expected = collect(&mut local, &plain, 317, 2057);
        assert_eq!(local.progress().stored_blocks, 5);
        assert_eq!(local.progress().compressed_blocks, 7);
        for workers in [2, 3, 4] {
            let mut output = vec![0xab; limits.output_bytes];
            let receipt = encode_frame_parallel(&plain, &mut output, options, limits, workers).unwrap();
            assert_eq!(receipt, local.progress());
            assert_eq!(&output[..receipt.output_bytes], expected);
            assert!(output[receipt.output_bytes..].iter().all(|&byte| byte == 0xab));
            let mut decoder = FrameDecoder::owned(FrameLimits {
                input_bytes: receipt.output_bytes,
                decoded_bytes: plain.len(),
                block_bytes: block,
                blocks: 12,
            });
            let mut decoded = vec![0; plain.len()];
            let step = decoder
                .step(&output[..receipt.output_bytes], &mut decoded, true)
                .unwrap();
            assert_eq!(step.status, FrameStatus::Done);
            assert_eq!(decoded, plain);
        }

        let mut output = vec![0; limits.output_bytes];
        for (options, limits, count, error) in [
            (options, limits, 0, ParallelEncodeError::WorkerCount),
            (options, limits, 5, ParallelEncodeError::WorkerCount),
            (
                options,
                EncodeLimits { blocks: 11, ..limits },
                4,
                EncodeError::BlockLimit.into(),
            ),
            (
                options,
                EncodeLimits {
                    input_bytes: plain.len() - 1,
                    ..limits
                },
                4,
                EncodeError::InputLimit.into(),
            ),
            (
                options,
                EncodeLimits {
                    output_bytes: expected.len() - 1,
                    ..limits
                },
                4,
                EncodeError::OutputLimit.into(),
            ),
            (
                EncodeOptions {
                    content_size: Some(plain.len() - 1),
                    ..options
                },
                limits,
                4,
                EncodeError::ContentSize.into(),
            ),
        ] {
            assert_eq!(
                encode_frame_parallel(&plain, &mut output, options, limits, count),
                Err(error)
            );
        }
        assert_eq!(
            encode_frame_parallel(&plain, &mut output[..expected.len() - 10], options, limits, 4),
            Err(EncodeError::OutputLimit.into()),
        );
    }
    fn collect_threaded(
        writer: &mut crate::lz4::ParallelFrameEncoder,
        plain: &[u8],
        partition: usize,
        output_size: usize,
    ) -> Vec<u8> {
        let mut input_boundary = partition.min(plain.len());
        let mut consumed = 0;
        let mut output = Vec::new();
        let mut span = vec![0xab; output_size];
        loop {
            let final_input = input_boundary == plain.len();
            let progress = writer
                .step(&plain[consumed..input_boundary], &mut span, final_input)
                .unwrap();
            consumed += progress.read;
            output.extend_from_slice(&span[..progress.written]);
            assert!(span[progress.written..].iter().all(|&byte| byte == 0xab));
            span.fill(0xab);
            match progress.status {
                FrameStatus::Input => {
                    assert_eq!(consumed, input_boundary);
                    assert!(!final_input);
                    // An empty offer between producer chunks must neither add a block nor mark EOF.
                    let empty = writer.step(&[], &mut span, false).unwrap();
                    assert_eq!(
                        empty,
                        EncodeStep {
                            read: 0,
                            written: 0,
                            status: FrameStatus::Input
                        }
                    );
                    input_boundary = (input_boundary + partition).min(plain.len());
                }
                FrameStatus::Output => assert_eq!(progress.written, output_size),
                FrameStatus::Done => break,
            }
        }
        assert_eq!(consumed, plain.len());
        output
    }

    #[test]
    fn lz4_writer_parallel_incremental_matches_independent_fixtures_and_split_spans() {
        use crate::lz4::ParallelFrameEncoder;

        for (options, plain, expected) in fixtures() {
            let limit = EncodeLimits {
                input_bytes: plain.len(),
                output_bytes: expected.len(),
                blocks: plain.len().div_ceil(options.block_bytes),
            };
            for (workers, input, output) in [(1, 8191, 247), (2, 197, 13), (4, 65536, 32768)] {
                let mut writer = ParallelFrameEncoder::new(options, limit, workers).unwrap();
                assert_eq!(collect_threaded(&mut writer, &plain, input, output), expected);
                let progress = writer.progress();
                assert_eq!(progress.input_bytes, plain.len());
                assert_eq!(progress.output_bytes, expected.len());
                assert_eq!(progress.compressed_blocks + progress.stored_blocks, limit.blocks);
            }
        }
    }

    #[test]
    fn lz4_writer_parallel_incremental_reuses_batches_and_preserves_budget_and_eof() {
        use crate::lz4::ParallelFrameEncoder;

        let block = 65536;
        let plain: Vec<u8> = (0..(9 * block + 7)).map(|i| (i % 31) as u8).collect();
        let options = EncodeOptions {
            content_size: Some(plain.len()),
            ..EncodeOptions::default()
        };
        let limits = EncodeLimits {
            input_bytes: plain.len(),
            output_bytes: plain.len() + 200,
            blocks: 10,
        };
        let mut local = FrameEncoder::owned(options, limits).unwrap();
        let expected = collect(&mut local, &plain, 4267, 19);
        for (input, output) in [(137, 31), (2 * block + 5, 113), (plain.len(), 113)] {
            let mut writer = ParallelFrameEncoder::new(options, limits, 4).unwrap();
            assert_eq!(collect_threaded(&mut writer, &plain, input, output), expected);
            assert_eq!(writer.progress(), local.progress());
        }

        let mut writer = ParallelFrameEncoder::new(options, limits, 2).unwrap();
        let first = writer.step(&plain[..block], &mut [0; 64], false).unwrap();
        assert_eq!(
            first,
            EncodeStep {
                read: block,
                written: 15,
                status: FrameStatus::Input
            }
        );
        let partial = writer.step(&plain[block..], &mut [], true).unwrap();
        assert_eq!(
            partial,
            EncodeStep {
                read: block,
                written: 0,
                status: FrameStatus::Output
            }
        );
        assert_eq!(
            writer.step(&plain[2 * block..], &mut [], false),
            Err(EncodeError::FinalInput.into()),
        );
        assert_eq!(
            writer.step(&plain[2 * block..], &mut [0; 128], true),
            Err(EncodeError::Failed.into()),
        );

        // The batch can consume all of its admitted input before the encoded extent is known.
        // If the destination budget only fits the descriptor, no block packet can escape.
        let mut budgeted = ParallelFrameEncoder::new(
            options,
            EncodeLimits {
                output_bytes: 15,
                ..limits
            },
            4,
        )
        .unwrap();
        assert_eq!(budgeted.step(&[], &mut [0; 15], false).unwrap().written, 15);
        let mut rejected = [0xab; 128];
        assert_eq!(
            budgeted.step(&plain, &mut rejected, true),
            Err(EncodeError::OutputLimit.into()),
        );
        assert_eq!(rejected, [0xab; 128]);

        let mut limited = ParallelFrameEncoder::new(options, EncodeLimits { blocks: 1, ..limits }, 4).unwrap();
        assert_eq!(limited.step(&[], &mut [0; 15], false).unwrap().written, 15);
        let mut packet = vec![0; 65536];
        let accepted = limited.step(&plain[..block], &mut packet, false).unwrap();
        assert_eq!(accepted.read, block);
        assert_eq!(&packet[..accepted.written], &expected[15..15 + accepted.written]);
        assert_eq!(
            limited.step(&plain[block..], &mut packet, true),
            Err(EncodeError::BlockLimit.into())
        );
    }
}

fn linked_plain() -> Vec<u8> {
    let block = 65536;
    let mut state = 0x174d_e612u32;
    let first: Vec<u8> = (0..block)
        .map(|_| {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state as u8
        })
        .collect();
    let mut bytes = first.clone();
    for i in 1..4 {
        bytes.extend_from_slice(&first[i..]);
        bytes.extend_from_slice(&first[..i]);
    }
    bytes.extend_from_slice(&first[47..184]);
    bytes
}

#[test]
fn lz4_writer_linked_recovers_stored_block_history_in_borrowed_spans() {
    use crate::lz4::{FrameDecoder, FrameLimits, Lz4Error, sequences};

    let input = linked_plain();
    let limits = EncodeLimits {
        input_bytes: input.len(),
        output_bytes: input.len() + 128,
        blocks: 5,
    };
    let mut plain = vec![0; 65536];
    let mut candidate = vec![0; 65536];
    let mut positions = vec![0; MATCH_SLOTS];
    let mut history = vec![0; 65536];
    let mut writer = FrameEncoder::new_linked(
        EncodeOptions::default(),
        limits,
        EncodeDictionary { id: None, bytes: &[] },
        &mut plain,
        &mut candidate,
        &mut positions,
        &mut history,
    )
    .unwrap();
    let mut wire = Vec::new();
    let mut offset = 0;
    loop {
        let end = (offset + 7931).min(input.len());
        let mut out = [0; 317];
        let step = writer.step(&input[offset..end], &mut out, end == input.len()).unwrap();
        wire.extend_from_slice(&out[..step.written]);
        offset += step.read;
        if step.status == FrameStatus::Done {
            break;
        }
        assert!(step.read != 0 || step.written != 0);
    }
    assert_eq!(writer.progress().stored_blocks, 1);
    assert_eq!(writer.progress().compressed_blocks, 4);
    assert_eq!(wire[4] & 32, 0);
    assert_eq!(u32::from_le_bytes(wire[7..11].try_into().unwrap()), 0x8001_0000);
    let second = 7 + 4 + 65536 + 4;
    let length = u32::from_le_bytes(wire[second..second + 4].try_into().unwrap()) as usize;
    let block = &wire[second + 4..second + 4 + length];
    assert_eq!(sequences(block, 0, 65536, None), Err(Lz4Error::OffsetExceeds));

    let mut encoded = vec![0; 65536];
    let mut decoded = vec![0; 65536];
    let mut output = vec![0; input.len()];
    let mut reader = FrameDecoder::new(
        FrameLimits {
            input_bytes: wire.len(),
            decoded_bytes: input.len(),
            blocks: 5,
            block_bytes: 65536,
        },
        &mut encoded,
        &mut decoded,
        &mut history,
    );
    assert_eq!(reader.step(&wire, &mut output, true).unwrap().status, FrameStatus::Done);
    assert_eq!(output, input);
}

#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
#[test]
fn lz4_writer_linked_threads_match_serial_across_batch_boundaries() {
    use crate::lz4::{FrameDecoder, FrameLimits};

    let input = linked_plain();
    let options = EncodeOptions {
        content_size: Some(input.len()),
        ..EncodeOptions::default()
    };
    let limits = EncodeLimits {
        input_bytes: input.len(),
        output_bytes: input.len() + 128,
        blocks: 5,
    };
    for dictionary in [
        EncodeDictionary { id: None, bytes: &[] },
        EncodeDictionary {
            id: Some(0),
            bytes: &input[3..515],
        },
    ] {
        let mut serial = FrameEncoder::owned_linked(options, limits, dictionary).unwrap();
        let mut expected = vec![0; limits.output_bytes];
        let step = serial.step(&input, &mut expected, true).unwrap();
        assert_eq!(step.status, FrameStatus::Done);
        expected.truncate(step.written);
        assert_eq!(
            serial.progress().compressed_blocks,
            if dictionary.bytes.is_empty() { 4 } else { 5 }
        );
        let mut decoder = FrameDecoder::owned(FrameLimits {
            input_bytes: expected.len(),
            decoded_bytes: input.len(),
            block_bytes: 65536,
            blocks: 5,
        });
        let mut plaintext = vec![0; input.len()];
        let read = decoder
            .step_with_dictionary(&expected, &mut plaintext, true, |id| {
                assert_eq!(id, dictionary.id);
                Some(dictionary.bytes)
            })
            .unwrap();
        assert_eq!(read.status, FrameStatus::Done);
        assert_eq!(plaintext, input);

        for workers in [1, 2, 4] {
            let mut buffered = vec![0xa5; limits.output_bytes];
            let progress =
                encode_frame_parallel_linked(&input, &mut buffered, options, limits, workers, dictionary).unwrap();
            assert_eq!(buffered[..progress.output_bytes], expected);
            assert_eq!(buffered[progress.output_bytes], 0xa5);
            let mut threaded = ParallelFrameEncoder::linked(options, limits, workers, dictionary).unwrap();
            let mut wire = Vec::new();
            let mut offset = 0;
            loop {
                let end = (offset + 17239).min(input.len());
                let mut out = [0; 79];
                let step = threaded
                    .step(&input[offset..end], &mut out, end == input.len())
                    .unwrap();
                wire.extend_from_slice(&out[..step.written]);
                offset += step.read;
                if step.status == FrameStatus::Done {
                    break;
                }
                assert!(step.read != 0 || step.written != 0);
            }
            assert_eq!(wire, expected, "workers {workers}, preset {:?}", dictionary.id);
        }
    }
}
