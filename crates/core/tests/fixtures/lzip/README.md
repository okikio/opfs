# Lzip fixtures

XZ Utils 5.8.4 produced the raw LZMA1 streams using `lc=3,lp=0,pb=2` and its end marker. The fixture author wrapped the
streams in version 1 headers and little-endian trailers using Python's `zlib.crc32` for the checksum.
`xz --format=lzip --decompress --stdout` independently reproduced each original byte, including the concatenated members
in file order and the empty member when prefixed to the sequence.

| File              | Bytes | SHA-256                                                            |
| ----------------- | ----: | ------------------------------------------------------------------ |
| `concatenated.lz` |   141 | `74208f0983b8716112a3cfd2a5ea903c2a1e274aff0997d9c0224d359056c139` |
| `empty.lz`        |    36 | `c080ea5a055b0d5d8e98881b8c3cb4885beb8f274a0a8f9484a880d289c76a5f` |

The first member occupies bytes 0 through 59 and decodes to `Lzip independent fixture\n`. Its 4 KiB dictionary uses code
`0x0c`. The second occupies bytes 60 through 140 and decodes to `Second member with a distinct dictionary code.\n`. Its
30 KiB dictionary uses code `0x2f`, covering the fractional size field. The empty member uses a 4 KiB dictionary and
decompresses to zero bytes.

The Cargo, WASI and portable TypeScript tests share these bytes. The header and trailer layout follows the
[Lzip format draft](https://datatracker.ietf.org/doc/html/draft-diaz-lzip-14#section-2).
