extern crate std;

use super::*;
use crate::lz4::frame::tests::fixtures;
use std::{vec, vec::Vec};

fn limits(input: usize, output: usize) -> SequenceLimits {
    SequenceLimits {
        work: FrameLimits {
            input_bytes: input,
            decoded_bytes: output,
            block_bytes: 65536,
            blocks: 20,
        },
        frames: 21,
    }
}

#[test]
fn lz4_sequence_matches_native_members_across_input_and_output_spans() {
    let mut wire = Vec::new();
    let mut expected = Vec::new();
    for (profile, bytes, plain) in fixtures() {
        wire.extend_from_slice(&bytes);
        expected.extend(plain);
        if profile == "linked" {
            for suffix in 0..16 {
                wire.extend_from_slice(&(0x184d_2a50u32 + suffix).to_le_bytes());
                wire.extend_from_slice(&4u32.to_le_bytes());
                wire.extend_from_slice(&MAGIC);
            }
        }
    }
    let mut encoded = vec![0; 65536];
    let mut decoded = vec![0; 65536];
    let mut history = vec![0; 65536];
    for (input_span, output_span) in [(1, 19), (71, 7), (wire.len(), 32783)] {
        let mut sequence = SequenceDecoder::new(
            limits(wire.len(), expected.len()),
            &mut encoded,
            &mut decoded,
            &mut history,
        );
        let mut actual = Vec::new();
        let mut span = vec![0xa5; output_span];
        let mut consumed = 0;
        let mut edge = input_span;
        loop {
            let step = sequence
                .step(&wire[consumed..edge], &mut span, edge == wire.len())
                .unwrap();
            consumed += step.read;
            actual.extend_from_slice(&span[..step.written]);
            assert!(span[step.written..].iter().all(|&byte| byte == 0xa5));
            span.fill(0xa5);
            match step.status {
                FrameStatus::Input => {
                    assert_eq!(consumed, edge);
                    edge = (edge + input_span).min(wire.len());
                }
                FrameStatus::Output => assert_eq!(step.written, output_span),
                FrameStatus::Done => break,
            }
        }
        assert_eq!(actual, expected);
        let progress = sequence.progress();
        assert_eq!(consumed, wire.len());
        assert_eq!(progress.input_bytes, consumed);
        assert_eq!(progress.decoded_bytes, expected.len());
        assert_eq!((progress.frames, progress.verified_frames), (5, 4));
        assert_eq!((progress.skipped_frames, progress.skipped_bytes), (16, 64));
    }
}

#[test]
fn lz4_sequence_grants_each_member_and_refuses_oversized_skip_before_payload() {
    let (_, wire, plain) = fixtures().find(|(profile, _, _)| *profile == "unchecked").unwrap();
    let repeated = [wire.as_slice(), wire.as_slice()].concat();
    let mut encoded = vec![0; 65536];
    let mut decoded = vec![0; 65536];
    let mut out = [0xa5; 64];
    let mut sequence = SequenceDecoder::new(
        limits(repeated.len(), plain.len() * 2),
        &mut encoded,
        &mut decoded,
        &mut [],
    );
    let first = sequence.offer(&repeated, &mut out, true, None).unwrap();
    assert_eq!(first.admission, Some(plain.len()));
    assert_eq!(out, [0xa5; 64]);
    let second = sequence
        .offer(&repeated[first.step.read..], &mut out, true, first.admission)
        .unwrap();
    assert_eq!(second.admission, Some(plain.len()));
    assert_eq!(&out[..second.step.written], plain);
    assert_eq!(sequence.progress().frames, 1);
    let last = sequence
        .offer(
            &repeated[first.step.read + second.step.read..],
            &mut out,
            true,
            second.admission,
        )
        .unwrap();
    assert_eq!(last.step.status, FrameStatus::Done);
    assert_eq!(&out[..last.step.written], plain);
    assert_eq!(sequence.progress().frames, 2);

    let wire = [0x184d_2a50u32.to_le_bytes(), u32::MAX.to_le_bytes()].concat();
    let mut sequence = SequenceDecoder::new(limits(16, 0), &mut [], &mut [], &mut []);
    assert_eq!(sequence.step(&wire, &mut [], false), Err(FrameError::Budget));
    assert_eq!(sequence.step(&[], &mut [], true), Err(FrameError::Failed));
    for length in 1..wire.len() {
        let mut sequence = SequenceDecoder::new(limits(16, 0), &mut [], &mut [], &mut []);
        assert_eq!(
            sequence.step(&wire[..length], &mut [], true),
            Err(FrameError::Truncated)
        );
    }
    let mut sequence = SequenceDecoder::new(limits(0, 0), &mut [], &mut [], &mut []);
    assert_eq!(sequence.step(&[], &mut [], true).unwrap().status, FrameStatus::Done);
}
