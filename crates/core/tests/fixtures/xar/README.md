# Apple XAR fixture for Cargo and WASI

`apple-gzip-sha256.xar` is the decoded `base64` value of the `gzip` and `sha256` record in
[the independent XAR receipt](../../../../../tests/fixtures/xar/independent.json). The original is 1,368 bytes and its
SHA-256 is `fa4ea2bf62e4df6e1d409d80b2d8726b98a8d63329fdef9a4a6f456a8114a659`.

Node zlib inflated bytes 28 through 966 to 3,741 bytes of XML with SHA-256
`09d514644f06ce7a096b64bfb0b04da7768553cc96c4970fca3fbfed6bcc1427`. Cargo uses that independent digest to compare the
complete decoded TOC. This digest identifies the decoded XML test output. The archive's own TOC digest covers the
compressed bytes and is located in the heap.
