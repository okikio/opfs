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

`fixed-write.tsv` records wrapper, payload family, plaintext size, encoded size and SHA-256. The TypeScript fixed writer
at commit `882fe640` produced these bytes on Node 26.15.0. Python zlib 1.2.12 independently checked every stream for
exact EOF and the full plaintext. The Rust tests reconstruct the plaintext and compare both complete-buffer and
split-span output with these digests. The payload families are:

- `periodic` uses byte `(index * 31 + 17) % 251`.
- `mixed` starts with 16 KiB of zeroes, then 16 KiB of xorshift bytes, then byte `index % 7`.
- `long` repeats an 8,193-byte xorshift pattern, exercising the larger backward-distance codes.

For xorshift bytes, start at `0x13579bdf`, apply XOR with left shift 13, unsigned right shift 17 and left shift 5 in
that order on a 32-bit word, then use the low byte. Use `portableCompression: "fixed"` with the indicated wrapper to
recreate the wire bytes. The mixed cases exercise stored headers that start in the preceding fixed block's partial byte.

`zlib-dictionary.tsv` contains the plaintext seed length and exact hexadecimal wire bytes. Python zlib encoded the rows
at level 9 with window bits 9 and 15 respectively. For both, the preset is 40,003 bytes of
`((index * 73) ^ (index >> 6)) & 255`. The plaintext is four copies of the final seed-length bytes followed by
`00 74 61 69 6c ff`. Python zlib also verified exact decoded bytes and EOF. The narrow-window row uses a distance that
reaches into the preset, while its identifier covers bytes outside both history windows.

The rows of `zlib-dictionary-write.tsv` contain a plaintext length and the exact fixed-writer zlib bytes in hex. The
plaintext repeats the last 900 bytes of the same 40,003-byte dictionary. The lengths cover empty input, a short input, a
full 16 KiB block, and input crossing that block boundary. Python zlib decoded every stream with the original dictionary
and confirmed physical EOF, the identifier and the payload trailer. It also refused each nonempty raw payload without
the preset history, which verifies that the writer used dictionary references.
