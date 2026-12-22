---
npm/@okikio/opfs: patch
---

Write Lzip version 1 archives in pure TypeScript with `writeLzip` from `@okikio/opfs/archive/lzip`. The writer accepts a
stable byte source and yields complete members in source order, with a fresh LZMA dictionary, end marker, size trailer
and CRC for each member.

Set `memberBytes` to control how much plaintext one member holds. The default is 1 MiB, with an 8 MiB ceiling. A reader
can index the output and decode each member independently. An empty source produces one valid empty member. An
interrupted write can leave a valid prefix of the intended file, so publish the destination only after iteration
finishes.

Native C consumers can write one member with `opfs_lzip_write_member` from `opfs_lzip.h`. Pass caller-owned output
storage and use the positive return value as the exact member length. A negative status leaves the destination
untouched. The caller can retry with a larger buffer when the input and output bounds permit it.
