extern crate std;

use super::*;
use std::{vec, vec::Vec};

// Emitted by the portable writer and decompressed byte-for-byte with native bzip2
// and 7-Zip by tests/fixtures/bzip/check-writer.ts.
const RUN: &str = "425a6831314159265359ba1c56450000008400a0000000a00021008293177245385090ba1c5645";
const MULTI: &str = concat!(
    "425a68313141592653593bbe6e90002aaa81003800200021806064104104104204820820821904104104110c50564994d641ae6dbb",
    "40155540400e00080008601819041041041088208208208609041041044314159265359d5adee7e00555501003800200021806064",
    "10410410422082082082132082082082218a0ac9329acb34f9d350000f940801c00100010c03030002482004000490400c0009208",
    "020bb9229c28480568a4d100",
);

fn hex(wire: &str) -> Vec<u8> {
    wire.as_bytes()
        .chunks_exact(2)
        .map(|pair| u8::from_str_radix(core::str::from_utf8(pair).unwrap(), 16).unwrap())
        .collect()
}

fn write(
    plain: &[u8],
    first: usize,
    refill: usize,
    chunk: usize,
    limits: EncodeLimits,
) -> (Result<EncodeProgress, EncodeError>, Vec<u8>) {
    let mut writer = Writer::new(limits).unwrap();
    let mut consumed = 0;
    let mut end = first;
    let mut packed = Vec::new();
    let mut output = vec![0xa5; chunk];
    loop {
        let step = match writer.step(&plain[consumed..end], &mut output, end == plain.len()) {
            Ok(step) => step,
            Err(error) => return (Err(error), packed),
        };
        consumed += step.read;
        packed.extend_from_slice(&output[..step.written]);
        assert!(output[step.written..].iter().all(|&byte| byte == 0xa5));
        output.fill(0xa5);
        match step.need {
            EncodeNeed::Input => {
                assert_eq!(consumed, end);
                assert!(end < plain.len());
                end = (end + refill).min(plain.len());
            }
            EncodeNeed::Output | EncodeNeed::Yield => {}
            EncodeNeed::Done => {
                assert_eq!(consumed, plain.len());
                return (Ok(writer.progress()), packed);
            }
        }
    }
}

#[test]
fn bzip_writer_outputs_the_complete_empty_member() {
    let mut writer = Writer::new(EncodeLimits::default()).unwrap();
    let mut out = [0; EMPTY_BYTES];
    let step = writer.step(&[], &mut out, true).unwrap();
    assert_eq!(step.need, EncodeNeed::Done);
    assert_eq!(step.written, EMPTY_BYTES);
    assert_eq!(&out, b"BZh1\x17\x72\x45\x38\x50\x90\0\0\0\0");
    assert_eq!(writer.progress().steps, 112);
}

#[test]
fn bzip_writer_matches_reciprocal_bytes_through_every_two_way_input_split() {
    let plain = [65; 260];
    let expected = hex(RUN);
    let exact = EncodeLimits {
        input_bytes: 260,
        decoded_bytes: 260,
        output_bytes: expected.len() as u64,
        blocks: 1,
        steps: 1178,
        ..EncodeLimits::default()
    };
    for first in 0..=plain.len() {
        let (receipt, packed) = write(&plain, first, plain.len(), 1, exact);
        assert_eq!(packed, expected, "split at {first}");
        assert_eq!(
            receipt.unwrap(),
            EncodeProgress {
                input_bytes: 260,
                output_bytes: expected.len() as u64,
                blocks: 1,
                steps: 1178,
            }
        );
    }
}

#[test]
fn bzip_writer_keeps_bit_continuity_across_four_independent_packets() {
    let plain = b"abc".repeat(70_000);
    let expected = hex(MULTI);
    let (receipt, packed) = write(&plain, 0, 8191, 7, EncodeLimits::default());
    assert_eq!(packed, expected);
    assert_eq!(
        receipt.unwrap(),
        EncodeProgress {
            input_bytes: 210_000,
            output_bytes: expected.len() as u64,
            blocks: 4,
            steps: 11_458_796,
        }
    );
}

#[test]
fn bzip_writer_refuses_short_workspace_and_changed_final_input() {
    let mut writer = Writer::new(EncodeLimits {
        memory_bytes: size_of::<Writer>() + PACKET_BYTES,
        ..EncodeLimits::default()
    })
    .unwrap();
    let mut out = [0xa5; 40];
    assert_eq!(writer.step(b"A", &mut out, true), Err(EncodeError::Budget));
    assert_eq!(out, [0xa5; 40]);
    assert_eq!(writer.progress(), EncodeProgress::default());
    assert_eq!(writer.step(&[], &mut out, true), Err(EncodeError::Failed));

    let mut writer = Writer::new(EncodeLimits::default()).unwrap();
    let step = writer.step(b"A", &mut [], true).unwrap();
    assert_eq!(step.need, EncodeNeed::Output);
    assert_eq!(step.read, 1);
    assert_eq!(writer.step(&[], &mut out, false), Err(EncodeError::FinalInput));
    assert_eq!(writer.step(&[], &mut out, true), Err(EncodeError::Failed));
}

#[test]
fn bzip_writer_keeps_input_output_step_and_block_limits_independent() {
    let plain = [65; 260];
    let defaults = EncodeLimits::default();
    for limits in [
        EncodeLimits {
            input_bytes: 259,
            ..defaults
        },
        EncodeLimits {
            decoded_bytes: 259,
            ..defaults
        },
        EncodeLimits {
            steps: 1177,
            ..defaults
        },
        EncodeLimits { blocks: 0, ..defaults },
        EncodeLimits {
            output_bytes: 38,
            ..defaults
        },
    ] {
        let (receipt, packed) = write(&plain, plain.len(), 1, 5, limits);
        assert_eq!(receipt, Err(EncodeError::Budget), "{limits:?}");
        assert!(hex(RUN).starts_with(&packed));
    }
}

#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
#[test]
fn bzip_writer_parallel_matches_serial_across_batches_and_exact_grants() {
    let plain = b"01bZ".repeat(98_305);
    let limits = EncodeLimits {
        memory_bytes: 16 << 20,
        ..EncodeLimits::default()
    };
    let (receipt, packed) = write(&plain, 0, 8191, 71, limits);
    let expected = receipt.unwrap();
    let mut output = vec![0xa5; packed.len() + 1];
    for workers in 1..=4 {
        let got = encode_parallel(&plain, &mut output, limits, workers).unwrap();
        assert_eq!(got.lanes, workers);
        assert_eq!(got.progress, expected);
        assert_eq!(&output[..packed.len()], packed);
        assert_eq!(output[packed.len()], 0xa5);
        assert!(got.workspace_bytes <= limits.memory_bytes);
    }

    let tight = EncodeLimits {
        input_bytes: plain.len() as u64,
        decoded_bytes: plain.len() as u64,
        output_bytes: packed.len() as u64,
        blocks: expected.blocks,
        steps: expected.steps,
        ..limits
    };
    let got = encode_parallel(&plain, &mut output, tight, 4).unwrap();
    assert_eq!(got.progress, expected);
    assert_eq!(got.lanes, 1);
    assert_eq!(&output[..packed.len()], packed);

    let serial_workspace = encode_parallel(&plain, &mut output, limits, 1).unwrap().workspace_bytes;
    let cramped = EncodeLimits {
        memory_bytes: serial_workspace,
        ..limits
    };
    assert_eq!(encode_parallel(&plain, &mut output, cramped, 4).unwrap().lanes, 1);

    for refused in [
        EncodeLimits {
            input_bytes: tight.input_bytes - 1,
            ..tight
        },
        EncodeLimits {
            decoded_bytes: tight.decoded_bytes - 1,
            ..tight
        },
        EncodeLimits {
            output_bytes: tight.output_bytes - 1,
            ..tight
        },
        EncodeLimits {
            blocks: tight.blocks - 1,
            ..tight
        },
        EncodeLimits {
            steps: tight.steps - 1,
            ..tight
        },
        EncodeLimits {
            memory_bytes: serial_workspace - 1,
            ..tight
        },
    ] {
        assert_eq!(
            encode_parallel(&plain, &mut output, refused, 4),
            Err(EncodeError::Budget.into())
        );
    }
    assert_eq!(
        encode_parallel(&plain, &mut output, limits, 0),
        Err(ParallelEncodeError::WorkerCount)
    );
    assert_eq!(
        encode_parallel(&plain, &mut output, limits, 5),
        Err(ParallelEncodeError::WorkerCount)
    );
}

#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
#[test]
fn bzip_writer_parallel_stream_matches_wire_and_work_across_transport_cuts() {
    let plain = b"pQrSt".repeat(92_000);
    let limits = EncodeLimits {
        memory_bytes: 16 << 20,
        ..EncodeLimits::default()
    };
    let (proof, expected) = write(&plain, 0, 65537, 37, limits);
    let proof = proof.unwrap();
    for (offer, output_size, tight) in [(32771, 129, false), (plain.len(), 5, false), (7, 1023, true)] {
        let grant = if tight {
            EncodeLimits {
                steps: proof.steps,
                output_bytes: proof.output_bytes,
                ..limits
            }
        } else {
            limits
        };
        let (writer, packed) = stream_parallel(&plain, offer, output_size, grant);
        assert_eq!(packed, expected);
        assert_eq!(writer.progress(), proof);
        assert_eq!(writer.lanes(), if tight { 1 } else { 4 });
        assert!(writer.workspace_bytes() <= grant.memory_bytes);
    }
    let (empty, packet) = stream_parallel(&[], 1, 2, limits);
    assert_eq!(packet, b"BZh1\x17\x72\x45\x38\x50\x90\0\0\0\0");
    assert_eq!(empty.lanes(), 0);
}

#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
fn stream_parallel(plain: &[u8], offer: usize, output_size: usize, limits: EncodeLimits) -> (ParallelWriter, Vec<u8>) {
    let mut writer = ParallelWriter::new(limits, 4).unwrap();
    let mut output = vec![0; output_size];
    let mut packed = Vec::new();
    let mut offset = 0;
    let mut end = plain.len().min(offer);
    loop {
        let step = writer
            .step(&plain[offset..end], &mut output, end == plain.len())
            .unwrap();
        packed.extend_from_slice(&output[..step.written]);
        offset += step.read;
        match step.need {
            EncodeNeed::Input => {
                assert_eq!(offset, end);
                assert!(end < plain.len());
                end = plain.len().min(end + offer);
            }
            EncodeNeed::Done => {
                assert_eq!(offset, plain.len());
                return (writer, packed);
            }
            EncodeNeed::Output | EncodeNeed::Yield => {}
        }
    }
}

#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
#[test]
fn bzip_writer_parallel_stream_retires_on_changed_final_suffix() {
    let mut writer = ParallelWriter::new(
        EncodeLimits {
            memory_bytes: 16 << 20,
            ..EncodeLimits::default()
        },
        4,
    )
    .unwrap();
    let input = vec![1; 4 * INPUT_BLOCK_BYTES + 9];
    let mut empty = [];
    let step = writer.step(&input, &mut empty, true).unwrap();
    assert_eq!(step.read, 4 * INPUT_BLOCK_BYTES);
    assert_eq!(step.need, EncodeNeed::Output);
    assert_eq!(step.written, 0);
    assert_eq!(writer.lanes(), 4);
    assert_eq!(
        writer.step(&input[step.read..], &mut empty, false),
        Err(EncodeError::FinalInput.into())
    );
    assert_eq!(
        writer.step(&input[step.read..], &mut empty, true),
        Err(EncodeError::Failed.into())
    );
}

#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
#[test]
fn bzip_writer_parallel_stream_keeps_last_receipt_when_a_batch_refuses_output() {
    let limits = EncodeLimits {
        output_bytes: 1,
        memory_bytes: 16 << 20,
        ..EncodeLimits::default()
    };
    let mut writer = ParallelWriter::new(limits, 4).unwrap();
    let input = [2u8; 16];
    let mut output = [0xa5; 64];
    assert_eq!(writer.step(&input, &mut output, false).unwrap().need, EncodeNeed::Input);
    let prior = writer.progress();
    assert_eq!(prior.input_bytes, input.len() as u64);
    assert_eq!(writer.step(&[], &mut output, true), Err(EncodeError::Budget.into()));
    assert_eq!(writer.progress(), prior);
    assert_eq!(writer.lanes(), 0);
    assert_eq!(output, [0xa5; 64]);
}

/// Deterministic plaintext authored independently by the external decoder fixture harness.
fn interop_cases() -> [(&'static str, Vec<u8>); 5] {
    let mut state = 50519u32;
    let noise: Vec<u8> = (0..210_000)
        .map(|_| {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state as u8
        })
        .collect();
    let runs: Vec<u8> = (0..=65_536).map(|index| (index >> 2) as u8).collect();
    [
        ("empty", Vec::new()),
        ("run", vec![65; 260]),
        ("periodic", b"abc".repeat(70_000)),
        ("noise", noise),
        ("largest-raw-block-run-expansion", runs),
    ]
}

fn emit_interop_packet(name: &str, receipt: EncodeProgress, bytes: &[u8]) {
    use std::{fmt::Write, string::String};

    let mut hex = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        write!(hex, "{byte:02x}").unwrap();
    }
    std::println!("BZIP_WRITE {name} {} {} {hex}", receipt.steps, receipt.blocks);
}

/// The fixture harness checks these packets with the portable writer and independent readers.
#[test]
#[ignore = "exports packets for tests/fixtures/bzip/check-writer.ts --rust"]
fn bzip_writer_interop_payloads() {
    for (name, plain) in interop_cases() {
        let (receipt, bytes) = write(&plain, 0, 8191, 2047, EncodeLimits::default());
        emit_interop_packet(name, receipt.unwrap(), &bytes);
    }
}

#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
#[test]
#[ignore = "exports native threaded packets for tests/fixtures/bzip/check-writer.ts --rust-parallel"]
fn bzip_writer_parallel_interop_payloads() {
    for (name, plain) in interop_cases() {
        let mut bytes = vec![0; 2 * plain.len() + EMPTY_BYTES];
        let limits = EncodeLimits {
            memory_bytes: 16 << 20,
            ..EncodeLimits::default()
        };
        let result = encode_parallel(&plain, &mut bytes, limits, 4).unwrap();
        if plain.len() > 3 * INPUT_BLOCK_BYTES {
            assert_eq!(result.lanes, 4);
        }
        emit_interop_packet(name, result.progress, &bytes[..result.progress.output_bytes as usize]);
    }
}

#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
#[test]
#[ignore = "exports incremental native threaded packets for tests/fixtures/bzip/check-writer.ts --rust-threaded-stream"]
fn bzip_writer_parallel_stream_interop_payloads() {
    for (name, plain) in interop_cases() {
        let limits = EncodeLimits {
            memory_bytes: 16 << 20,
            ..EncodeLimits::default()
        };
        let (writer, bytes) = stream_parallel(&plain, 8191, 2047, limits);
        if plain.len() > 3 * INPUT_BLOCK_BYTES {
            assert_eq!(writer.lanes(), 4);
        }
        emit_interop_packet(name, writer.progress(), &bytes);
    }
}
