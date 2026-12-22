#ifndef OPFS_XAR_H
#define OPFS_XAR_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

enum {
    OPFS_XAR_OK = 0,
    OPFS_XAR_RANGE = -2,
    OPFS_XAR_PANIC = -3,
    OPFS_XAR_LIMIT = -4,
    OPFS_XAR_FORMAT = -5,
    OPFS_XAR_CHECKSUM = -6,
    OPFS_XAR_PROFILE = -7,
    OPFS_XAR_NOT_FOUND = -8,
    OPFS_XAR_SOURCE = -9,
    OPFS_XAR_RECEIPT_BYTES = 16,
    OPFS_XAR_SKIP_MEMBER_CHECKSUMS = 1,
    OPFS_XAR_ATTRIBUTE_SELECTOR = 2
};

/*
 * Read length bytes at a logical member offset. Path is a nonempty UTF-8 byte
 * span, without a terminator. Each call verifies the compressed TOC digest
 * when declared and discards its temporary index before returning.
 *
 * The caller owns the immutable archive and path, and both output spans.
 * Outputs must be writable and disjoint from each other and from inputs.
 * Destination can be NULL for a zero-length read. Receipt is required.
 * Failures preserve both outputs.
 *
 * Receipt layout is three little-endian uint32_t counts (packed, decoded,
 * written), archived and extracted checksum statuses (0 absent, 1 pending,
 * 2 verified), then two zero bytes.
 *
 * With OPFS_XAR_ATTRIBUTE_SELECTOR, a single read encodes a path, a single
 * NUL separator, then an exact attribute name. Both fields are nonempty UTF-8
 * and at most 4096 bytes each. Include the separator in path_len and omit any
 * trailing terminator. In a batch using this flag, include at least one
 * attribute selector. Plain paths elsewhere in that batch select file bodies.
 * The same encoding applies to positional and batch reads. Returned
 * attributes are opaque bytes and are never applied to a filesystem.
 */
int32_t opfs_xar_read(
    const uint8_t *archive, size_t archive_len, const uint8_t *path, size_t path_len,
    uint64_t offset, uint8_t *destination, size_t length, uint32_t flags,
    uint8_t *receipt
);

/*
 * Each request borrows a nonempty writable span of at most 64 KiB. Return
 * exactly length on success. A short read or negative result returns
 * OPFS_XAR_SOURCE. Keep the source snapshot and context live for the call.
 * The callback runs on the calling thread. The library retains neither it
 * nor its context. The callback must not retain the output span.
 */
typedef int32_t (*opfs_xar_read_at_fn)(
    void *context, uint64_t source_offset, uint8_t *output, uint32_t length
);

/*
 * Positional counterparts to opfs_xar_read and opfs_xar_index. The source
 * length and all callback offsets are 64-bit. There is no buffered archive
 * size limit. Path and outputs follow the buffered contracts above and
 * remain live and disjoint, including during callbacks. A failed call
 * preserves member bytes, receipts and index destinations.
 */
int32_t opfs_xar_read_at(
    uint64_t source_len, opfs_xar_read_at_fn read, void *context,
    const uint8_t *path, size_t path_len, uint64_t offset,
    uint8_t *destination, size_t length, uint32_t flags, uint8_t *receipt
);
int32_t opfs_xar_index_at(
    uint64_t source_len, opfs_xar_read_at_fn read, void *context,
    uint8_t *destination, size_t capacity
);

/*
 * Read 1 to 64 member ranges with 1 to 4 lanes using one verified index.
 * Request fields are little-endian and unpadded:
 *   uint32 count; then count records containing uint64 offset, uint32 length,
 *   uint32 path_len, and path_len UTF-8 bytes without a terminator.
 * Flags use the same member-checksum policy as opfs_xar_read.
 * Output is in request order: for each selection, the 16-byte read receipt
 * followed by exactly length decoded bytes. Capacity must equal the sum of
 * those widths. Aggregate decoded output is limited to 16 MiB.
 * Inputs remain immutable during the synchronous call. Output is writable,
 * disjoint from both inputs, and stays unchanged on error.
 * This symbol is exported by native builds with the threads feature.
 */
int32_t opfs_xar_batch(
    const uint8_t *archive, size_t archive_len, const uint8_t *request,
    size_t request_len, uint32_t workers, uint32_t flags,
    uint8_t *output, size_t capacity
);

/*
 * Same wire packet and all-or-nothing output as opfs_xar_batch, with one
 * verified index and synchronous callbacks on the calling thread. The exact
 * output capacity is checked before opening the snapshot. Callback failure
 * returns OPFS_XAR_SOURCE. Keep the request immutable and output disjoint
 * throughout the call, including during callbacks.
 */
int32_t opfs_xar_batch_at(
    uint64_t source_len, opfs_xar_read_at_fn read, void *context,
    const uint8_t *request, size_t request_len, uint32_t flags,
    uint8_t *output, size_t capacity
);

/*
 * Return the size of the verified XARI index packet. A NULL destination with
 * zero capacity queries the size. If capacity suffices, writes the complete
 * packet. Errors and short buffers preserve the destination.
 */
int32_t opfs_xar_index(
    const uint8_t *archive, size_t archive_len, uint8_t *destination, size_t capacity
);

#ifdef __cplusplus
}
#endif

#endif
