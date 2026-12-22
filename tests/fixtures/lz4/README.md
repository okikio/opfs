# Produce native LZ4 frame evidence

Run the TypeScript tool in the reviewed disposable native-tool environment:

```sh
node tests/fixtures/lz4/create.ts --lz4 /usr/bin/lz4 --xxhsum /usr/bin/xxhsum --output /tmp/lz4-next.json
```

The native CLI writes independent and linked blocks, four block-size limits, empty input, literal input and overlapping
matches. Its decoder must return every original byte. Native `xxhsum` supplies the XXH32 values and the checksums for
explicitly authored header mutation controls. These controls are not claims that a native writer accepted an invalid
size or a dictionary-bearing frame. Each native command has a 90-second deadline and a 16 MiB capture ceiling per pipe;
the outer container supplies the aggregate memory and process limits.

The new authored xorshift32 byte recipe does not reproduce Python's historical random sequence. The CLI decoder also
replaces the old direct C-API binding. Both use the native LZ4 frame engine; this does not establish two independent
native codec implementations. The producer imports no OPFS codec.

`create.py.snapshot` preserves the exact previous executed producer. Existing `independent.json` and `provenance.json`
remain the authority for that historical run, including its full-byte native FFI comparisons. A new output belongs in a
separate path until its source, native tools and output have been qualified. A TypeScript port alone does not establish
successful new native execution.

## Small native frame corpus for Cargo and foreign adapters

The checked-in `crates/core/tests/fixtures/lz4-frame.tsv` contains the profile, plaintext byte count, and hexadecimal
frame. LZ4 CLI 1.10.0 produced the wires and decoded each one back to its original bytes. The linked and independent
frames repeat a 997-byte prefix from xorshift32 with seed `0x1a53caf1`, taking the low byte after each round of shifts
13, 17 and 5. The stored frame takes the first 257 bytes of that same generator. The unchecked frame contains
`ordinary literal input`.

Use `lz4 -B4 -BD -BX --content-size` for the linked fixture and replace `-BD` with `-BI` for the independent and stored
fixtures. Use `-B4 -BI` for empty input and add `--no-frame-crc` for the unchecked fixture. Verify the result with
`lz4 -d -c`. The Cargo test additionally decodes each linked block with zero prior history and checks that at least one
compressed block requires earlier plaintext.

## External dictionaries

`dictionary.c` writes and verifies the three dictionary frames in `dictionary.json` with liblz4 1.10.0. It uses the
frame API and three 300-byte producer spans so the preset is needed across block boundaries. The independent and linked
frames carry the ID `0x1234ab78`. The untagged frame uses the same preset through an out-of-band agreement.

Run in an empty scratch directory with liblz4 1.10 or later installed. Build the producer with
`cc -std=c11 /path/to/dictionary.c $(pkg-config --cflags --libs liblz4) -o create`, then run `./create`. It writes
`dictionary.bin`, `plain.bin`, and the three named `.lz4` files. The JSON stores these five files as Base64, keyed by
their basename except that `dictionary.bin` and `plain.bin` use `dictionary` and `plain`.

The [Rust fixture](../../../crates/core/tests/fixtures/lz4-dictionary.tsv) stores the same liblz4 dictionary, plaintext
and three frames in hex so the Cargo and WASI tests can read the bytes without a Base64 dependency.

The [writer parity fixture](../../../crates/core/tests/fixtures/lz4-dictionary-write.tsv) records independent blocks for
the same plaintext and preset. The TypeScript consumer test passes those bytes to the liblz4 CLI with the original
preset. Rust reproduces the same bytes across split spans for a named ID, no ID, and explicit ID zero.
