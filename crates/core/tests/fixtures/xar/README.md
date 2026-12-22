# Apple XAR fixture for Cargo and WASI

`apple-gzip-sha256.xar` is the decoded `base64` value of the `gzip` and `sha256` record in
[the independent XAR receipt](../../../../../tests/fixtures/xar/independent.json). The original is 1,368 bytes and its
SHA-256 is `fa4ea2bf62e4df6e1d409d80b2d8726b98a8d63329fdef9a4a6f456a8114a659`.

Node zlib inflated bytes 28 through 966 to 3,741 bytes of XML with SHA-256
`09d514644f06ce7a096b64bfb0b04da7768553cc96c4970fca3fbfed6bcc1427`. Cargo uses that independent digest to compare the
complete decoded TOC. This digest identifies the decoded XML test output. The archive's own TOC digest covers the
compressed bytes and is located in the heap.

The same receipt provides `apple-stored-sha1.xar` and `apple-stored-sha512.xar` from the two Apple records with
`compression: "none"`. Their SHA-256 values are:

- SHA-1 archive `5f1bcd01a3f3695cea3cc165b7de5c52cb32f333491d7d581f0c85b0919a8770`
- SHA-512 archive `04c8b6293170bfbec15c9ee87354b871dc1e1a7fb8ba1dac18c718bd5191c406`

The index test opens all three originals and compares the selected decoded members with the authored bytes recorded in
the receipt. It verifies the compressed TOC digest and both stored and decoded member checksums.

`apple-bzip2-sha1.xar` comes from the `bzip2` and `sha1` record in the independent receipt. Its SHA-256 is
`26ed64897e69c7bfcfa1e10e173f2d03fef5ca822d146a4cf422c81ac94a7c2f`. Apple `xar` and `bsdtar` both extracted the full
original files. The archive labels the 62-byte encoded `hello.txt` member `application/x-bzip2`. Its decoded content is
the 20-byte text in the same independent receipt.

`libarchive-lzma-sha1.xar` comes from the `lzma` record in the independent receipt. Its SHA-256 is
`9ba25d82d11ed2dcee616c3f9da9fa65614433de0b2c908345a91fdfced4fe9c`. Libarchive 3.7.4 wrote and extracted the full
archive. Python's liblzma-backed LZMA-Alone decoder also reproduced the original member bytes from the TOC extents. The
44-byte `hello.txt` member and 258-byte `nested/data.bin` member both declare unknown sizes in their LZMA-Alone headers
and terminate with end markers. Libarchive's TOC orders `hello.txt` before `nested`.

`libarchive-xz-sha1.xar` comes from the `xz` record in the independent receipt. Its SHA-256 is
`b76d8dfceac822ca4e6ea541dfdf7144351107183378b99ca5165b331087e502`. Libarchive 3.7.4 wrote and extracted all three
original paths. This control excludes extended attributes. Python's XZ decoder separately verified the member bytes from
the TOC extents. The two nonempty members have CRC64 blocks and packed lengths of 76 and 304 bytes.

`xz-empty-block-crc32.xz` is an authored 52-byte XZ stream accepted by xz and Python's XZ decoder. Its only block
contains the one-byte LZMA2 end marker, three zero padding bytes, and the CRC32 of empty output at offset 28. The index
records unpadded width 17 and decoded width zero. SHA-256:
`cea1f2742c83296e2b8c9248219324b361b5df50bde1a00ffccbd774971aab88`.

`xz-two-block-sha256.xz` is the original 768-byte `nested/data.bin` encoded with XZ Utils 5.8.4 using
`xz --check=sha256 --block-size=384`. Native xz extracted identical bytes. Its second block starts at byte 308, occupies
296 bytes and stores its 32-byte check at byte 572. SHA-256:
`8a21ad013c17824234f485026e784b9fbd9af8a1cb5948d4b76a31dfee0c8ff4`.

`sparse-prefix.xar` stores only the 28-byte XAR1 header and a zlib-compressed TOC with no declared digest. Its only
entry is the stored file `sparse`, with heap-relative offset 4,294,967,419 and packed and decoded lengths of 65,553
bytes. The C and JavaScript tests supply the member contents virtually. Keeping just the framing tests the wide archive
offset without storing the hole or member. SHA-256: `a83a130b15e9512aa563e8e9eb2a2da8c291d681e92ea3d6dfb1588dd367b1a6`.

`apple-zlib-attribute.xar` was written with the system Apple `xar` using `--compression=gzip` after setting
`com.okikio.fixture` on a regular file named `member`. The authored attribute is the 12-byte sequence
`00ff104f5046532d58415200`. The file body is `the file body has different bytes` followed by a newline. Apple `xar`
extracted the fixture into a fresh directory, and `xattr -px com.okikio.fixture member` reproduced all 12 bytes. The TOC
declares a 20-byte zlib extent for the attribute. SHA-256:
`ef4b0e2d517939a1ebf913aa174a31c05f160a933ff9c482e4070028d60b0f56`.

## Hardlinks written by Apple xar and libarchive

Create a file named `original` containing `The hardlink body is stored once.\n`, with one final newline. Run
`ln original alias` in the input directory. Create the two archives with
`xar -c -f apple-hardlink.xar --compression=gzip original alias` and
`bsdtar -c --format=xar -f libarchive-hardlink.xar original alias`. Apple xar writes the alias before the original.
Apple bsdtar 3.5.3 with libarchive 3.7.4 writes the original first. Their native extraction commands each restored both
names with the exact original bytes and the same inode within the extraction directory. Repeating the Apple case with an
empty original produced an alias and original with no data extent.

| Archive                    | SHA-256                                                            |
| -------------------------- | ------------------------------------------------------------------ |
| `apple-hardlink.xar`       | `d620ab4be00e7db33c4b7978d13a059a6aef7ff0439b8fc96d62525fd4d389ab` |
| `libarchive-hardlink.xar`  | `5121a37cd923f8983833f8533da5fe3efce14abe99fb9030de1685711878a61b` |
| `apple-empty-hardlink.xar` | `e9ba842300172d8468bcad1c51b59fff7c8760b9e2efb0cd6cf8a852a5a962c1` |
