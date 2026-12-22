# Decode and encode compressed bytes

Raw codecs, without a container. Archive readers use them, and they work alone on a byte stream.

A **block** is a unit of encoded work. It may depend on the **history** of bytes decoded before it. A **frame** supplies
enough structure to delimit a stream or a sequence of blocks. A **wrapper** around a codec can also carry metadata and
checksums, for example gzip around DEFLATE. A **container** such as ZIP tells readers where named members live and which
codec to use for each member.

Independent blocks can be decoded in parallel when the index identifies their positions. A dependent block first needs
its history. Even with independent blocks, a checksum over the complete decoded member can require reading more than the
bytes the caller asked to return. Use the format guide to decide which of those costs to budget.

- [Read and write raw LZO1X blocks](lzo.md)

- [Decode BZip2 with bounded block state](bzip.md)
- [Decode one LZ4 frame incrementally](lz4.md)
- [Bounded LZMA previews](lzma.md)
- [Stream compressed bytes and TAR members](native.md)
