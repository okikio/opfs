# Independent DEFLATE fixtures

Python 3.9.6 and zlib 1.2.12 produced the raw stored, fixed and dynamic blocks and the zlib stream. The gzip fixture
wraps the dynamic stream with an extra subfield, filename, comment and header CRC. Python zlib independently decoded the
complete gzip member. `create.py.snapshot` records how to regenerate each fixture and the plaintext formula.

| File         | Decoded bytes | SHA-256                                                            |
| ------------ | ------------: | ------------------------------------------------------------------ |
| stored.raw   |          1001 | `472977b9cb8afe8944c0ed33279a5e7c4ba73c9156528201fa783e09a73492e9` |
| fixed.raw    |         70113 | `ab2dd01a007e5762a33d14bc877eda80cae7db22ffcc0e708feb45ad9b6cbbdc` |
| dynamic.raw  |        135001 | `f7fae59254d83e98926ee0e604694ae19e1bbe2782e1b5472ea227c7826c8283` |
| dynamic.zlib |        135001 | `22c1a6b6371b1689ea820d2b932c8f1582b834f064e1b5505c2b1b67ab84134a` |
| dynamic.gzip |        135001 | `9913668b030e7d24ba8b525cf9dbbdc3872213bb0d168449631f14130a7736df` |

`write.tsv` records the SHA-256 of each canonical stored stream for the Rust and TypeScript writer tests. Each row
identifies the wrapper and plain-input length. The retained `write.py.snapshot` constructs the wire bytes with Python
`struct`, computes checksums with stdlib zlib and verifies that zlib decodes the complete plain input. To reproduce the
manifest, run `python3 crates/core/tests/fixtures/deflate/write.py.snapshot` from the repository root.
