# BinHex header fixtures

These files preserve the exact bytes from the repository's independently produced BinHex corpus.

- `data.hqx` and `rsrc.hqx` are the Perl `data` and `rsrc` records in
  [independent.json](../../../../../tests/fixtures/binhex/independent.json). Their declared forks contain nine data or
  resource bytes respectively.
- `header-type.hqx` is the `header-type` control in [negative.json](../../../../../tests/fixtures/binhex/negative.json).
  The existing native reference rejects its header CRC.

The files were base64-decoded and checked against the SHA-256 values in the corresponding source records. See the
[corpus acquisition notes](../../../../../tests/fixtures/binhex/README.md) for producer provenance.

The Perl `runs` record supplies `runs.hqx`, `runs.data` and `runs.resource`. The macutils `data` record supplies
`macutils-data.hqx`. The separate native `data-crc` and `resource-crc` controls come from `negative.json`, with the same
byte and SHA-256 checks.

The Perl `many` record supplies the exact bytes of `many.hqx` for multi-chunk streaming tests. Its independent expected
data is the sequence declared by the acquisition recipe in the repository fixture notes.
