extern crate std;

use super::{FrameDecoder, FrameError, FrameLimits, FrameStatus, sequences};
use std::{vec, vec::Vec};

const FIXTURES: &str = include_str!("../../../tests/fixtures/lz4-frame.tsv");

fn sample(size: usize) -> Vec<u8> {
    let mut state = 0x1a53_caf1u32;
    (0..size)
        .map(|_| {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state as u8
        })
        .collect()
}

pub(in crate::lz4) fn fixtures() -> impl Iterator<Item = (&'static str, Vec<u8>, Vec<u8>)> {
    FIXTURES.lines().map(|row| {
        let mut fields = row.split('\t');
        let profile = fields.next().unwrap();
        let size: usize = fields.next().unwrap().parse().unwrap();
        let hex = fields.next().unwrap();
        let wire = (0..hex.len())
            .step_by(2)
            .map(|offset| u8::from_str_radix(&hex[offset..offset + 2], 16).unwrap())
            .collect();
        let plain = match profile {
            "linked" | "independent" => sample(997).into_iter().cycle().take(size).collect(),
            "stored" => sample(size),
            "unchecked" => b"ordinary literal input".to_vec(),
            "empty" => Vec::new(),
            _ => panic!("unexpected fixture"),
        };
        (profile, wire, plain)
    })
}

fn limits(wire: &[u8], plain: &[u8]) -> FrameLimits {
    FrameLimits {
        input_bytes: wire.len(),
        decoded_bytes: plain.len(),
        block_bytes: 65536,
        blocks: 4,
    }
}

#[test]
fn lz4_frame_matches_native_linked_independent_and_stored_frames_across_spans() {
    for (profile, wire, plain) in fixtures() {
        let mut encoded = vec![0; 65536];
        let mut decoded = vec![0; 65536];
        let mut history = vec![0; if profile == "linked" { 65536 } else { 0 }];
        for (input_span, output_span) in [(1, 19), (71, 7), (wire.len(), 32783)] {
            let mut frame = FrameDecoder::new(limits(&wire, &plain), &mut encoded, &mut decoded, &mut history);
            let mut result = Vec::new();
            let mut result_span = vec![0xa5; output_span];
            let mut consumed = 0;
            let mut edge = input_span.min(wire.len());
            loop {
                let step = frame
                    .step(&wire[consumed..edge], &mut result_span, edge == wire.len())
                    .unwrap();
                consumed += step.read;
                result.extend_from_slice(&result_span[..step.written]);
                assert!(result_span[step.written..].iter().all(|&byte| byte == 0xa5));
                result_span.fill(0xa5);
                match step.status {
                    FrameStatus::Input => {
                        assert_eq!(consumed, edge);
                        assert!(edge < wire.len());
                        edge = (edge + input_span).min(wire.len());
                    }
                    FrameStatus::Output => assert_eq!(step.written, result_span.len()),
                    FrameStatus::Done => break,
                }
            }
            assert_eq!(result, plain, "{profile} output");
            assert_eq!(consumed, wire.len());
            let progress = frame.progress();
            let header = progress.header.unwrap();
            assert_eq!(header.independent, profile != "linked");
            assert_eq!(header.block_bytes, 65536);
            assert_eq!(header.content_checksum, profile != "unchecked");
            assert_eq!(progress.input_bytes, wire.len());
            assert_eq!(progress.decoded_bytes, plain.len());
            assert_eq!(
                progress.verified_blocks,
                if header.block_checksum { progress.blocks } else { 0 }
            );
        }
        if profile == "linked" {
            let mut at = 15; // Magic, descriptor flags, content size and header checksum.
            let mut actual_dependency = false;
            while at < wire.len() - 8 {
                let signed = u32::from_le_bytes(wire[at..at + 4].try_into().unwrap());
                let length = (signed & 0x7fff_ffff) as usize;
                let block = &wire[at + 4..at + 4 + length];
                if signed >> 31 == 0 && sequences(block, 0, 65536, None).is_err() {
                    actual_dependency = true;
                }
                at += length + 8;
            }
            assert!(actual_dependency, "the linked fixture must require earlier plaintext");
        }
    }
}

#[test]
fn lz4_frame_requires_exact_admission_before_expanding_linked_blocks() {
    let (_, wire, plain) = fixtures().find(|(profile, _, _)| *profile == "linked").unwrap();
    let mut encoded = vec![0; 65536];
    let mut decoded = vec![0xa5; 65536];
    let mut history = vec![0; 65536];
    let mut output = vec![0xa5; 8191];
    let budget = limits(&wire, &plain);

    let mut frame = FrameDecoder::new(budget, &mut encoded, &mut decoded, &mut history);
    let pause = frame.offer(&wire, &mut output, true, None).unwrap();
    assert_eq!(pause.admission, Some(65536));
    assert_eq!(pause.step.written, 0);
    assert_eq!(frame.progress().decoded_bytes, 0);
    assert_eq!(frame.progress().verified_blocks, 0);
    let suffix = &wire[pause.step.read..];
    let retry = frame.offer(suffix, &mut output, true, None).unwrap();
    assert_eq!(retry.admission, pause.admission);
    assert_eq!(retry.step.read, 0);
    assert_eq!(
        frame.offer(suffix, &mut output, true, Some(65535)),
        Err(FrameError::Budget)
    );
    assert!(output.iter().all(|&byte| byte == 0xa5));
    assert!(decoded.iter().all(|&byte| byte == 0xa5));

    let mut frame = FrameDecoder::new(budget, &mut encoded, &mut decoded, &mut history);
    let mut consumed = 0;
    let mut grant = None;
    let mut grants = Vec::new();
    let mut result = Vec::new();
    loop {
        let offered = frame.offer(&wire[consumed..], &mut output, true, grant).unwrap();
        consumed += offered.step.read;
        result.extend_from_slice(&output[..offered.step.written]);
        grant = offered.admission;
        if let Some(size) = grant {
            assert_eq!(frame.progress().decoded_bytes, grants.iter().sum());
            grants.push(size);
        } else if offered.step.status == FrameStatus::Done {
            break;
        } else {
            assert_eq!(offered.step.status, FrameStatus::Output);
        }
    }
    assert_eq!(consumed, wire.len());
    assert_eq!(grants, [65536, 65536, 99]);
    assert_eq!(result, plain);
    assert_eq!(frame.progress().verified_blocks, grants.len());
}

#[test]
fn lz4_frame_accepts_explicit_zero_grant_for_an_empty_stored_block() {
    let (_, wire, plain) = fixtures().find(|(profile, _, _)| *profile == "empty").unwrap();
    let footer = wire.len() - 8; // End marker and content checksum.
    let mut with_empty_block = wire[..footer].to_vec();
    with_empty_block[4] |= 0x10; // Enable block checksums and update the descriptor checksum.
    with_empty_block[6] = (super::xxh32(&with_empty_block[4..6]) >> 8) as u8;
    with_empty_block.extend_from_slice(&0x8000_0000u32.to_le_bytes());
    with_empty_block.extend_from_slice(&super::xxh32(&[]).to_le_bytes());
    with_empty_block.extend_from_slice(&wire[footer..]);

    let mut frame = FrameDecoder::new(limits(&with_empty_block, &plain), &mut [], &mut [], &mut []);
    let pause = frame.offer(&with_empty_block, &mut [], true, None).unwrap();
    assert_eq!(pause.admission, Some(0));
    let suffix = &with_empty_block[pause.step.read..];
    assert_eq!(frame.offer(suffix, &mut [], true, None).unwrap().admission, Some(0));
    let done = frame.offer(suffix, &mut [], true, Some(0)).unwrap();
    assert_eq!(done.step.status, FrameStatus::Done);
    assert_eq!(frame.progress().verified_blocks, 1);
}

#[test]
fn lz4_frame_checks_visible_extent_checksum_and_work_before_publication() {
    let (_, wire, plain) = fixtures().find(|(profile, _, _)| *profile == "stored").unwrap();
    let mut encoded = vec![0; 65536];
    let mut output = vec![0xa5; plain.len()];
    let budget = FrameLimits {
        input_bytes: wire.len() + 32,
        ..limits(&wire, &plain)
    };
    let mut damaged = wire.clone();
    damaged[19] ^= 1; // First raw byte after the 15-byte header and four-byte extent.
    let mut frame = FrameDecoder::new(budget, &mut encoded, &mut [], &mut []);
    assert_eq!(frame.step(&damaged, &mut output, true), Err(FrameError::BlockChecksum));
    assert!(output.iter().all(|&byte| byte == 0xa5));
    assert_eq!(frame.step(&wire, &mut output, true), Err(FrameError::Failed));

    for cut in 0..wire.len() {
        let mut frame = FrameDecoder::new(budget, &mut encoded, &mut [], &mut []);
        assert_eq!(
            frame.step(&wire[..cut], &mut output, true),
            Err(FrameError::Truncated),
            "{cut}"
        );
    }
    let mut trailing = wire.clone();
    trailing.push(0);
    let mut frame = FrameDecoder::new(budget, &mut encoded, &mut [], &mut []);
    assert_eq!(frame.step(&trailing, &mut output, true), Err(FrameError::Trailing));

    let mut footer = wire.clone();
    *footer.last_mut().unwrap() ^= 1;
    let mut frame = FrameDecoder::new(budget, &mut encoded, &mut [], &mut []);
    assert_eq!(frame.step(&footer, &mut output, true), Err(FrameError::ContentChecksum));

    let mut frame = FrameDecoder::new(FrameLimits { blocks: 0, ..budget }, &mut encoded, &mut [], &mut []);
    assert_eq!(frame.step(&wire, &mut output, true), Err(FrameError::Budget));
    let mut frame = FrameDecoder::new(
        FrameLimits {
            decoded_bytes: plain.len() - 1,
            ..budget
        },
        &mut encoded,
        &mut [],
        &mut [],
    );
    assert_eq!(frame.step(&wire, &mut output, true), Err(FrameError::Budget));

    let mut frame = FrameDecoder::new(budget, &mut [], &mut [], &mut []);
    assert_eq!(frame.step(&wire, &mut output, true), Err(FrameError::Scratch));
    let mut frame = FrameDecoder::new(budget, &mut encoded, &mut [], &mut []);
    let step = frame.step(&wire, &mut output[..1], true).unwrap();
    assert_eq!(step.status, FrameStatus::Output);
    assert_eq!(
        frame.step(&wire[step.read..], &mut output, false),
        Err(FrameError::FinalInput)
    );
}

#[cfg(feature = "alloc")]
#[test]
fn lz4_frame_owned_workspace_waits_for_actual_blocks() {
    let (_, wire, plain) = fixtures().find(|(profile, _, _)| *profile == "linked").unwrap();
    let mut output = vec![0; plain.len()];
    let mut frame = FrameDecoder::owned(FrameLimits {
        block_bytes: 4 * 1024 * 1024,
        ..limits(&wire, &plain)
    });
    assert_eq!(
        frame.step(&wire[..15], &mut output, false).unwrap().status,
        FrameStatus::Input
    );
    assert_eq!(frame.encoded.view().len(), 0);
    assert_eq!(frame.decoded.view().len(), 0);
    let step = frame.step(&wire[15..], &mut output, true).unwrap();
    assert_eq!(step.status, FrameStatus::Done);
    assert_eq!(output, plain);
    assert!(frame.encoded.view().len() < 65536);
    assert!(frame.decoded.view().len() <= 65536);
    assert_eq!(frame.history.view().len(), 65536);
}

#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
mod parallel {
    use super::*;
    use crate::lz4::{ParallelFrameError, decode_frame_parallel, xxh32};

    #[test]
    fn lz4_frame_parallel_matches_independent_frames_and_linked_fallback() {
        for (profile, wire, plain) in fixtures() {
            let mut output = vec![0xa5; plain.len() + 19];
            for workers in 1..=4 {
                output.fill(0xa5);
                let mut scalar = FrameDecoder::owned(limits(&wire, &plain));
                let mut oracle = vec![0; plain.len()];
                assert_eq!(scalar.step(&wire, &mut oracle, true).unwrap().status, FrameStatus::Done);
                let receipt = decode_frame_parallel(&wire, &mut output, limits(&wire, &plain), workers).unwrap();
                assert_eq!(receipt, scalar.progress(), "{profile} / {workers}");
                assert_eq!(output[..plain.len()], plain, "{profile} / {workers}");
                assert!(output[plain.len()..].iter().all(|&byte| byte == 0xa5));
            }
        }
    }

    /// Combine the CLI's independently encoded compressed and stored blocks beyond one native batch.
    fn multi_batch() -> (Vec<u8>, Vec<u8>) {
        let (_, independent, plain) = fixtures().find(|(name, _, _)| *name == "independent").unwrap();
        let (_, stored, literal) = fixtures().find(|(name, _, _)| *name == "stored").unwrap();
        // Both source frames have a 15-byte descriptor and a checksum after each encoded block.
        let first_length = u32::from_le_bytes(independent[15..19].try_into().unwrap()) as usize;
        let mut wire = independent[..15].to_vec();
        let mut decoded = Vec::new();
        for index in 0..35 {
            match index % 3 {
                0 => {
                    wire.extend_from_slice(&stored[15..stored.len() - 8]);
                    decoded.extend_from_slice(&literal);
                }
                1 => {
                    wire.extend_from_slice(&0x8000_0000u32.to_le_bytes());
                    wire.extend_from_slice(&xxh32(&[]).to_le_bytes());
                }
                _ => {
                    wire.extend_from_slice(&independent[15..23 + first_length]);
                    decoded.extend_from_slice(&plain[..65536]);
                }
            }
        }
        wire[6..14].copy_from_slice(&(decoded.len() as u64).to_le_bytes());
        wire[14] = (xxh32(&wire[4..14]) >> 8) as u8;
        wire.extend_from_slice(&0u32.to_le_bytes());
        wire.extend_from_slice(&xxh32(&decoded).to_le_bytes());
        (wire, decoded)
    }

    #[test]
    fn lz4_frame_parallel_keeps_batch_order_and_preserves_output_tail() {
        let (wire, plain) = multi_batch();
        let budget = FrameLimits {
            blocks: 35,
            ..limits(&wire, &plain)
        };
        let mut output = vec![0xa5; plain.len() + 31];
        let receipt = decode_frame_parallel(&wire, &mut output, budget, 4).unwrap();
        assert_eq!(&output[..receipt.decoded_bytes], plain);
        assert_eq!(receipt.blocks, 35);
        assert_eq!(receipt.verified_blocks, 35);
        assert!(output[plain.len()..].iter().all(|&byte| byte == 0xa5));

        let mut corrupt = wire.clone();
        corrupt[19] ^= 1;
        output.fill(0xa5);
        assert_eq!(
            decode_frame_parallel(&corrupt, &mut output, budget, 4),
            Err(FrameError::BlockChecksum.into())
        );
        assert!(output.iter().all(|&byte| byte == 0xa5));
        assert_eq!(
            decode_frame_parallel(&wire, &mut output, FrameLimits { blocks: 15, ..budget }, 4),
            Err(FrameError::Budget.into())
        );
        assert!(output.iter().all(|&byte| byte == 0xa5));
    }

    #[test]
    fn lz4_frame_parallel_rejects_bad_footer_budgets_and_destinations() {
        let (_, mut wire, plain) = fixtures().find(|(name, _, _)| *name == "independent").unwrap();
        let budget = FrameLimits {
            input_bytes: wire.len() + 1,
            ..limits(&wire, &plain)
        };
        let mut output = vec![0; plain.len()];
        assert_eq!(
            decode_frame_parallel(&wire, &mut output, budget, 0),
            Err(ParallelFrameError::WorkerCount)
        );
        assert_eq!(
            decode_frame_parallel(&wire, &mut output, budget, 5),
            Err(ParallelFrameError::WorkerCount)
        );
        assert_eq!(
            decode_frame_parallel(&wire, &mut output[..plain.len() - 1], budget, 2),
            Err(FrameError::Scratch.into())
        );
        assert_eq!(
            decode_frame_parallel(
                &wire,
                &mut output,
                FrameLimits {
                    decoded_bytes: 65535,
                    ..budget
                },
                2
            ),
            Err(FrameError::Budget.into())
        );
        for end in [0, 4, 6, 14, 19, wire.len() - 1] {
            assert_eq!(
                decode_frame_parallel(&wire[..end], &mut output, budget, 2),
                Err(FrameError::Truncated.into()),
                "{end}"
            );
        }
        *wire.last_mut().unwrap() ^= 1;
        assert_eq!(
            decode_frame_parallel(&wire, &mut output, budget, 2),
            Err(FrameError::ContentChecksum.into())
        );
        *wire.last_mut().unwrap() ^= 1;
        wire.push(0);
        assert_eq!(
            decode_frame_parallel(&wire, &mut output, budget, 2),
            Err(FrameError::Trailing.into())
        );
    }
}
