# Snappy framing fixture

`libsnappy.sz` contains a stream identifier, a 65,536-byte compressed chunk, padding, a second identifier, nine stored
bytes and a final empty compressed chunk. The decoded chunks are 16,384 repetitions of `opfs`, `123456789`, and an empty
byte slice.

Homebrew libsnappy 1.2.2 produced the two raw payloads with `snappy_compress`. A fixture script rechecked each payload
with `snappy_uncompress` before assembling the frame. It wrote little-endian chunk lengths and computed each CRC32C with
the reflected bitwise polynomial `0x82f63b78`, then applied the rotate-and-add rule. The known check string `123456789`
produced `0xe3069283` before masking.

| File           | Bytes | SHA-256                                                            |
| -------------- | ----: | ------------------------------------------------------------------ |
| `libsnappy.sz` |  3141 | `e6c476475b8b9e7e7f450e457b0da542b4b14d9d4103b5e55805aa3a6ae2700e` |

The fixture is consumed by the Cargo, WASI and portable TypeScript tests. The framing follows the
[Snappy framing format](https://github.com/google/snappy/blob/1.2.2/framing_format.txt).
