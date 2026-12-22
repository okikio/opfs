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
