//! Compare full outputs to retained liblzo2 2.10 blocks and the portable encoder.

extern crate std;
use self::std::{vec, vec::Vec};

use super::{ReadError, WriteError, decode_block, encode_block, maximum_encoded_len, measure_block, scratch_words};

/// Match the deterministic fixture bytes written by the JS oracle generator.
fn noise(length: usize, mut seed: u32) -> Vec<u8> {
    (0..length)
        .map(|_| {
            seed ^= seed << 13;
            seed ^= seed >> 17;
            seed ^= seed << 5;
            seed as u8
        })
        .collect()
}

#[test]
fn lzo1x_matches_liblzo2_and_the_portable_encoder() {
    let initial = noise(256, 1047);
    let mut distant = vec![82; 40640];
    distant[..initial.len()].copy_from_slice(&initial);
    distant[40200..40200 + initial.len()].copy_from_slice(&initial);
    let pattern = b"streaming LZO overlap with recurring bytes\0";
    let repeated = pattern.iter().copied().cycle().take(1 << 18).collect();
    let cases = [
        (
            vec![],
            include_bytes!("../../tests/fixtures/lzo/empty-liblzo2.lzo").as_slice(),
            include_bytes!("../../tests/fixtures/lzo/empty-portable.lzo").as_slice(),
        ),
        (
            vec![0, 128, 255],
            include_bytes!("../../tests/fixtures/lzo/tiny-liblzo2.lzo").as_slice(),
            include_bytes!("../../tests/fixtures/lzo/tiny-portable.lzo").as_slice(),
        ),
        (
            noise(257, 1091),
            include_bytes!("../../tests/fixtures/lzo/literal-liblzo2.lzo").as_slice(),
            include_bytes!("../../tests/fixtures/lzo/literal-portable.lzo").as_slice(),
        ),
        (
            repeated,
            include_bytes!("../../tests/fixtures/lzo/repeated-liblzo2.lzo").as_slice(),
            include_bytes!("../../tests/fixtures/lzo/repeated-portable.lzo").as_slice(),
        ),
        (
            distant,
            include_bytes!("../../tests/fixtures/lzo/distant-liblzo2.lzo").as_slice(),
            include_bytes!("../../tests/fixtures/lzo/distant-portable.lzo").as_slice(),
        ),
    ];
    // Reuse one allocation with prior table entries intentionally left in place.
    let mut table = vec![u32::MAX; scratch_words(1 << 18)];
    for (plain, independent, portable) in cases {
        for wire in [independent, portable] {
            assert_eq!(measure_block(wire, plain.len()), Ok(plain.len()));
            let mut decoded = vec![0xa5; plain.len()];
            decode_block(wire, &mut decoded).unwrap();
            assert_eq!(decoded, plain);
        }
        let mut encoded = vec![0xa5; maximum_encoded_len(plain.len()).unwrap()];
        let written = encode_block(&plain, &mut encoded, &mut table).unwrap();
        assert_eq!(&encoded[..written], portable);
        assert!(encoded[written..].iter().all(|&byte| byte == 0xa5));
        let mut exact = vec![0xa5; written];
        assert_eq!(encode_block(&plain, &mut exact, &mut table), Ok(written));
        assert_eq!(exact, portable);
        let mut short = vec![0xa5; written - 1];
        assert_eq!(encode_block(&plain, &mut short, &mut table), Err(WriteError::Output));
        assert!(short.iter().all(|&byte| byte == 0xa5));
    }
}

#[test]
fn lzo1x_terminal_and_version_failures_preserve_destination() {
    let mut output = [0xa5; 3];
    assert_eq!(
        decode_block(&[20, 0, 128, 255, 17, 0], &mut output),
        Err(ReadError::Truncated)
    );
    assert_eq!(
        decode_block(&[20, 0, 128, 255, 17, 0, 0, 0], &mut output),
        Err(ReadError::Terminal)
    );
    assert_eq!(decode_block(&[17, 2, 17, 0, 0], &mut output), Err(ReadError::Version));
    assert_eq!(
        decode_block(&[18, 65, 64, 1, 17, 0, 0], &mut output),
        Err(ReadError::History)
    );
    assert_eq!(decode_block(&[17, 0, 0], &mut output), Err(ReadError::Size));
    assert_eq!(output, [0xa5; 3]);
}

#[test]
fn lzo1x_zero_runs_and_short_matches_preserve_following_literals() {
    let mut output = [0xff; 31];
    let rle = [17, 1, 18, 42, 31, 255, 255, 2, 9, 8, 7, 17, 0, 0];
    assert_eq!(decode_block(&rle, &mut output), Ok(()));
    assert_eq!(output[0], 42);
    assert_eq!(&output[1..28], &[0; 27]);
    assert_eq!(&output[28..], &[9, 8, 7]);
    let mut short = [0xff; 3];
    assert_eq!(decode_block(&[18, 65, 0, 0, 17, 0, 0], &mut short), Ok(()));
    assert_eq!(short, *b"AAA");
}

#[test]
fn lzo1x_writer_refuses_short_scratch_without_touching_output() {
    let mut output = [0xa5; 32];
    let mut scratch = [];
    assert_eq!(
        encode_block(b"enough to match", &mut output, &mut scratch),
        Err(WriteError::Scratch)
    );
    assert_eq!(output, [0xa5; 32]);
}
