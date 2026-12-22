extern crate std;

use super::*;
use std::{vec, vec::Vec};

const EMPTY: &[u8] = &[0x42, 0x5a, 0x68, 0x39, 0x17, 0x72, 0x45, 0x38, 0x50, 0x90, 0, 0, 0, 0];
// Independent libbzip2 fixture from tests/fixtures/bzip/independent.json: 2,000,000 copies of A.
const RUN: &str =
    "425a6831314159265359ceca4c43000f53a4008000a0000008200030cc09aa69d58a921b515243c5dc914e142433b29310c0";
// /usr/bin/bzip2 -1c, b"abc" repeated 70,000 times. Three blocks, two with unaligned successors.
const MULTI: &str = concat!(
    "425a68313141592653595a0b37e400411701003800200030cc0529a6aa4207552103552103cc50564994d65682cdf9001045c0400",
    "e0008000c33014a69aa9081d54840d54840f314159265359c1367f1200068881003800200030cc0529a64425c884b2212f1772453850901d0ccf4b0",
);

fn hex(s: &str) -> Vec<u8> {
    s.as_bytes()
        .chunks_exact(2)
        .map(|pair| u8::from_str_radix(core::str::from_utf8(pair).unwrap(), 16).unwrap())
        .collect()
}

fn read(
    wire: &[u8],
    limits: Limits,
    first_input: usize,
    refill: usize,
    output_size: usize,
) -> (Result<Progress, Error>, Vec<u8>, Vec<u64>) {
    let mut reader = Decoder::new(limits).unwrap();
    let (mut at, mut end) = (0, first_input);
    let mut complete = Vec::new();
    let mut blocks = Vec::new();
    let mut output = vec![0xa5; output_size];
    loop {
        let next = match reader.step(&wire[at..end], &mut output, end == wire.len()) {
            Ok(next) => next,
            Err(error) => return (Err(error), complete, blocks),
        };
        assert!(output[next.written..].iter().all(|&byte| byte == 0xa5));
        at += next.read;
        complete.extend_from_slice(&output[..next.written]);
        output.fill(0xa5);
        match next.need {
            Need::Input => {
                assert_eq!(at, end);
                end = (end + refill).min(wire.len());
            }
            Need::Output => assert!(next.written > 0),
            Need::Block { bytes } => {
                assert_eq!(next.written, 0);
                blocks.push(bytes);
            }
            Need::Yield => assert_eq!(next.written, 0),
            Need::Done => {
                assert_eq!(at, wire.len());
                return (Ok(reader.progress()), complete, blocks);
            }
        }
    }
}

#[test]
fn bzip_stream_accepts_every_split_through_multiblock_headers_and_footer() {
    let wire = hex(MULTI);
    let expected = b"abc".repeat(70_000);
    let (whole, output, blocks) = read(&wire, Limits::default(), wire.len(), wire.len(), 4096);
    let whole = whole.unwrap();
    assert_eq!(output, expected);
    assert_eq!(blocks, [99981, 99981, 10038]);
    assert_eq!(whole.verified_blocks, 3);
    assert_eq!(whole.input_bytes, wire.len() as u64);
    assert_eq!(whole.output_bytes, expected.len() as u64);
    for input in 0..wire.len() {
        let (result, output, found) = read(&wire, Limits::default(), input, wire.len(), 17);
        assert_eq!(result, Ok(whole), "input split {input}");
        assert_eq!(output, expected, "input split {input}");
        assert_eq!(found, blocks, "input split {input}");
    }
}

#[test]
fn bzip_stream_preserves_partial_bits_and_yields_during_high_expansion() {
    let wire = hex(RUN);
    let (result, output, blocks) = read(&wire, Limits::default(), 0, 1, 617);
    let result = result.unwrap();
    assert_eq!(blocks, [2_000_000]);
    assert_eq!(result.verified_blocks, 1);
    assert_eq!(result.output_bytes, 2_000_000);
    assert_eq!(output, vec![b'A'; 2_000_000]);
    assert!(result.decoded_bytes > result.output_bytes * 2);
}

#[test]
fn bzip_stream_bit_window_keeps_the_unread_bits_at_each_refill_alignment() {
    let input: Vec<u8> = (0..WINDOW * 3).map(|index| (index % 251) as u8).collect();
    for bit in 0..8 {
        let mut cursor = Window::new();
        let mut read = 0;
        cursor.field(bit, &input, &mut read).unwrap();
        for at in (bit..input.len() * 8 - 19).step_by(19) {
            let expected = (at..at + 19).fold(0u64, |bits, index| {
                bits * 2 + u64::from((input[index / 8] >> (7 - index % 8)) & 1)
            });
            if cursor.available() < 19 {
                cursor.refill(&input, &mut read, WINDOW);
            }
            assert_eq!(cursor.field(19, &input, &mut read), Some(expected));
        }
        assert_eq!(read, input.len());
    }
}

#[test]
fn bzip_stream_distinguishes_block_crc_from_footer_crc_and_physical_eof() {
    let wire = hex(MULTI);
    let mut corrupted = wire.clone();
    corrupted[10] ^= 1;
    let (result, plain, blocks) = read(&corrupted, Limits::default(), corrupted.len(), 1, 128);
    assert_eq!(result, Err(Error::BlockChecksum));
    assert!(plain.is_empty() && blocks.is_empty());

    let mut footer = EMPTY.to_vec();
    footer[13] ^= 1;
    assert_eq!(read(&footer, Limits::default(), 0, 1, 1).0, Err(Error::StreamChecksum));
    for size in 0..EMPTY.len() {
        assert_eq!(
            read(&EMPTY[..size], Limits::default(), 0, 1, 1).0,
            Err(Error::Truncated)
        );
    }
    let (result, plain, blocks) = read(EMPTY, Limits::default(), 0, 1, 1);
    assert_eq!(result.unwrap().verified_blocks, 0);
    assert!(plain.is_empty() && blocks.is_empty());
    let mut reader = Decoder::new(Limits::default()).unwrap();
    assert_eq!(reader.step(EMPTY, &mut [], false).unwrap().need, Need::Input);
    assert_eq!(reader.step(&[1], &mut [], true), Err(Error::Trailing));
    assert_eq!(reader.step(&[], &mut [], true), Err(Error::Failed));

    let mut padding = hex(RUN);
    *padding.last_mut().unwrap() ^= 1;
    let (result, plain, blocks) = read(&padding, Limits::default(), 0, 1, 4096);
    assert_eq!(result, Err(Error::Padding));
    assert_eq!(plain.len(), 2_000_000);
    assert_eq!(blocks, [2_000_000]);

    let mut randomized = hex(RUN);
    randomized[14] |= 0x80;
    assert_eq!(read(&randomized, Limits::default(), 0, 1, 1).0, Err(Error::Randomized));
}

#[test]
fn bzip_stream_refuses_invalid_alphabets_selectors_and_huffman_tables() {
    // The fixed block prefix declares one used byte. The packed suffixes below corrupt only
    // the named header field, before any transformed bytes can be published.
    fn pack(suffix: &[(u64, usize)]) -> Vec<u8> {
        let prefix = [(0x425a_6831, 32), (BLOCK_MAGIC, 48), (0, 32), (0, 1), (0, 24)];
        let mut bytes = Vec::new();
        let mut offset = 0;
        for &(value, width) in prefix.iter().chain(suffix) {
            for bit in (0..width).rev() {
                if offset % 8 == 0 {
                    bytes.push(0);
                }
                *bytes.last_mut().unwrap() |= ((value >> bit) as u8 & 1) << (7 - offset % 8);
                offset += 1;
            }
        }
        bytes
    }

    let alphabet = [(0x8000, 16), (0x8000, 16)];
    let tables = [(2, 3), (1, 15), (0, 1)];
    let cases = [
        (pack(&[(0, 16)]), Error::Alphabet),
        (pack(&[&alphabet[..], &[(1, 3)]].concat()), Error::Selectors),
        (pack(&[&alphabet[..], &[(2, 3), (0, 15)]].concat()), Error::Selectors),
        (
            pack(&[&alphabet[..], &[(2, 3), (1, 15), (3, 2)]].concat()),
            Error::Selectors,
        ),
        (pack(&[&alphabet[..], &tables, &[(21, 5)]].concat()), Error::Huffman),
        (
            pack(&[&alphabet[..], &tables, &[(1, 5), (0, 3), (1, 5), (0, 3)]].concat()),
            Error::Huffman,
        ),
    ];
    for (wire, error) in cases {
        let (result, output, blocks) = read(&wire, Limits::default(), 0, 1, 1);
        assert_eq!(result, Err(error));
        assert!(output.is_empty() && blocks.is_empty());
    }
}

#[test]
fn bzip_stream_admits_work_before_publication_and_refuses_changed_final_offers() {
    let wire = hex(RUN);
    let defaults = Limits::default();
    for limits in [
        Limits {
            output_bytes: 0,
            ..defaults
        },
        Limits {
            decoded_bytes: 1,
            ..defaults
        },
        Limits {
            input_bytes: wire.len() as u64 - 1,
            ..defaults
        },
        Limits {
            block_bytes: 99_999,
            ..defaults
        },
        Limits { blocks: 0, ..defaults },
        Limits {
            memory_bytes: size_of::<Decoder>(),
            ..defaults
        },
        Limits { steps: 200, ..defaults },
    ] {
        let (result, plain, _) = read(&wire, limits, wire.len(), 1, 11);
        assert_eq!(result, Err(Error::Budget), "{limits:?}");
        assert!(plain.is_empty());
    }

    let mut reader = Decoder::new(defaults).unwrap();
    let step = reader.step(&wire, &mut [], true).unwrap();
    assert_eq!(step.need, Need::Yield);
    assert_eq!(reader.step(&wire[step.read..], &mut [], false), Err(Error::FinalInput));
    assert_eq!(reader.step(&[], &mut [], true), Err(Error::Failed));
}

#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
#[test]
fn bzip_buffered_boundary_retains_bit_cursor_and_defers_verification() {
    let wire = hex(MULTI);
    let mut buffered = Decoder::new(Limits::default()).unwrap();
    let mut offered = wire.as_slice();
    loop {
        let step = buffered.step_mode::<true>(offered, &mut [], true).unwrap();
        offered = &offered[step.read..];
        assert_eq!(step.written, 0);
        match step.need {
            Need::Yield => {}
            Need::Block { bytes: 0 } => break,
            other => panic!("expected the transform boundary, got {other:?}"),
        }
    }

    assert!(matches!(buffered.phase, Phase::Invert));
    assert_eq!(buffered.progress.blocks, 1);
    assert_eq!(buffered.progress.verified_blocks, 0);
    assert_eq!(buffered.progress.output_bytes, 0);
    assert_eq!(buffered.combined, 0);
    let mut streaming = Decoder::new(Limits::default()).unwrap();
    let mut first = wire.as_slice();
    loop {
        let step = streaming.step(first, &mut [], true).unwrap();
        first = &first[step.read..];
        if matches!(step.need, Need::Block { .. }) {
            break;
        }
    }
    loop {
        let step = buffered.step(offered, &mut [], true).unwrap();
        offered = &offered[step.read..];
        if matches!(step.need, Need::Block { .. }) {
            break;
        }
    }
    assert_eq!(buffered.progress(), streaming.progress());
    assert_eq!(buffered.combined, streaming.combined);
    assert_eq!(offered, first);
    assert_eq!(buffered.window.bit, streaming.window.bit);
    assert_eq!(buffered.remaining, 99_981);
}

#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
#[test]
fn bzip_threaded_replay_preserves_order_and_exact_work_across_workspace_widths() {
    let wire = hex(MULTI);
    let (expected, bytes, _) = read(&wire, Limits::default(), 1, 1, 617);
    let expected = expected.unwrap();
    for workers in 1..=4 {
        let limits = Limits {
            input_bytes: expected.input_bytes,
            decoded_bytes: expected.decoded_bytes,
            output_bytes: expected.output_bytes,
            steps: expected.steps,
            ..Limits::default()
        };
        let mut output = vec![0xa5; bytes.len() + 1];
        let receipt = decode_parallel(&wire, &mut output, limits, workers).unwrap();
        assert_eq!(receipt.progress, expected);
        assert_eq!(receipt.lanes, workers);
        assert_eq!(receipt.scheduled, 0, "exact limits use ordered verification");
        assert_eq!(&output[..bytes.len()], bytes);
        assert_eq!(output[bytes.len()], 0xa5);
    }

    let mut output = vec![0; bytes.len()];
    for workers in 2..=4 {
        let receipt = decode_parallel(&wire, &mut output, Limits::default(), workers).unwrap();
        assert_eq!(receipt.progress, expected);
        assert_eq!(receipt.scheduled, expected.blocks, "loose limits dispatch all blocks");
        assert_eq!(output, bytes);
    }
    let mut decoder = Decoder::new(Limits::default()).unwrap();
    let first = decoder.step(&wire, &mut [], true).unwrap();
    assert_ne!(first.need, Need::Done);
    assert!(decoder.progress.block_bytes > 0);
    let one = decoder.block_workspace_bytes();
    let limits = Limits {
        memory_bytes: one,
        ..Limits::default()
    };
    let receipt = decode_parallel(&wire, &mut output, limits, 4).unwrap();
    assert_eq!(receipt.lanes, 1);
    assert_eq!(output, bytes);
}

#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
#[test]
fn bzip_threaded_replay_joins_verified_prefix_and_refuses_bad_work() {
    let mut wire = hex(MULTI);
    let (expected, plain, _) = read(&wire, Limits::default(), wire.len(), 1, 4096);
    let expected = expected.unwrap();
    let mut output = vec![0xa5; plain.len()];
    assert_eq!(
        decode_parallel(&wire, &mut output, Limits::default(), 0),
        Err(ParallelError::WorkerLimit)
    );
    assert_eq!(
        decode_parallel(&wire, &mut output[..17], Limits::default(), 3),
        Err(ParallelError::Destination)
    );
    let limits = Limits {
        decoded_bytes: expected.decoded_bytes - 1,
        ..Limits::default()
    };
    assert_eq!(
        decode_parallel(&wire, &mut output, limits, 3),
        Err(ParallelError::Decode(Error::Budget))
    );
    output.fill(0xa5);
    // Replace one bit of the second block's CRC after its bit-aligned marker.
    wire[346 / 8] ^= 0x80 >> (346 % 8);
    assert_eq!(
        decode_parallel(&wire, &mut output, Limits::default(), 3),
        Err(ParallelError::Decode(Error::BlockChecksum))
    );
    assert_eq!(output[..99981], plain[..99981]);
    assert!(output[99981..].iter().all(|&byte| byte == 0xa5));

    // A later marker can fail before an earlier worker returns. The earlier CRC still wins
    // and the destination stays scratch until that CRC passes.
    let mut mixed = hex(MULTI);
    mixed[10] ^= 0x80;
    let limits = Limits {
        blocks: 1,
        ..Limits::default()
    };
    output.fill(0xa5);
    assert_eq!(
        decode_parallel(&mixed, &mut output, limits, 4),
        Err(ParallelError::Decode(Error::BlockChecksum))
    );
    assert!(output.iter().all(|&byte| byte == 0xa5));

    // bzip2 -1c of four copies of A. The terminal RLE count byte adds no plaintext.
    let wire = hex("425a6831314159265359e16e657100000244004000200020002100820b177245385090e16e6571");
    let mut output = [0; 4];
    let (expected, _, _) = read(&wire, Limits::default(), wire.len(), 1, 1);
    let receipt = decode_parallel(&wire, &mut output, Limits::default(), 2).unwrap();
    assert_eq!(receipt.progress, expected.unwrap());
    assert_eq!(output, *b"AAAA");
}
